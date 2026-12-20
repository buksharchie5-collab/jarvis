// JARVIS Lite: a small JARVIS that answers your Telegram messages while the PC is off.
//
// How the handover works (nothing on your PC is opened to the internet):
//  - While JARVIS runs on the PC, the PC reads Telegram itself and every 3 minutes sends this
//    service a "heartbeat": your paired chat, upcoming calendar events and reminders.
//  - When the heartbeats stop (PC off, asleep, JARVIS closed), this service points the Telegram
//    bot at itself and takes over: it answers your messages, sends calendar heads-ups, the
//    morning summary and reminders.
//  - When the PC comes back, JARVIS takes the bot back and picks up anything that happened
//    (reminders you set by text, what was already sent) from the heartbeat reply.
//
// Safety: it only ever talks to the one chat you paired on the PC, it can't control any
// computer, and only your PC (which holds the link secret) can update it.
//
// Runs on Cloudflare Workers (free). Storage: one KV namespace bound as JARVIS.

const STALE_MS = 7 * 60 * 1000;          // no heartbeat for 7 minutes = the PC is away
const WINDOW_MS = 3 * 60 * 1000;         // heads-ups may go out up to 3 minutes late
const MORNING_GRACE_MS = 3 * 3600 * 1000;
const REMINDER_LATE_MS = 12 * 3600 * 1000;
const TG = 'https://api.telegram.org';
const GROQ = 'https://api.groq.com/openai/v1/chat/completions';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/beat') return await beat(request, env, url);
      if (request.method === 'POST' && url.pathname === '/tg') return await telegramUpdate(request, env, ctx);
      if (url.pathname === '/') return new Response('JARVIS Lite is running.', { headers: { 'content-type': 'text/plain' } });
      return new Response('Not found', { status: 404 });
    } catch (err) {
      return json({ ok: false, error: String(err && err.message || err) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, Date.now()));
  },
};

// ---------- storage ----------
const get = async (env, key, fallback) => { const v = await env.JARVIS.get(key, 'json'); return v == null ? fallback : v; };
const put = (env, key, value) => env.JARVIS.put(key, JSON.stringify(value));
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const away = (state, now) => !state || state.offline || now - (state.beatAt || 0) > STALE_MS;

// ---------- heartbeat from the PC ----------
async function beat(request, env, url) {
  const secret = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (secret.length < 24) return json({ ok: false, error: 'missing link secret' }, 401);
  const hash = await sha256(secret);
  const auth = await get(env, 'auth', null);
  if (!auth) await put(env, 'auth', { hash, at: Date.now() });   // the first PC to link owns this service
  else if (auth.hash !== hash) return json({ ok: false, error: 'wrong link secret' }, 403);

  const body = await request.json();
  const now = Date.now();
  const prev = await get(env, 'state', null);
  const state = {
    beatAt: now,
    offline: body.offline === true,
    origin: url.origin,
    token: String(body.token || ''),
    groqKey: String(body.groqKey || ''),
    groqModel: String(body.groqModel || 'openai/gpt-oss-20b'),
    chatId: body.chatId || null,
    tz: String(body.tz || 'UTC'),
    address: String(body.address || 'sir'),
    leads: Array.isArray(body.leads) ? body.leads.map(Number).filter((n) => n > 0) : [60, 30],
    morning: body.morning || { on: true, time: '08:00', last: '' },
    events: (Array.isArray(body.events) ? body.events : []).slice(0, 200),
    reminders: (Array.isArray(body.reminders) ? body.reminders : []).slice(0, 200),
    hookSet: prev ? prev.hookSet === true : false,
  };

  // Hand back what happened while the PC was away.
  const away_ = await get(env, 'away', { sent: [], fired: [], added: [], cancelled: [], log: [], lastMorning: '' });
  const reply = { ok: true, ...away_ };
  const hadNews = away_.sent.length || away_.fired.length || away_.added.length || (away_.cancelled || []).length || away_.log.length || away_.lastMorning;
  if (!state.offline && hadNews) await put(env, 'away', { sent: [], fired: [], added: [], cancelled: [], log: [], lastMorning: '' });
  // The PC's own "already sent" list stops this service repeating a heads-up.
  state.sent = (Array.isArray(body.sent) ? body.sent : []).slice(-300);
  if (body.morning && body.morning.last) state.morning.last = body.morning.last;

  if (state.offline && state.token) {
    // The PC is quitting or shutting down: take over straight away.
    await setHook(env, state);
  } else if (!state.offline) {
    state.hookSet = false;   // the PC removes the webhook itself before it reads Telegram again
  }
  await put(env, 'state', state);
  return json(state.offline ? { ok: true } : reply);
}

