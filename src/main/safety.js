'use strict';
// SAFETY CORE. Non-negotiable rules live here, outside the model's control:
//  - a single AbortController per task that the kill switch / STOP button trips
//  - explicit confirmation gate (UI button or a *clear* spoken "yes") for anything
//    destructive or irreversible; silence, ambiguity or timeout means NO
//  - guards that refuse to type passwords or payment details
//  - a tripwire that forces confirmation before clicking buy/send/delete-style buttons
const { EventEmitter } = require('events');

const AFFIRMATIVE = new Set([
  'yes', 'yes please', 'yeah', 'yep', 'yup', 'confirm', 'confirmed', 'i confirm', 'do it', 'yes do it',
  'go ahead', 'yes go ahead', 'proceed', 'yes proceed', 'affirmative', 'approved', 'ok do it', 'okay do it',
  'yes confirm', 'yes i confirm', 'correct', 'yes thats right', 'please do', 'sure go ahead',
]);
const NEGATIVE_HINTS = /\b(no|nope|not|don'?t|do not|stop|cancel|wait|hold|abort|never|negative)\b/i;

const RISKY_CLICK = /\b(buy|buy now|purchase|checkout|check out|place (your )?order|pay|payment|subscribe|send|post|publish|tweet|delete|remove|uninstall|erase|format|transfer|wire|donate|confirm (order|purchase|payment)|submit|accept)\b/i;

const LOGIN_HINT = /pass(word|code|phrase)?|sign[ -]?in|log[ -]?in|credential|2fa|one[- ]time code|otp|cvv|cvc|card number|security code|checkout|payment|billing/i;

function normalise(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z' ]/g, ' ')
    .replace(/\b(jarvis|sir|ma'?am|um+|uh+|well)\b/g, ' ')
    .replace(/'/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isClearYes(text) {
  const n = normalise(text);
  if (!n || NEGATIVE_HINTS.test(n)) return false;
  return AFFIRMATIVE.has(n) || AFFIRMATIVE.has(n.replace(/ please$/, ''));
}

function luhnValid(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function containsCardNumber(text) {
  const runs = String(text).match(/(?:\d[ -]?){13,19}/g) || [];
  return runs.some((r) => {
    const d = r.replace(/\D/g, '');
    return d.length >= 13 && d.length <= 19 && luhnValid(d);
  });
}

function looksLikeSecret(text) {
  const s = String(text).trim();
  if (s.length < 8 || s.length > 128 || /\s/.test(s)) return false;
  if (/^(https?:\/\/|www\.)/i.test(s) || /^[a-z]:\\|^\/|^~\//i.test(s) || /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(s)).length;
  return classes >= 3;
}

class Safety extends EventEmitter {
  constructor({ settings, activity }) {
    super();
    this.settings = settings;
    this.activity = activity;
    this.controller = new AbortController();
    this.pending = new Map(); // id -> { resolve, timer, request }
    this.nextId = 1;
    this.killedAt = 0;
  }

  /** Begin a new task: returns the AbortSignal every tool/LLM call must honour. */
  newTask() {
    if (!this.controller.signal.aborted) this.controller.abort(new Error('superseded'));
    this.controller = new AbortController();
    return this.controller.signal;
  }

  get signal() { return this.controller.signal; }

  /** THE KILL SWITCH. Instantly aborts the agent, pending confirmations, speech and input. */
  killAll(reason = 'Kill switch') {
    this.killedAt = Date.now();
    this.controller.abort(new Error(`KILLED: ${reason}`));
    for (const id of [...this.pending.keys()]) this.resolveConfirm(id, false, 'kill');
    this.activity.log('kill', reason, 'warn');
    this.emit('kill', reason);
  }

  // ---------- confirmation gate ----------
  /**
   * Ask the user and wait. Resolves true ONLY on an explicit button press or a clear spoken yes.
   * request: { title, detail, tool, args }
   */
  confirm(request, signal = this.signal) {
    if (signal?.aborted) return Promise.resolve(false);
    const id = this.nextId++;
    const timeoutSec = Math.max(10, Number(this.settings.get('safety.confirmTimeoutSec')) || 45);
    const req = { id, title: request.title, detail: request.detail || '', tool: request.tool, expiresAt: Date.now() + timeoutSec * 1000 };
    this.activity.log('confirm-request', `${req.title}${req.detail ? ' - ' + req.detail : ''}`, 'pending', request.tool);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.resolveConfirm(id, false, 'timeout'), timeoutSec * 1000);
      const onAbort = () => this.resolveConfirm(id, false, 'aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, timer, request: req, cleanup: () => signal?.removeEventListener('abort', onAbort) });
      this.emit('confirm-request', req);
    });
  }

  resolveConfirm(id, approved, via = 'ui') {
    const p = this.pending.get(Number(id));
    if (!p) return false;
    this.pending.delete(Number(id));
    clearTimeout(p.timer);
    p.cleanup?.();
    const ok = approved === true;
    this.activity.log('confirm-' + (ok ? 'approved' : 'denied'), `${p.request.title} (via ${via})`, ok ? 'ok' : 'denied', p.request.tool);
    this.emit('confirm-resolved', { id: Number(id), approved: ok, via });
    p.resolve(ok);
    return true;
  }

  hasPendingConfirmation() { return this.pending.size > 0; }

  /** Route a spoken reply to the oldest pending confirmation. Returns true if consumed. */
  handleVoiceReply(text) {
    const first = this.pending.keys().next();
    if (first.done) return false;
    this.resolveConfirm(first.value, isClearYes(text), `voice: "${String(text).slice(0, 60)}"`);
    return true;
  }

  // ---------- guards ----------
  /** Returns a refusal reason if the text must not be typed by JARVIS, else null. */
  checkTypedText(text, context = {}) {
    if (containsCardNumber(text)) return 'That looks like a payment card number. I never type payment details - please enter it yourself.';
    if (looksLikeSecret(text)) return 'That looks like a password or secret. I never type passwords - please enter it yourself.';
    if (context.isPasswordField) return 'The focused field is a password field. I never type passwords - please enter it yourself.';
    if (LOGIN_HINT.test(context.fieldName || '') && /\S/.test(text)) {
      return `The focused field ("${context.fieldName}") looks like a credential or payment field. Please type that yourself.`;
    }
    return null;
  }

  /** True when clicking a target described like this must be confirmed first. */
  isRiskyClick(description) {
    return RISKY_CLICK.test(String(description || ''));
  }
}

module.exports = { Safety, isClearYes, containsCardNumber, looksLikeSecret, luhnValid };
