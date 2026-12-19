'use strict';
const fastpath = require('./fastpath');
const { isCommand } = require('./intent');
// The conductor: turns voice/text input into agent runs, speaks replies, routes spoken
// confirmations, and keeps the HUD state machine (idle/listening/thinking/speaking) in sync.
const { EventEmitter } = require('events');

const STOP_WORDS = /^(?:(?:hey |ok |okay )?jarvis[,.!]?\s*)?(?:stop|cancel|abort|halt|enough|be quiet|shut up|never ?mind|pause the task|stop everything)(?:[,.]?\s*(?:it|that|now|please|jarvis|right now|everything))*[.!]*$/i;
const NO_MORE = /^(?:(?:no|nope|nah|no thanks|no thank you|not right now|not now|nothing(?: else)?|all good|cheers|thanks|thank you)\b|(?:that'?s|that is|that'?ll be|that will be|that would be|that'?d be|i think that'?s) (?:all|it|everything)|i'?m (?:good|fine|done|all set)|we'?re (?:good|done)|all done|i'?m ok(?:ay)?)/i;

class Assistant extends EventEmitter {
  constructor({ settings, store, activity, safety, sidecar, agent, broadcast }) {
    super();
    Object.assign(this, { settings, store, activity, safety, sidecar, agent, broadcast });
    this.state = 'idle';
    this.busy = false;
    this.speaking = false;
    this.lastSource = 'text';
  }

  init() {
    const sc = this.sidecar;
    sc.on('event:wake', (d) => {
      this.warmLocalModel();
      this.activity.log('voice', `Wake word detected (${(d.score ?? 0).toFixed?.(2) ?? ''})`, 'info');
      this.speaking = false; // the sidecar already cut speech off (barge-in)
      this.setState('listening');
    });
    sc.on('event:listening', () => this.setState('listening'));
    sc.on('event:listen_end', (d) => { if (!d.got_speech && !this.busy) this.setState('idle'); });
    sc.on('event:partial', (d) => {
      this.broadcast('transcript', { role: 'user', text: d.text, partial: true });
      this.earlyCommit(d);
    });
    sc.on('event:transcript', (d) => {
      const text = (d.text || '').trim();
      const isPlaceholder = text.startsWith('(');
      // A confirmation answer only matters while a confirmation is pending; never run it as a task.
      if (d.reason === 'confirm' && !this.safety.hasPendingConfirmation()) { if (!this.busy) this.setState('idle'); return; }
      // Reply to "Anything else?": "no" ends the conversation until the next "Hey Jarvis".
      if (d.reason === 'followup') {
        if (!text || isPlaceholder) { if (!this.busy) this.setState('idle'); return; }
        if (NO_MORE.test(text) && !isCommand(text)) {
          this.broadcast('transcript', { role: 'user', text });
          const bye = `Very good, ${this.settings.get('user.address') || 'sir'}.`;
          this.broadcast('transcript', { role: 'assistant', text: bye });
          this.speak(bye);
          return;
        }
      }
      if (text && (!isPlaceholder || this.safety.hasPendingConfirmation())) this.handleUtterance(text, 'voice');
      else if (!this.busy) this.setState('idle');
    });
    sc.on('event:level', (d) => this.broadcast('level', d));
    sc.on('event:tts_start', () => { this.speaking = true; this.setState('speaking'); });
    sc.on('event:tts_end', () => { this.speaking = false; if (!this.busy) this.setState('idle'); else this.setState('thinking'); });
    sc.on('event:failsafe', () => this.safety.killAll('Mouse moved to a screen corner (failsafe)'));
    sc.on('event:error', (d) => this.toast(d.message || 'Voice engine error', 'error'));
    sc.on('event:status', (d) => this.broadcast('voice-status', d));
    sc.on('event:model_download', (d) => this.broadcast('toast', { level: 'info', text: `Downloading ${d.name}... ${d.percent ?? ''}%`, id: 'dl-' + d.name }));
    sc.on('status', (s) => this.broadcast('sidecar', s));
    sc.on('event:ready', () => this.configureSidecar());

    this.safety.on('kill', (reason) => {
      this.sidecar.hardStop();
      this.speaking = false;
      this.busy = false;
      this.setState('idle');
      this.broadcast('killed', { reason });
      this.toast(`All actions halted - ${reason}`, 'warn');
    });

    this.safety.on('confirm-request', (req) => {
      this.broadcast('confirm', req);
      const addr = this.settings.get('user.address') || 'sir';
      if (this.voiceOn()) this.speak(`${req.title.replace(/\?$/, '')}. Shall I proceed, ${addr}?`, { listenAfter: true });
    });
    this.safety.on('confirm-resolved', (r) => this.broadcast('confirm-clear', r));

    this.agent.on('plan', (plan) => this.broadcast('plan', plan));
    this.agent.on('tool', (t) => this.broadcast('step', t));
    this.agent.on('thought', (text) => this.broadcast('thought', { text }));
    this.agent.on('status', (s) => this.broadcast('agent-status', s));

    this.settings.on('change', (_d, patch) => {
      if (patch && (patch.voice || patch.secrets || patch.safety)) this.configureSidecar();
    });
  }

  voiceOn() {
    return Boolean(this.settings.get('voice.enabled')) && this.sidecar.ready;
  }

  /** Send voice settings + the keys the sidecar needs (only in memory, never written by Python). */
  configureSidecar() {
    if (!this.sidecar.ready) return;
    this.sidecar.request('configure', {
      // App and game names help speech recognition spell them right ("Roblox", "Warframe").
      voice: { ...this.settings.get('voice'), vocab: (this.vocab || []).slice(0, 60) },
      failsafe: this.settings.get('safety.failsafe') !== false,
      keys: {
        groq: this.settings.getSecret('groqKey'),
        elevenlabs: this.settings.getSecret('elevenlabsKey'),
      },
    }, { timeout: 120000 }).catch((err) => this.toast(`Voice setup: ${err.message}`, 'error'));
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.broadcast('state', { state });
    this.emit('state', state);
  }

  toast(text, level = 'info') {
    this.broadcast('toast', { text, level });
  }

  /** Entry point for everything the user says or types. */
  /**
   * Noisy room: the recording may not stop by itself. If two partial transcripts in a row
   * read as the same simple instant command (e.g. "open Spotify"), act on it now.
   * Never for a shutdown or while a YES/NO question is pending.
   */
  earlyCommit(d) {
    const text = String(d.text || '').trim();
    if (!text || d.reason === 'confirm' || this.safety.hasPendingConfirmation()) { this._partial = null; return; }
    const plan = fastpath.match(text);
    const key = plan && plan.calls.length && !plan.calls.some(([n]) => n === 'shutdown_pc') ? fastpath.clean(fastpath.commandPart(text)).toLowerCase() : null;
    if (!key) { this._partial = null; return; }
    if (this._partial && this._partial.key === key && this._partial.capture === d.capture) {
      this._partial = null;
      this.sidecar.request('voice.commit', { text, capture: d.capture }, { timeout: 3000 }).catch(() => {});
    } else {
      this._partial = { key, capture: d.capture };
    }
  }

  async handleUtterance(text, source) {
    this.lastSource = source;
    // 1. A pending confirmation consumes the reply - and only a clear "yes" approves it.
    if (this.safety.hasPendingConfirmation()) {
      this.broadcast('transcript', { role: 'user', text });
      this.safety.handleVoiceReply(text);
      return;
    }
    // 2. Spoken/typed stop words act like the STOP button.
    if (STOP_WORDS.test(text.trim())) {
      this.broadcast('transcript', { role: 'user', text });
      this.safety.killAll(`User said "${text}"`);
      return;
    }
    // 3. New request. If something is already running, it is superseded.
    if (this.busy) this.activity.log('agent', 'New request superseded the running task', 'info');
    await this.runTask(text, source);
  }

  async runTask(text, source) {
    const signal = this.safety.newTask();
    this.busy = true;
    this.interrupt();
    this.store.addMessage('user', text);
    this.broadcast('transcript', { role: 'user', text });
    this.setState('thinking');
    const entry = this.activity.begin('request', null, { text, source });
    try {
      // Instant commands first (no AI, exactly what was said); everything else -> agent.
      const addr = this.settings.get('user.address') || 'sir';
      const talking = this.voiceOn() && source !== 'phone' && source !== 'telegram' && (source === 'voice' || source === 'calendar' || this.settings.get('voice.speakInTextMode') !== false);
      let spokeStart = false; let before = null;
      let reply = await fastpath.run(text, {
        tools: this.agent.tools, makeContext: this.agent.makeContext, signal, addr,
        // Say "Opening Warframe." right away, then "Warframe is open." once its window shows up.
        onStart: async (say) => {
          before = await this.sidecar.request('window.list', {}, { timeout: 3000 }).catch(() => null);
          if (talking) { this.speak(say); spokeStart = true; }
        },
        onLaunched: (name) => this.announceWhenOpen(name, before, signal, talking),
      });
      const instant = reply != null;
      // Commands get the tool-using agent; plain conversation gets words only (no tools).
      const chatty = !instant && !isCommand(text);
      // Longer tasks: say "On it" only if it is still working after 2 seconds.
      const onIt = !instant && !chatty && talking ? setTimeout(() => { if (!signal.aborted && this.busy) this.speak(`On it, ${addr}.`); }, 2000) : null;
      // Conversation: speak the reply sentence by sentence as the AI writes it.
      let streamed = false;
      const onSentence = talking ? (sentence, last) => {
        if (signal.aborted) return;
        const follow = last && source === 'voice';
        if (sentence) { this.speak(sentence, { append: streamed }); streamed = true; }
        // End of the reply: listen for your answer once the last sentence has been said.
        if (follow && streamed && this.sidecar.ready) this.sidecar.request('tts.speak', { text: '', append: true, listen_after: true, listen_reason: 'followup' }).catch(() => {});
      } : null;
      try {
        if (!instant) reply = chatty ? await this.agent.talk(text, signal, onSentence) : await this.agent.run(text, signal);
      } finally { clearTimeout(onIt); }
      if (signal.aborted) return;
      // Instant-command turns are kept out of the AI's history (marked), so it never
      // learns to answer with words instead of actually using its tools.
      this.store.addMessage('assistant', instant ? `(instant) ${reply}` : reply);
      this.broadcast('transcript', { role: 'assistant', text: reply });
      entry.done(reply);
      this.busy = false;
      const speakIt = this.voiceOn() && source !== 'phone' && source !== 'telegram' && (source === 'voice' || source === 'calendar' || this.settings.get('voice.speakInTextMode') !== false);
      if (instant && spokeStart && /^Opening /.test(reply)) { this.setState('idle'); } // already said; "is open" follows
      else if (streamed) { /* already spoken as it arrived */ }
      else if (speakIt && source === 'voice' && chatty) {
        // Conversation: reply, then keep listening briefly so it flows like a normal chat.
        this.speak(reply, { listenAfter: true, listenReason: 'followup' });
      } else if (speakIt && source === 'voice' && !instant && this.settings.get('voice.askAnythingElse') !== false) {
        // Spoken tasks: reply, then listen briefly for a follow-up (no wake word needed).
        this.speak(reply, { listenAfter: true, listenReason: 'followup' });
      } else if (speakIt) this.speak(reply);
      else this.setState('idle');
    } catch (err) {
      const aborted = signal.aborted || /abort/i.test(err.message);
      entry.set(aborted ? 'stopped' : 'error', err.message);
      this.busy = false;
      if (aborted) {
        this.broadcast('transcript', { role: 'system', text: 'Task stopped.' });
        this.setState('idle');
        return;
      }
      const addr = this.settings.get('user.address') || 'sir';
      const msg = `I'm afraid something went wrong, ${addr}: ${err.message}`;
      this.broadcast('transcript', { role: 'assistant', text: msg, error: true });
      if (this.voiceOn()) this.speak(`I'm afraid something went wrong, ${addr}. Details are on screen.`);
      else this.setState('idle');
    } finally {
      if (this.safety.signal === signal) this.busy = false;
    }
  }

  /** Watch for the launched app's window, then say it is open (up to 90 s). */
  async announceWhenOpen(name, before, signal, talking) {
    const known = new Set((before || []).map((w) => w.id));
    const words = String(name).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^(player|launcher|app|the)$/.test(w));
    const start = Date.now();
    let seen = new Set();
    while (Date.now() - start < 90000) {
      await new Promise((r) => setTimeout(r, 1500));
      if (signal.aborted) return;
      const wins = await this.sidecar.request('window.list', {}, { timeout: 3000 }).catch(() => null);
      if (!wins) continue;
      // A real app window: new, matching, full-sized, not a launcher/anti-cheat/splash
      // helper, and still there on the next check (so a flash-in splash never counts).
      const SIDE = /launcher|anti.?cheat|eac|battleye|splash|crash|updat|setup|install|bootstrap|helper/i;
      const real = wins.filter((w) => !known.has(w.id) && !SIDE.test(w.app || '') && !SIDE.test(w.title || '')
        && (w.width == null || (w.width >= 640 && w.height >= 400))
        && words.some((k) => `${w.title} ${w.app}`.toLowerCase().includes(k)));
      const hit = real.find((w) => seen.has(w.id));
      seen = new Set(real.map((w) => w.id));
      if (hit) {
        const addr = this.settings.get('user.address') || 'sir';
        const msg = `${name} is open, ${addr}.`;
        this.broadcast('transcript', { role: 'assistant', text: msg });
        this.activity.log('app', msg, 'ok');
        if (talking && !this.busy) this.speak(msg);
        return;
      }
    }
  }

  /** Make text pleasant to hear: no markdown, links or code. */
  static speakable(text) {
    return String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/https?:\/\/\S+/g, 'the link')
      .replace(/[*_#>`|~]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 900);
  }

  /** Local AI: load the model into memory while you are still talking (it unloads after 5 idle minutes). */
  warmLocalModel() {
    if (this.settings.get('ai.mode') !== 'local' || Date.now() - (this._warmedAt || 0) < 60000) return;
    this._warmedAt = Date.now();
    const base = String(this.settings.get('ai.local.baseUrl') || 'http://127.0.0.1:11434').replace(/\/+$/, '').replace(/\/v1$/, '');
    fetch(`${base}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: this.settings.get('ai.local.model'), prompt: '', keep_alive: '15m' }), signal: AbortSignal.timeout(60000) }).catch(() => {});
  }

  async speak(text, { listenAfter = false, listenReason = 'confirm', append = false } = {}) {
    text = Assistant.speakable(text);
    if (!text) { if (!this.busy) this.setState('idle'); return; }
    // Voice engine restarting (e.g. right after STOP)? Wait for it instead of staying silent.
    if (!this.sidecar.ready) {
      const ok = await new Promise((res) => {
        const t = setTimeout(() => { this.sidecar.off('event:ready', on); res(false); }, 15000);
        const on = () => { clearTimeout(t); setTimeout(() => res(true), 300); };
        this.sidecar.once('event:ready', on);
      });
      if (!ok) { this.toast('Voice engine is not ready - reply shown on screen.', 'error'); if (!this.busy) this.setState('idle'); return; }
    }
    this.sidecar.request('tts.speak', { text, listen_after: listenAfter, listen_reason: listenReason, append }, { timeout: 15000 })
      .catch((err) => { this.toast(`Speech failed: ${err.message}`, 'error'); if (!this.busy) this.setState('idle'); });
  }

  /** Stop talking immediately (barge-in, new request). */
  interrupt() {
    if (this.speaking) {
      this.sidecar.notify('tts.stop', {});
      this.speaking = false;
    }
  }

  /** Push-to-talk / mic button: interrupt speech and start listening without the wake word. */
  pushToTalk() {
    if (!this.sidecar.ready) {
      this.toast('Voice engine is not running. See Settings > Voice for status.', 'error');
      return;
    }
    this.interrupt();
    this.sidecar.request('voice.listen', { reason: 'ptt' }).catch((err) => this.toast(err.message, 'error'));
  }
}

module.exports = { Assistant };