async function tg(state, method, params) {
  const res = await fetch(`${TG}/bot${state.token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  return data.result;
}

async function hookSecret(env) {
  const auth = await get(env, 'auth', null);
  return auth ? (await sha256(auth.hash + ':telegram')).slice(0, 48) : '';
}

async function setHook(env, state) {
  if (!state.token || !state.origin) return;
  await tg(state, 'setWebhook', { url: `${state.origin}/tg`, secret_token: await hookSecret(env), allowed_updates: ['message'] });
  state.hookSet = true;
}

// ---------- every minute ----------
export async function tick(env, now) {
  const state = await get(env, 'state', null);
  if (!state || !state.token || !state.chatId) return;
  if (!away(state, now)) return;   // the PC is on and does all of this itself
  let changed = false;
  if (!state.hookSet) { await setHook(env, state); changed = true; }

  const awayLog = await get(env, 'away', { sent: [], fired: [], added: [], cancelled: [], log: [], lastMorning: '' });
  const sent = new Set([...(state.sent || []), ...awayLog.sent]);
  const out = [];
  const addr = state.address || 'sir';

  // 1. Calendar heads-ups (1 hour and 30 minutes before by default).
  for (const ev of state.events) {
    for (const m of state.leads) {
      const due = ev.at - m * 60000;
      const key = `${ev.id}:${ev.at}:${m}`;
      if (now >= due && now < due + WINDOW_MS && !sent.has(key)) {
        sent.add(key); awayLog.sent.push(key);
        out.push(`In ${lead(m)}, ${addr}: ${ev.title} at ${hhmm(ev.at, state.tz)}.`);
      }
    }
    // The event itself.
    const key = `${ev.id}:${ev.at}:0`;
    if (now >= ev.at && now < ev.at + WINDOW_MS && !sent.has(key)) {
      sent.add(key); awayLog.sent.push(key);
      out.push(`${addr[0].toUpperCase() + addr.slice(1)}, it's time for ${ev.title}.`);
    }
  }

  // 2. Reminders and timers.
  const fired = new Set([...awayLog.fired, ...(awayLog.cancelled || [])].map(String));
  for (const r of [...state.reminders, ...awayLog.added]) {
    const id = String(r.id);
    if (fired.has(id) || r.at > now || now - r.at > REMINDER_LATE_MS) continue;
    fired.add(id); awayLog.fired.push(id);
    out.push(r.kind === 'timer' ? `Timer: ${r.text}` : `Reminder: ${r.text}`);
  }

  // 3. Morning summary.
  const mo = state.morning || {};
  if (mo.on !== false) {
    const today = localDate(now, state.tz);
    const [h, mi] = String(mo.time || '08:00').split(':').map(Number);
    const wake = zonedToUtc(today, h, mi, state.tz);
    const last = awayLog.lastMorning || mo.last || '';
    if (now >= wake && now - wake < MORNING_GRACE_MS && last !== today) {
      awayLog.lastMorning = today;
      const todays = state.events.filter((e) => localDate(e.at, state.tz) === today && e.at >= now - 60000);
      if (todays.length) {
        const list = todays.slice(0, 12).map((e) => `${hhmm(e.at, state.tz)} ${e.title}`).join('\n');
        out.push(`Good morning, ${addr}. Today you have ${todays.length === 1 ? 'one thing' : `${todays.length} things`} on:\n${list}`);
      }
    }
  }

  for (const text of out) await tg(state, 'sendMessage', { chat_id: state.chatId, text }).catch(() => {});
  if (out.length || awayLog.lastMorning) { awayLog.sent = awayLog.sent.slice(-300); await put(env, 'away', awayLog); }
  if (changed) await put(env, 'state', state);
}

