'use strict';
// JARVIS hosted backend - an OpenAI-compatible proxy with per-user rate limiting,
// so your provider keys stay on the server and random users can't drain your quota.
//
//   POST /v1/register          { deviceId, accessCode? }  -> { token, limits }
//   POST /v1/chat/completions  OpenAI-compatible (Bearer token). model: "default" | "vision"
//   GET  /v1/quota             remaining requests for this token
//   GET  /health
const crypto = require('crypto');
const express = require('express');

// ---------------- config ----------------
const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const PORT = Number(env('PORT', 10000));
const JWT_SECRET = env('JWT_SECRET', '');
const ACCESS_CODE = env('ACCESS_CODE', '');
const UPSTREAM = env('UPSTREAM', 'groq');
const RPM_PER_USER = Number(env('RPM_PER_USER', 20));
const DAILY_PER_USER = Number(env('DAILY_REQUESTS_PER_USER', 300));
const GLOBAL_DAILY_CAP = Number(env('GLOBAL_DAILY_CAP', 5000));
const REGISTRATIONS_PER_IP_PER_DAY = Number(env('REGISTRATIONS_PER_IP_PER_DAY', 3));
const MAX_TOKENS_CAP = Number(env('MAX_TOKENS_CAP', 1024));
const MAX_BODY = env('MAX_BODY', '8mb');
const BANNED = new Set(env('BANNED_USERS', '').split(',').map((s) => s.trim()).filter(Boolean));

const PROVIDERS = {
  groq: {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    key: () => env('GROQ_API_KEY', ''),
    text: env('GROQ_TEXT_MODEL', 'llama-3.3-70b-versatile'),
    vision: env('GROQ_VISION_MODEL', 'meta-llama/llama-4-scout-17b-16e-instruct'),
  },
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    key: () => env('GEMINI_API_KEY', ''),
    text: env('GEMINI_TEXT_MODEL', 'gemini-2.5-flash'),
    vision: env('GEMINI_VISION_MODEL', 'gemini-2.5-flash'),
  },
  openrouter: {
    url: 'https://openrouter.ai/api/v1/chat/completions',
    key: () => env('OPENROUTER_API_KEY', ''),
    text: env('OPENROUTER_TEXT_MODEL', 'google/gemini-2.5-flash'),
    vision: env('OPENROUTER_VISION_MODEL', 'google/gemini-2.5-flash'),
    headers: { 'HTTP-Referer': 'https://github.com/jarvis-assistant', 'X-Title': 'JARVIS Cloud' },
  },
};
// Fallback order: configured upstream first, then any other provider that has a key.
const ORDER = [UPSTREAM, ...Object.keys(PROVIDERS).filter((p) => p !== UPSTREAM)].filter((p) => PROVIDERS[p] && PROVIDERS[p].key());

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('FATAL: JWT_SECRET must be set to a random string of 32+ characters.');
  process.exit(1);
}
if (!ORDER.length) {
  console.error('FATAL: set at least one of GROQ_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY.');
  process.exit(1);
}

// ---------------- tokens (HMAC-signed, no dependency) ----------------
const b64u = (buf) => Buffer.from(buf).toString('base64url');
function sign(payload) {
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verify(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p.exp && Date.now() > p.exp) return null;
    return p;
  } catch { return null; }
}

// ---------------- in-memory limits ----------------
// Fine for a single Render instance. For multiple instances, back these with Redis.
const today = () => new Date().toISOString().slice(0, 10);
let day = today();
let globalCount = 0;
const daily = new Map();      // sub -> count
const minute = new Map();     // sub -> [timestamps]
const regsByIp = new Map();   // ip -> count today

function rollDay() {
  const d = today();
  if (d !== day) { day = d; globalCount = 0; daily.clear(); regsByIp.clear(); }
}

function checkLimits(sub) {
  rollDay();
  const now = Date.now();
  const recent = (minute.get(sub) || []).filter((t) => now - t < 60000);
  if (recent.length >= RPM_PER_USER) return { ok: false, status: 429, error: `Rate limit: ${RPM_PER_USER} requests/minute`, retryAfter: Math.ceil((60000 - (now - recent[0])) / 1000) };
  if ((daily.get(sub) || 0) >= DAILY_PER_USER) return { ok: false, status: 429, error: `Daily limit of ${DAILY_PER_USER} requests reached. Resets at 00:00 UTC.`, retryAfter: 3600 };
  if (globalCount >= GLOBAL_DAILY_CAP) return { ok: false, status: 503, error: 'Service daily capacity reached. Try again tomorrow or use your own key.', retryAfter: 3600 };
  recent.push(now);
  minute.set(sub, recent);
  daily.set(sub, (daily.get(sub) || 0) + 1);
  globalCount++;
  return { ok: true };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of minute) { const f = v.filter((t) => now - t < 60000); if (f.length) minute.set(k, f); else minute.delete(k); }
}, 60000).unref();

