'use strict';
// Instant commands: common requests are matched here and run straight away, with no
// AI model involved. That makes them near-instant and means JARVIS does exactly what
// was said and nothing more. Every call still goes through the tool registry, so the
// lockdown rules, confirmations and the Activity log all still apply.
// Anything not matched here goes to the AI agent as before.

const NUM_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, half: 0.5 };
const num = (s) => (s in NUM_WORDS ? NUM_WORDS[s] : Number(s));
const UNIT = { s: 1, sec: 1, secs: 1, second: 1, seconds: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600 };

function clean(text) {
  return String(text || '')
    .trim()
    // Wake-word leftovers and fillers, incl. common mishearings of "Jarvis" ("this", "travis").
    .replace(/^(?:(?:hey|ok|okay|so|um+|uh+|erm|right|and|yeah|well)[,.]?\s+)*(?:(?:jarvis|javis|ravis|vis|this|travis|davis|jervis|service)[,!.]?\s+)?/i, '')
    .replace(/^(can you|could you|would you|will you|please|i want you to|i'd like you to)\s+/i, '')
    .replace(/\s+(please|for me|thanks|thank you)[.!?]*$/i, '')
    .replace(/[.!?]+$/, '')
    .trim();
}

// Each rule: regex -> list of [tool, args] calls, plus the spoken reply.
const RULES = [
  // Things JARVIS is never allowed to do: answer straight away, no AI, no tools.
  // Shutting down is the one power action allowed: it asks YES first, then counts down 60 s.
  [/^(?:shut ?down|power (?:off|down)|turn off|switch off)(?: (?:the |my )?(?:pc|computer|laptop|system|machine))?(?: now| please)*$|^(?:please )?(?:turn|switch|shut|power) (?:off|down) (?:the |my )?(?:pc|computer|laptop|machine)(?: now| please)*$|^(?:please )?(?:turn|switch) (?:the |my )?(?:pc|computer|laptop|machine) off(?: now| please)*$|^(?:please )?shut (?:the |my )?(?:pc|computer|laptop|machine) down(?: now| please)*$/i,
    () => ({ calls: [['shutdown_pc', {}]], say: null })],
  // Everything else power-related stays forbidden.
  [/^(?:restart|reboot|hibernate|sleep|log ?(?:off|out)|sign ?(?:off|out)|lock)(?: (?:the |my )?(?:pc|computer|laptop|system|windows|screen|machine|device))?(?: now)?$|\b(?:restart|reboot|lock|log ?(?:off|out)|sign ?(?:off|out)) (?:the |my |of )?(?:pc|computer|laptop|system|windows|screen|machine)\b|\bput (?:the |my )?(?:pc|computer|laptop) to sleep\b/i,
    () => ({ calls: [], say: "I'm only permitted to shut the computer down, not restart, sleep, lock or sign out. You'll have to do that one yourself." })],
  [/\b(command prompt|cmd|powershell|terminal|regedit|registry|control panel|task manager|system settings|windows settings|group policy)\b/i,
    () => ({ calls: [], say: "I'm not permitted to use system tools like that, so I've left it alone." })],
  // Stats
  [/\b(gpu|graphics card|cpu|processor|ram|memory|vram)\b.*\b(temp|temperature|usage|use|using|load|hot)\b|\bhow (hot|busy) is my (pc|computer|gpu|cpu)\b|^(system )?stats$/i,
    () => ({ calls: [['system_stats', {}]], say: null })],
  // Spotify liked songs (before the generic "open X" rule)
  [/^(?:open spotify and )?play (?:my )?liked songs(?: on spotify)?$/i, () => ({ calls: [['spotify_play', { what: 'liked' }]], say: 'Playing your liked songs.' })],
  [/^play (.+?) on spotify$/i, (m) => ({ calls: [['spotify_play', { what: 'search', query: m[1] }]], say: `Playing ${m[1]} on Spotify.` })],
  // Media keys
  [/^(?:pause|stop)(?: the)?(?: music| song| track| playback| spotify)?$/i, () => ({ calls: [['media_control', { action: 'play_pause' }]], say: 'Paused.' })],
  [/^(?:play|resume|unpause)(?: the)?(?: music| song| track| playback| spotify)?$/i, () => ({ calls: [['media_control', { action: 'play_pause' }]], say: 'Resuming.' })],
  [/^(?:next|skip)(?: the)?(?: song| track)?$|^skip (?:this )?(?:song|track)$/i, () => ({ calls: [['media_control', { action: 'next' }]], say: 'Skipped.' })],
  [/^(?:previous|last|go back)(?: song| track)?$/i, () => ({ calls: [['media_control', { action: 'previous' }]], say: 'Going back.' })],
  // Volume
  [/^(?:set (?:the )?)?volume (?:to )?(\d{1,3})(?: ?%| percent)?$/i, (m) => ({ calls: [['set_volume', { level: Math.min(100, Number(m[1])) }]], say: `Volume at ${Math.min(100, Number(m[1]))}.` })],
  [/^(?:turn (?:the )?volume up|volume up|louder|turn it up)$/i, () => ({ calls: [['set_volume', { change: 10 }]], say: 'Louder.' })],
  [/^(?:turn (?:the )?volume down|volume down|quieter|turn it down)$/i, () => ({ calls: [['set_volume', { change: -10 }]], say: 'Quieter.' })],
  [/^mute(?: the)?(?: volume| sound| audio)?$/i, () => ({ calls: [['set_volume', { mute: true }]], say: 'Muted.' })],
  [/^unmute(?: the)?(?: volume| sound| audio)?$/i, () => ({ calls: [['set_volume', { mute: false }]], say: 'Unmuted.' })],
  // Timers
  [/^(?:set |start )?(?:a |an )?(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|sixty|half)[ -](s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)(?: long)? timer$|^(?:set |start )?(?:a )?timer (?:for )?(\d+(?:\.\d+)?|a|an|one|two|three|four|five|ten|fifteen|twenty|thirty|half) ?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)$/i,
    (m) => {
      const n = num((m[1] || m[3]).toLowerCase());
      const u = UNIT[(m[2] || m[4]).toLowerCase()];
      const seconds = Math.round(n * u);
      if (!seconds) return null;
      const unitWord = u === 1 ? 'second' : u === 60 ? 'minute' : 'hour';
      const label = `${n} ${unitWord} timer`;
      return { calls: [['set_timer', { seconds, label }]], say: `${label.replace(/^./, (c) => c.toUpperCase())} started.` };
    }],
  // Web
  [/^(?:search|google|look up)(?: the web| google| online)?(?: for)? (.+)$/i, (m) => ({ calls: [['web_search', { query: m[1] }]], say: `Searching for ${m[1]}.` })],
  [/^(?:open|go to|visit) ((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?)$/i, (m) => ({ calls: [['open_url', { url: m[1] }]], say: `Opening ${m[1].replace(/^https?:\/\//, '')}.` })],
  // Windows
  [/^(?:close|quit|exit) (.+)$/i, (m) => ({ calls: [['window_action', { target: m[1], action: 'close' }]], say: `Closing ${m[1]}.` })],
  [/^(?:minimi[sz]e|hide) (.+)$/i, (m) => ({ calls: [['window_action', { target: m[1], action: 'minimize' }]], say: `Minimised ${m[1]}.` })],
  [/^(?:maximi[sz]e) (.+)$/i, (m) => ({ calls: [['window_action', { target: m[1], action: 'maximize' }]], say: `Maximised ${m[1]}.` })],
  [/^(?:switch|go|change|move)(?: over)? to (?:the |my )?(.+?) tab$|^(?:switch|change) tabs? to (?:the |my )?(.+)$|^(?:open|show) (?:the |my )?(.+?) tab$/i, (m) => ({ calls: [['switch_tab', { name: m[1] || m[2] || m[3] }]], say: null, kind: 'tab' })],
  [/^(?:switch to|go to|show me|focus|bring up|back to|go back to) (?:the |my )?(.+)$/i, (m) => ({ calls: [['switch_to', { name: m[1] }]], say: null, kind: 'switch' })],
  // Apps (last: most generic). Single app only - "open X and do Y" goes to the agent.
  [/^(?:open|launch|start|run|load up|fire up) (?!.*\b(?:and|then)\b)(.+)$/i, (m) => ({ calls: [['open_app', { name: m[1].replace(/^(?:the |my )/i, '').replace(/ app$/i, '') }]], say: `Opening ${m[1].replace(/^(?:the |my )/i, '')}.` })],
  // Clock
  [/^what(?:'s| is) the time$|^what time is it$/i, () => ({ calls: [], say: `It's ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` })],
  [/^what(?:'s| is) (?:the date|today's date)$|^what day is it$/i, () => ({ calls: [], say: `It's ${new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}.` })],
];

/**
 * Background chatter often comes before the command ("I'll see you all of this. Open Spotify.").
 * If the whole thing isn't a command, use only its last sentence, or a short "open X" at its
 * very end - and never when that part is negated ("don't open Spotify").
 */
function commandPart(text) {
  const s = String(text || '').trim();
  if (matchExact(s)) return s;
  const sentences = s.split(/(?<=[.!?])\s+/).filter(Boolean);
  const last = sentences[sentences.length - 1] || '';
  if (sentences.length > 1 && matchExact(last)) return last;
  const tail = /\b((?:open|launch|start|load up|fire up) [\w'&+ -]{2,30}?)[.!?]*$/i.exec(s);
  const before = tail ? s.slice(0, tail.index).split(/[.!?]\s+/).pop() : '';
  if (tail && !/\b(?:don'?t|do not|never|not|no|stop|won'?t)\b/i.test(before) && tail[1].split(/\s+/).length <= 4 && matchExact(tail[1])) return tail[1];
  return s;
}

/** Returns { calls, say } for a recognised instant command, or null. */
function match(text) {
  return matchExact(commandPart(text));
}

function matchExact(text) {
  const t = clean(text);
  if (!t || t.length > 120) return null;
  for (const [re, build] of RULES) {
    const m = t.match(re);
    if (m) {
      const r = build(m);
      if (r) return r;
    }
  }
  return null;
}

/**
 * Run an instant command. Returns the reply text, or null if nothing matched.
 * A failed or refused call is reported plainly - it never falls back to guessing.
 */
async function run(text, { tools, makeContext, signal, addr = 'sir', onStart, onLaunched }) {
  text = commandPart(text);
  const plan = matchExact(text);
  if (!plan) return null;
  const ctx = makeContext(signal, null);
  ctx.userText = text;
  let lastResult = null;
  for (const [name, args] of plan.calls) {
    if (signal.aborted) throw new Error('Aborted');
    const launching = /^(open_app|launch_steam_game)$/.test(name) && plan.calls.length === 1;
    if (launching && onStart) await onStart(`Opening ${args.name || args.game || 'it'}.`);
    const result = await tools.execute(name, args, ctx);
    if (launching && onLaunched && result && result.launched && !result.alreadyOpen) onLaunched(result.launched);
    lastResult = result;
    if (result && result.declined) return `Very well, ${addr}. I've left it alone.`;
    if (result && (result.error || result.cancelled)) {
      const msg = String(result.error || result.message || 'it did not work').replace(/\. JARVIS is not allowed.*$/, '.').replace(/^Refused: /, "I'm not permitted to do that: ");
      return `${msg.charAt(0).toUpperCase()}${msg.slice(1)}`;
    }
  }
  // Say what actually opened ("rroblox" -> "Roblox Player").
  if (plan.calls[0] && plan.calls[0][0] === 'open_app' && lastResult) {
    if (lastResult.alreadyOpen && lastResult.focused) return `${lastResult.focused} is already open - brought it to the front.`;
    if (lastResult.launched) return `Opening ${lastResult.launched}.`;
  }
  if (plan.calls[0] && plan.calls[0][0] === 'shutdown_pc') return `Shutting down in ${lastResult.shuttingDownInSeconds || 60} seconds, ${addr}. Say stop or press STOP to cancel.`;
  if (plan.say == null && plan.calls[0] && plan.calls[0][0] === 'system_stats') return describeStats(lastResult);
  if (plan.say == null && lastResult && lastResult.switched) return `Switched to ${String(lastResult.switched).replace(/ [-–|] (Google Chrome|Microsoft Edge|Mozilla Firefox|Brave|Opera)$/i, '')}.`;
  return plan.say;
}

function describeStats(s) {
  if (!s || typeof s !== 'object' || s.error) return 'I could not read the sensors just now.';
  const parts = [];
  const g = s.gpu;
  if (g) {
    const bits = [];
    if (g.tempC != null) bits.push(`${Math.round(g.tempC)} degrees`);
    if (g.load != null) bits.push(`${Math.round(g.load)} percent busy`);
    if (bits.length) parts.push(`Your GPU is at ${bits.join(', ')}`);
  }
  if (s.cpu != null) parts.push(`CPU ${s.cpu} percent${s.cpuTempC ? ` at ${s.cpuTempC} degrees` : ''}`);
  if (s.ramUsedGB != null) parts.push(`and you're using ${s.ramUsedGB} of ${Math.round(s.ramTotalGB)} gigabytes of RAM`);
  return parts.length ? parts.join(', ').replace(', and', ' and') + '.' : 'Sensors are not reporting anything useful just now.';
}

module.exports = { match, run, clean, commandPart };
