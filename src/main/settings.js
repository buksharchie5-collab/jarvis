'use strict';
// JSON settings store (userData/settings.json) layered over config/default-settings.json.
// API keys and tokens are kept in a separate "secrets" map encrypted with Electron
// safeStorage (DPAPI on Windows, Keychain on macOS) and are never sent to the renderer.
const fs = require('fs');
const { EventEmitter } = require('events');
const { safeStorage } = require('electron');
const { paths } = require('./paths');

const SECRET_NAMES = ['groqKey', 'geminiKey', 'openrouterKey', 'elevenlabsKey', 'hostedToken', 'twilioToken', 'telegramToken', 'liteSecret'];

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = isObj(v) && isObj(base?.[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function getPath(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

class Settings extends EventEmitter {
  constructor() {
    super();
    this.defaults = JSON.parse(fs.readFileSync(paths.defaultSettings, 'utf8').replace(/^\uFEFF/, ''));
    this.file = paths.settingsFile();
    this.data = this.defaults;
    this.secrets = {};
    this.load();
  }

  load() {
    let stored = {};
    try {
      if (fs.existsSync(this.file)) stored = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      // Migrations for settings saved by older versions.
      if (stored && (stored.version || 1) < 2) {
        stored.version = 2;
        if (stored.voice && Number(stored.voice.wakeThreshold) === 0.5) stored.voice.wakeThreshold = 0.3; // more responsive "Hey Jarvis"
        if (stored.ai && stored.ai.groq && stored.ai.groq.model === 'llama-3.3-70b-versatile') stored.ai.groq.model = 'openai/gpt-oss-120b'; // retired by Groq
        this._migrated = true;
      }
      if (stored && stored.version < 3) {
        stored.version = 3;
        // Better speech recognition: the large turbo model on a GPU (falls back to small.en on CPU).
        if (stored.voice && stored.voice.stt && ['tiny.en', 'base.en', 'small.en'].includes(stored.voice.stt.model)) stored.voice.stt.model = 'large-v3-turbo';
        this._migrated = true;
      }
      if (stored && stored.version < 4) {
        stored.version = 4;
        // Groq's free tier allows only 100 requests a day on gpt-oss-120b; gpt-oss-20b is
        // faster and allows far more. 120b stays as a fallback.
        if (stored.ai && stored.ai.groq && stored.ai.groq.model === 'openai/gpt-oss-120b') stored.ai.groq.model = 'openai/gpt-oss-20b';
        this._migrated = true;
      }
      if (stored && stored.version < 5) {
        stored.version = 5;
        // New natural voice: Kokoro "Fable" replaces the old default Piper voice.
        const t = stored.voice && stored.voice.tts;
        if (t && (t.engine || 'piper') === 'piper' && (t.piperVoice || 'en_GB-alan-medium') === 'en_GB-alan-medium') {
          t.engine = 'kokoro';
          t.kokoroVoice = 'bm_fable';
        }
        this._migrated = true;
      }
    } catch (err) {
      // A corrupt file should not brick the app: keep a backup and start from defaults.
      try { fs.copyFileSync(this.file, this.file + '.corrupt.bak'); } catch { /* ignore */ }
      console.error('[settings] could not parse settings.json, using defaults:', err.message);
    }
    this.secrets = stored.__secrets || {};
    delete stored.__secrets;
    this.data = deepMerge(this.defaults, stored);
    if (this._migrated) { try { this.save(); } catch { /* read-only? keep in memory */ } }
  }

  save() {
    const out = { ...this.data, __secrets: this.secrets };
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  get(dotted) {
    return dotted ? getPath(this.data, dotted) : this.data;
  }

  /** Deep-merge a partial settings object and persist it. */
  update(patch) {
    if (!isObj(patch)) return this.data;
    delete patch.__secrets;
    this.data = deepMerge(this.data, patch);
    this.save();
    this.emit('change', this.data, patch);
    return this.data;
  }

  // ---------- secrets ----------
  setSecret(name, value) {
    if (!SECRET_NAMES.includes(name)) throw new Error(`Unknown secret "${name}"`);
    if (!value) {
      delete this.secrets[name];
    } else if (safeStorage.isEncryptionAvailable()) {
      this.secrets[name] = { enc: true, v: safeStorage.encryptString(String(value)).toString('base64') };
    } else {
      // Linux without a keyring: fall back to obfuscation and say so in the UI.
      this.secrets[name] = { enc: false, v: Buffer.from(String(value)).toString('base64') };
    }
    this.save();
    this.emit('change', this.data, { secrets: name });
  }

  getSecret(name) {
    const s = this.secrets[name];
    if (!s) return '';
    try {
      const buf = Buffer.from(s.v, 'base64');
      return s.enc ? safeStorage.decryptString(buf) : buf.toString('utf8');
    } catch {
      return '';
    }
  }

  /** Which secrets exist - safe to send to the UI. */
  secretStatus() {
    const out = {};
    for (const n of SECRET_NAMES) out[n] = Boolean(this.secrets[n]);
    out.encryptionAvailable = safeStorage.isEncryptionAvailable();
    return out;
  }
}

module.exports = { Settings, deepMerge };
