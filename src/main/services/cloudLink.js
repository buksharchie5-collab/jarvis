'use strict';
// Link to JARVIS Lite, the small cloud JARVIS that answers your Telegram messages while this PC
// is off. Every 3 minutes (while the Telegram link is on) this sends it a heartbeat: your paired
// chat, the next 8 days of calendar events and your pending reminders. When the heartbeats
// stop, JARVIS Lite takes the bot over; when the PC is back, the reply tells us what it did
// (heads-ups already sent, reminders it fired, reminders you set by text) so nothing repeats.
// Only outgoing HTTPS: nothing on this PC is opened to the internet.
const crypto = require('crypto');
const cal = require('./calendar');

const BEAT_MS = 3 * 60 * 1000;

class CloudLink {
  constructor({ settings, store, activity, telegram, phoneReminders, fetchImpl, now }) {
    this.settings = settings;
    this.store = store;
    this.activity = activity;
    this.telegram = telegram;
    this.phoneReminders = phoneReminders;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.now = now || Date.now;
    this.timer = null;
    this.lastOk = 0;
    this.lastError = '';
  }

  cfg() { return (this.settings.get('telegram') || {}).cloud || {}; }
  url() { return String(this.cfg().url || '').trim().replace(/\/+$/, ''); }
  active() {
    const tg = this.settings.get('telegram') || {};
    return Boolean(this.cfg().enabled && /^https:\/\//.test(this.url()) && tg.enabled && this.telegram.ready());
  }

  secret() {
    let s = this.settings.getSecret('liteSecret');
    if (!s) { s = crypto.randomBytes(24).toString('base64url'); this.settings.setSecret('liteSecret', s); }
    return s;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.beat().catch(() => {}); }, BEAT_MS);
    setTimeout(() => this.beat().catch(() => {}), 5000);
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  payload(offline) {
    const now = this.now();
    const tg = this.settings.get('telegram') || {};
    let events = [];
    let reminders = [];
    try { events = cal.occurrences(this.store.allEvents(), now - 3600000, now + 8 * 86400000).map((o) => ({ id: o.id, at: o.at, title: String(o.title).slice(0, 200) })); } catch { /* no calendar */ }
    try { reminders = this.store.pendingReminders().map((r) => ({ id: r.id, at: r.due_at, text: String(r.text).slice(0, 200), kind: r.kind })); } catch { /* none */ }
    return {
      v: 1,
      offline: offline === true,
      token: this.telegram.token(),
      groqKey: this.settings.getSecret('groqKey') || '',
      groqModel: this.settings.get('ai.groq.model') || 'openai/gpt-oss-20b',
      chatId: tg.chatId,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      address: this.settings.get('user.address') || 'sir',
      leads: Array.isArray(tg.leadMinutes) ? tg.leadMinutes : [60, 30],
      morning: { on: tg.morningSummary !== false, time: tg.morningTime || '08:00', last: tg.lastMorning || '' },
      events,
      reminders,
      sent: this.phoneReminders ? [...this.phoneReminders.sent].slice(-300) : [],
    };
  }

  /** Send a heartbeat now. offline: tell JARVIS Lite to take over at once (quitting / shutting down). */
  async beat({ offline = false, force = false } = {}) {
    if (!force && !this.active()) return { ok: false, skipped: true };
    if (!/^https:\/\//.test(this.url())) throw new Error('Enter your JARVIS Lite address (https://...workers.dev) first.');
    try {
      const res = await this.fetch(`${this.url()}/beat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.secret()}` },
        body: JSON.stringify(this.payload(offline)),
        signal: AbortSignal.timeout(offline ? 3000 : 15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (!offline) this.apply(data);
      if (!this.lastOk || this.lastError) this.activity.log('phone', 'Cloud JARVIS linked: it will answer Telegram while this PC is off', 'ok');
      this.lastOk = this.now();
      this.lastError = '';
      return { ok: true };
    } catch (err) {
      const msg = `Cloud JARVIS: ${err.message}`;
      if (msg !== this.lastError) this.activity.log('phone', msg, 'warn');
      this.lastError = msg;
      throw new Error(msg);
    }
  }

  /** Take in what JARVIS Lite did while the PC was away. */
  apply(data) {
    for (const key of data.sent || []) this.phoneReminders?.sent.add(key);
    if (data.lastMorning) {
      const tg = this.settings.get('telegram') || {};
      if (tg.lastMorning !== data.lastMorning) this.settings.update({ telegram: { ...tg, lastMorning: data.lastMorning } });
    }
    for (const id of data.fired || []) {
      if (/^\d+$/.test(String(id))) { try { this.store.completeReminder(Number(id)); } catch { /* gone */ } }
    }
    for (const id of data.cancelled || []) {
      if (/^\d+$/.test(String(id))) { try { this.store.cancelReminder(Number(id)); } catch { /* gone */ } }
    }
    const fired = new Set([...(data.fired || []), ...(data.cancelled || [])].map(String));
    for (const r of data.added || []) {
      if (!r || !r.text || !Number.isFinite(r.at)) continue;
      if (fired.has(String(r.id))) continue; // already reminded you while the PC was off
      try { this.store.addReminder(String(r.text).slice(0, 200), r.at, 'reminder'); } catch { /* ignore */ }
    }
    for (const m of (data.log || []).slice(-10)) this.activity.log('phone', `While the PC was off you texted: ${String(m.text).slice(0, 120)}`, 'info');
  }
}

module.exports = { CloudLink };
