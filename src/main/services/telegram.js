'use strict';
// Free phone link through your own Telegram bot.
// Safety rules:
//  - JARVIS only ever talks to ONE chat: the one you paired by sending the 6-digit code shown
//    in Settings > Phone. Everyone else who finds the bot is ignored (and never answered).
//  - Commands go through the same assistant as voice/typing, so confirmations still apply
//    (it asks YES or NO in the chat) and "stop" halts everything.
//  - Messages are fetched by long-polling Telegram, so nothing on this PC is opened to the internet.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const API = 'https://api.telegram.org';

class Telegram extends EventEmitter {
  constructor({ settings, activity, fetchImpl, apiBase, renderVoice }) {
    super();
    this.settings = settings;
    this.activity = activity;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.api = apiBase || API;
    this.renderVoice = renderVoice; // async (text) => path of an .ogg voice note
    this.offset = 0;
    this.running = false;
    this.pairCode = null;
    this.pairUntil = 0;
    this.loopAbort = null;
    this.botName = '';
  }

  token() { return this.settings.getSecret('telegramToken') || ''; }
  cfg() { return this.settings.get('telegram') || {}; }
  paired() { return Boolean(this.cfg().chatId); }
  ready() { return Boolean(this.token() && this.paired()); }

  async _call(method, params = {}, { timeoutMs = 15000, signal } = {}) {
    const token = this.token();
    if (!token) throw new Error('No Telegram bot token saved. Add it in Settings > Phone.');
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await this.fetch(`${this.api}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const err = new Error(`Telegram: ${data.description || `HTTP ${res.status}`}`);
      err.status = res.status;
      throw err;
    }
    return data.result;
  }

  /** Start pairing: returns the code to send to the bot (valid 10 minutes). */
  async startPairing() {
    const me = await this._call('getMe');
    this.botName = me.username;
    this.pairCode = String(crypto.randomInt(100000, 1000000));
    this.pairUntil = Date.now() + 10 * 60 * 1000;
    this.start();
    return { code: this.pairCode, bot: me.username };
  }

  unpair() {
    this.settings.update({ telegram: { ...this.cfg(), chatId: null } });
    this.activity.log('phone', 'Telegram unpaired', 'info');
  }

  /** Text the user (and only the user). */
  async message(text) {
    if (!this.ready()) throw new Error('Telegram is not set up: add your bot token and pair your phone in Settings > Phone.');
    const body = String(text || '').trim().slice(0, 4000);
    if (!body) throw new Error('Nothing to send.');
    await this._call('sendMessage', { chat_id: this.cfg().chatId, text: body });
    this.activity.log('phone', `Telegram to you: ${body.slice(0, 120)}`, 'ok');
    return { sent: true };
  }

  /** Send a spoken voice note in JARVIS's voice. */
  async voiceNote(text) {
    if (!this.ready()) throw new Error('Telegram is not set up: add your bot token and pair your phone in Settings > Phone.');
    if (!this.renderVoice) throw new Error('Voice notes are unavailable.');
    const file = await this.renderVoice(text);
    try {
      const form = new FormData();
      form.append('chat_id', String(this.cfg().chatId));
      form.append('voice', new Blob([fs.readFileSync(file)], { type: 'audio/ogg' }), path.basename(file));
      form.append('caption', String(text).slice(0, 1000));
      const res = await this.fetch(`${this.api}/bot${this.token()}/sendVoice`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) throw new Error(`Telegram: ${data.description || `HTTP ${res.status}`}`);
    } finally {
      fs.rm(file, { force: true }, () => {});
    }
    this.activity.log('phone', `Voice note to you: ${String(text).slice(0, 120)}`, 'ok');
    return { sent: true, voice: true };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._loop();
  }

  stop() {
    this.running = false;
    this.loopAbort?.abort();
  }

  async _loop() {
    let failures = 0;
    let skipBacklog = true; // never act on messages sent while JARVIS was closed
    let hookCleared = false; // JARVIS Lite points the bot at itself while the PC is off: take it back
    while (this.running) {
      const enabled = this.cfg().enabled === true || this.pairCode;
      if (!this.token() || !enabled) { await sleep(5000); continue; }
      try {
        this.loopAbort = new AbortController();
        if (!hookCleared) { await this._call('deleteWebhook', {}); hookCleared = true; }
        const updates = await this._call('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message'] }, { timeoutMs: 35000, signal: this.loopAbort.signal });
        failures = 0;
        for (const u of updates) {
          this.offset = u.update_id + 1;
          if (skipBacklog && !this.pairCode) continue;
          this._handle(u.message);
        }
        skipBacklog = false;
      } catch (err) {
        if (!this.running) break;
        if (/webhook/i.test(err.message)) { hookCleared = false; failures = 0; await sleep(1000); continue; }
        if (++failures === 3) this.activity.log('phone', `Can't reach Telegram: ${err.message}`, 'error');
        await sleep(Math.min(30000, 2000 * failures));
      }
    }
  }

  _handle(msg) {
    if (!msg || !msg.chat) return;
    const text = String(msg.text || '').trim();
    const chatId = msg.chat.id;
    // Pairing: the first chat to send the current code becomes the only one JARVIS listens to.
    const pairing = this.pairCode && Date.now() < this.pairUntil && msg.chat.type === 'private';
    if (pairing && text.replace(/\D/g, '').includes(this.pairCode)) {
      this.pairCode = null;
      this.settings.update({ telegram: { ...this.cfg(), chatId, enabled: true } });
      this.activity.log('phone', 'Telegram paired with your phone', 'ok');
      this.emit('paired');
      this.message(`Paired, ${this.settings.get('user.address') || 'sir'}. Message me a command any time, e.g. "what's on my calendar". Send "stop" to halt anything I'm doing.`).catch(() => {});
      return;
    }
    if (String(chatId) !== String(this.cfg().chatId)) {
      if (pairing) {
        // Only while you are pairing (a 10-minute window you opened) does the bot answer anyone.
        this._call('sendMessage', { chat_id: chatId, text: 'To link me to JARVIS, send the 6-digit code shown in JARVIS > Settings > Phone (press "Pair my phone" if there is no code).' }).catch(() => {});
        this.activity.log('phone', 'Pairing: a message arrived without the right code', 'warn');
      } else {
        this.activity.log('phone', 'Ignored a Telegram message from an unpaired chat (press "Pair my phone" in Settings > Phone)', 'warn');
      }
      return;
    }
    if (!text || text === '/start') return;
    this.activity.log('phone', `Telegram from you: ${text.slice(0, 120)}`, 'info');
    const cmd = /^\/stop\b/i.test(text) ? 'stop' : text.replace(/^\/\w+\s*/, '').trim();
    if (cmd) this.emit('command', cmd);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { Telegram };