// ---------------- app ----------------
const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy; needed for req.ip
app.disable('x-powered-by');
app.use(express.json({ limit: MAX_BODY }));

app.get('/health', (_req, res) => res.json({ ok: true, upstreams: ORDER, day, used: globalCount }));

app.post('/v1/register', (req, res) => {
  rollDay();
  const { deviceId, accessCode } = req.body || {};
  if (ACCESS_CODE) {
    const a = Buffer.from(String(accessCode || '')); const b = Buffer.from(ACCESS_CODE);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'Invalid access code' });
  }
  if (!deviceId || !/^[0-9a-f-]{36}$/i.test(String(deviceId))) return res.status(400).json({ error: 'deviceId must be a UUID' });
  const n = regsByIp.get(req.ip) || 0;
  if (n >= REGISTRATIONS_PER_IP_PER_DAY) return res.status(429).json({ error: 'Too many registrations from this network today' });
  regsByIp.set(req.ip, n + 1);
  // The token subject is derived from the device ID, so re-registering the same install
  // returns the same identity and does not reset its quota.
  const sub = crypto.createHash('sha256').update(`${deviceId}:${JWT_SECRET}`).digest('hex').slice(0, 24);
  const token = sign({ sub, iat: Date.now(), exp: Date.now() + 90 * 24 * 3600 * 1000 });
  res.json({ token, limits: { perMinute: RPM_PER_USER, perDay: DAILY_PER_USER } });
});

function auth(req, res, next) {
  const m = String(req.headers.authorization || '').match(/^Bearer (.+)$/);
  const p = m && verify(m[1]);
  if (!p) return res.status(401).json({ error: 'Invalid or expired token. Re-register the device.' });
  if (BANNED.has(p.sub)) return res.status(403).json({ error: 'Access revoked' });
  req.user = p.sub;
  next();
}

app.get('/v1/quota', auth, (req, res) => {
  rollDay();
  res.json({ usedToday: daily.get(req.user) || 0, perDay: DAILY_PER_USER, perMinute: RPM_PER_USER });
});

app.post('/v1/chat/completions', auth, async (req, res) => {
  const lim = checkLimits(req.user);
  if (!lim.ok) { res.set('Retry-After', String(lim.retryAfter)); return res.status(lim.status).json({ error: { message: lim.error } }); }

  const b = req.body || {};
  if (!Array.isArray(b.messages) || !b.messages.length) return res.status(400).json({ error: { message: 'messages required' } });
  if (b.messages.length > 120) return res.status(400).json({ error: { message: 'Too many messages' } });
  const wantsVision = b.model === 'vision' || b.messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url'));

  let lastErr = null;
  for (const name of ORDER) {
    const p = PROVIDERS[name];
    // Only whitelisted fields are forwarded; the client can never pick an arbitrary (expensive) model.
    const body = {
      model: wantsVision ? p.vision : p.text,
      messages: b.messages,
      temperature: typeof b.temperature === 'number' ? Math.min(1.5, Math.max(0, b.temperature)) : 0.3,
      max_tokens: Math.min(MAX_TOKENS_CAP, Number(b.max_tokens) || 1024),
    };
    if (Array.isArray(b.tools) && b.tools.length) {
      body.tools = b.tools.slice(0, 64);
      body.tool_choice = b.tool_choice || 'auto';
    }
    try {
      const r = await fetch(p.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key()}`, ...(p.headers || {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90000),
      });
      const text = await r.text();
      if (r.ok) return res.type('application/json').send(text);
      lastErr = { status: r.status, text };
      // Client errors (bad request) are not retried on another provider.
      if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
    } catch (err) {
      lastErr = { status: 502, text: err.message };
    }
  }
  console.error('upstream error', lastErr?.status, String(lastErr?.text).slice(0, 300));
  let message = 'Upstream model error';
  try { message = JSON.parse(lastErr.text).error?.message || message; } catch { /* keep generic */ }
  res.status(lastErr?.status === 429 ? 503 : (lastErr?.status || 502)).json({ error: { message } });
});

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => console.log(`JARVIS backend on :${PORT} - upstreams: ${ORDER.join(', ')}`));