// ---------- your messages while the PC is away ----------
async function telegramUpdate(request, env, ctx) {
  const expected = await hookSecret(env);
  if (!expected || request.headers.get('x-telegram-bot-api-secret-token') !== expected) return new Response('forbidden', { status: 403 });
  const update = await request.json().catch(() => ({}));
  const msg = update.message;
  const state = await get(env, 'state', null);
  if (!state || !msg || !msg.chat || String(msg.chat.id) !== String(state.chatId)) return new Response('ok');   // strangers are ignored
  const text = String(msg.text || '').trim();
  if (!text || text === '/start') return new Response('ok');
  ctx.waitUntil(answer(env, state, text, Date.now()).catch(async (err) => {
    await tg(state, 'sendMessage', { chat_id: state.chatId, text: `Sorry, ${state.address}, something went wrong: ${String(err.message).slice(0, 200)}` }).catch(() => {});
  }));
  return new Response('ok');
}

export async function answer(env, state, text, now) {
  const say = (t) => tg(state, 'sendMessage', { chat_id: state.chatId, text: String(t).slice(0, 4000) });
  const addr = state.address || 'sir';
  const cmd = text.replace(/^\/\w+\s*/, '').trim() || text;
  const awayLog = await get(env, 'away', { sent: [], fired: [], added: [], cancelled: [], log: [], lastMorning: '' });
  awayLog.log.push({ at: now, text: cmd.slice(0, 200) });
  awayLog.log = awayLog.log.slice(-30);

  let reply;
  if (/^\/?stop\b/i.test(text)) reply = `Nothing is running, ${addr}. Your PC is off, so I'm the cloud version of me.`;
  else if (/\b(turn|switch|power|boot|start)\b.*\b(on|up)\b.*\b(pc|computer|laptop)\b|\bwake\b.*\b(pc|computer)\b/i.test(cmd)) {
    reply = `I can't switch your PC on from the cloud, ${addr}. Once JARVIS Lite moves to a Raspberry Pi at home, it will be able to.`;
  } else if (!state.groqKey) {
    reply = /\b(today|calendar|schedule|on today)\b/i.test(cmd) ? todaySummary(state, now) : `Your PC is off, ${addr}, and I have no Groq key for chatting. Add one in JARVIS on the PC and I'll pick it up next time it's on.`;
  } else {
    reply = await chat(env, state, cmd, now, awayLog);
  }
  await put(env, 'away', awayLog);
  await say(reply);
  return reply;
}

function todaySummary(state, now) {
  const today = localDate(now, state.tz);
  const todays = state.events.filter((e) => localDate(e.at, state.tz) === today && e.at >= now - 60000);
  if (!todays.length) return `Nothing else on your calendar today, ${state.address}.`;
  return 'Still to come today:\n' + todays.map((e) => `${hhmm(e.at, state.tz)} ${e.title}`).join('\n');
}

const TOOLS = [
  { type: 'function', function: { name: 'add_reminder', description: 'Remind the user at a time. Only call this when the user has said BOTH what to be reminded of and when; otherwise ask them instead of calling it.', parameters: { type: 'object', properties: { text: { type: 'string', description: "What to remind them of, in the user's words (e.g. 'call Mum')" }, when: { type: 'string', description: 'Local date and time, YYYY-MM-DDTHH:MM' } }, required: ['text', 'when'] } } },
  { type: 'function', function: { name: 'cancel_reminder', description: 'Cancel an upcoming reminder when the user asks (e.g. "don\'t remind me", "cancel that reminder"). Use the text of one of the listed reminders, or "last" for the most recent one.', parameters: { type: 'object', properties: { which: { type: 'string' } }, required: ['which'] } } },
];

// A reminder must be something to do, not the assistant's own question back.
const badReminderText = (t) => !t || t.length < 2 || /\?\s*$/.test(t) || /\bwhat would you like|remind you (of|about)\b|^(something|a reminder|reminder)$/i.test(t);

