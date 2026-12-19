'use strict';
// Phone link through Twilio: JARVIS can WhatsApp you and ring you, and you can WhatsApp
// commands back. Safety rules:
//  - It only ever talks to ONE number: yours (settings phone.myNumber). Messages from any
//    other number are ignored and logged.
//  - Commands from WhatsApp go through the same assistant as voice/typing, so every
//    confirmation still applies (it asks you "yes or no?" on WhatsApp) and "stop" halts all.
//  - Incoming messages are fetched by polling Twilio's API, so nothing on this PC is opened
//    to the internet.
const { EventEmitter } = require('events');

const API = 'https://api.twilio.com/2010-04-01';
const POLL_MS = 4000;

const e164 = (n) => {
  const s = String(n || '').replace(/[^\d+]/g, '');
  return /^\+\d{8,15}$/.test(s) ? s : '';
};
const wa = (n) => (n ? `whatsapp:${n}` : '');
const xml = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

class Phone extends EventEmitter {
  constructor({ settings, activity, fetchImpl, apiBase }) {
    super();
    this.settings = settings;
    this.activity = activity;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.api = apiBase || API;
    this.timer = null;
    this.seen = new Set();
    this.since = Date.now();
    this.polling = false;
    this.failures = 0;
  }

  cfg() {
    const p = this.settings.get('phone') || {};
    const sandbox = p.whatsappFrom || 'whatsapp:+14155238886';
    return {
      enabled: p.enabled === true,
      sid: String(p.accountSid || '').trim(),
      token: this.settings.getSecret('twilioToken'),
      me: e164(p.myNumber),
      waFrom: sandbox.startsWith('whatsapp:') ? sandbox : wa(e164(sandbox)),
      callFrom: e164(p.callFrom),
      voice: p.callVoice || 'Polly.Brian-Neural',
    };
  }

  /** What is missing before the phone link can work (empty = ready). */
  missing(kind = 'whatsapp') {
    const c = this.cfg();
    const out = [];
    if (!c.sid) out.push('Twilio Account SID');
    if (!c.token) out.push('Twilio Auth Token');
    if (!c.me) out.push('your mobile number (like +447700900123)');
    if (kind === 'call' && !c.callFrom) out.push('a Twilio phone number to call from');
    return out;
  }

  async _req(method, pathname, form) {
    const c = this.cfg();
    const res = await this.fetch(`${this.api}/Accounts/${encodeURIComponent(c.sid)}${pathname}`, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${c.sid}:${c.token}`).toString('base64'),
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`Twilio ${res.status}: ${data.message || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /** WhatsApp the user (and only the user). */
  async message(text) {
    const miss = this.missing();
    if (miss.length) throw new Error(`Phone link not set up: add ${miss.join(', ')} in Settings > Phone.`);
    const c = this.cfg();
    const body = String(text || '').trim().slice(0, 1500);
    if (!body) throw new Error('Nothing to send.');
    const r = await this._req('POST', '/Messages.json', { From: c.waFrom, To: wa(c.me), Body: body });
    this.seen.add(r.sid);
    this.activity.log('phone', `WhatsApp to you: ${body.slice(0, 120)}`, 'ok');
    return { sent: true };
  }

  /** Ring the user's phone and speak a message. */
  async call(text) {
    const miss = this.missing('call');
    if (miss.length) throw new Error(`Calls not set up: add ${miss.join(', ')} in Settings > Phone.`);
    const c = this.cfg();
    const say = String(text || '').trim().slice(0, 1000);
    if (!say) throw new Error('Nothing to say.');
    const twiml = `<Response><Pause length="1"/><Say voice="${xml(c.voice)}" language="en-GB">${xml(say)}</Say>`
      + `<Pause length="1"/><Say voice="${xml(c.voice)}" language="en-GB">${xml(say)}</Say></Response>`;
    await this._req('POST', '/Calls.json', { From: c.callFrom, To: c.me, Twiml: twiml });
    this.activity.log('phone', `Called you: ${say.slice(0, 120)}`, 'ok');
    return { calling: true };
  }

  start() {
    this.stop();
    this.since = Date.now() - 5000; // never replay old messages after a restart
    this.timer = setInterval(() => this.poll().catch(() => {}), POLL_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async poll() {
    const c = this.cfg();
    if (!c.enabled || this.polling || this.missing().length) return;
    this.polling = true;
    try {
      const q = new URLSearchParams({ To: c.waFrom, PageSize: '20' });
      const data = await this._req('GET', `/Messages.json?${q}`);
      this.failures = 0;
      const fresh = (data.messages || [])
        .filter((m) => m.direction === 'inbound' && !this.seen.has(m.sid))
        .filter((m) => Date.parse(m.date_created || m.date_sent || 0) >= this.since)
        .sort((a, b) => Date.parse(a.date_created) - Date.parse(b.date_created));
      for (const m of fresh) {
        this.seen.add(m.sid);
        const from = String(m.from || '').replace(/^whatsapp:/, '');
        if (from !== c.me) {
          this.activity.log('phone', `Ignored a WhatsApp from an unknown number (${from.slice(0, 4)}…)`, 'warn');
          continue;
        }
        const text = String(m.body || '').trim();
        if (!text || /^join\s+\S+-\S+$/i.test(text)) continue; // Twilio sandbox join message
        this.activity.log('phone', `WhatsApp from you: ${text.slice(0, 120)}`, 'info');
        this.emit('command', text);
      }
      if (this.seen.size > 500) this.seen = new Set([...this.seen].slice(-200));
    } catch (err) {
      if (++this.failures === 3) this.activity.log('phone', `Can't reach Twilio: ${err.message}`, 'error');
      if (err.status === 401 || err.status === 403 || err.status === 404) this.failures = Math.max(this.failures, 3);
    } finally {
      this.polling = false;
    }
  }
}

module.exports = { Phone, e164 };