async function chat(env, state, text, now, awayLog) {
  const hist = await get(env, 'hist', []);
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: state.tz, weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(now));
  const upcoming = state.events.filter((e) => e.at >= now && e.at < now + 7 * 86400000).slice(0, 25)
    .map((e) => `${new Intl.DateTimeFormat('en-GB', { timeZone: state.tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(e.at))} ${e.title}`).join('\n') || '(none)';
  const system = [
    `You are JARVIS, a calm, witty British AI assistant, answering by text message. Address the user as "${state.address}". Keep replies short (one to three sentences).`,
    `Right now the user's PC is OFF, so you are running in the cloud. You cannot open apps, control the screen, change files or switch the PC on. If asked for those, say briefly that it needs the PC on and offer a reminder instead.`,
    `You can: chat, answer questions from your own knowledge, read their calendar below, and set reminders with add_reminder.`,
    `Local time now: ${local} (${state.tz}).`,
    `Calendar for the next 7 days:\n${upcoming}`,
    `Upcoming reminders:\n${[...state.reminders, ...awayLog.added].filter((r) => r.at >= now && !(awayLog.cancelled || []).includes(String(r.id))).slice(0, 15).map((r) => `- ${r.text} (${hhmm(r.at, state.tz)})`).join('\n') || '(none)'}`,
    `Never repeat passwords, codes or keys.`,
  ].join('\n');
  const messages = [{ role: 'system', content: system }, ...hist.slice(-8), { role: 'user', content: text }];
  let reply = '';
  for (let step = 0; step < 3; step++) {
    const res = await groq(state, messages);
    const m = res.choices?.[0]?.message || {};
    if (m.tool_calls && m.tool_calls.length) {
      messages.push({ role: 'assistant', content: m.content || '', tool_calls: m.tool_calls });
      for (const call of m.tool_calls) {
        let result;
        try {
          const args = JSON.parse(call.function.arguments || '{}');
          if (call.function.name === 'cancel_reminder') {
            awayLog.cancelled = awayLog.cancelled || [];
            const live = [...state.reminders, ...awayLog.added].filter((r) => r.at >= now - 60000 && !awayLog.cancelled.includes(String(r.id)));
            const w = String(args.which || '').toLowerCase().trim();
            const pick = w === 'last' || !w ? live.filter((r) => String(r.id).startsWith('lite-')).pop() || live.sort((a, b) => b.at - a.at)[0]
              : live.find((r) => r.text.toLowerCase().includes(w) || w.includes(r.text.toLowerCase()));
            if (!pick) throw new Error('no matching upcoming reminder');
            awayLog.cancelled.push(String(pick.id));
            awayLog.added = awayLog.added.filter((r) => r.id !== pick.id);
            result = { ok: true, cancelled: pick.text };
          } else {
            const at = parseLocal(args.when, state.tz);
            const what = String(args.text || '').trim();
            if (badReminderText(what)) throw new Error('ask the user what to remind them of first');
            if (!at) throw new Error('ask the user when');
            if (at < now - 60000) throw new Error('that time has already passed');
            awayLog.added.push({ id: `lite-${now}-${awayLog.added.length}`, text: what.slice(0, 200), at, kind: 'reminder' });
            result = { ok: true, at: hhmm(at, state.tz) };
          }
        } catch (err) { result = { ok: false, error: err.message }; }
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
      continue;
    }
    reply = String(m.content || '').trim();
    break;
  }
  if (!reply) reply = `Done, ${state.address}.`;
  await put(env, 'hist', [...hist, { role: 'user', content: text }, { role: 'assistant', content: reply }].slice(-8));
  return reply;
}

async function groq(state, messages) {
  const models = [...new Set([state.groqModel, 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'])];
  let last;
  for (const model of models) {
    const res = await fetch(GROQ, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${state.groqKey}` }, body: JSON.stringify({ model, messages, tools: TOOLS, temperature: 0.3, max_tokens: 400 }) });
    if (res.ok) return res.json();
    last = new Error(`AI service: HTTP ${res.status}`);
    if (res.status !== 429 && res.status < 500 && res.status !== 404 && res.status !== 400) break;
  }
  throw last;
}

// ---------- time helpers (in the user's own time zone) ----------
function partsAt(t, tz) {
  const p = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t))) p[type] = value;
  return p;
}
export function localDate(t, tz) { const p = partsAt(t, tz); return `${p.year}-${p.month}-${p.day}`; }
export function hhmm(t, tz) { const p = partsAt(t, tz); return `${p.hour}:${p.minute}`; }
const offsetAt = (t, tz) => { const p = partsAt(t, tz); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000; };
export function zonedToUtc(date, h, mi, tz) {
  const [y, mo, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - offsetAt(guess, tz);
  t = guess - offsetAt(t, tz);
  return t;
}
export function parseLocal(s, tz) {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})/.exec(String(s || ''));
  return m ? zonedToUtc(m[1], +m[2], +m[3], tz) : null;
}
const lead = (m) => (m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);
