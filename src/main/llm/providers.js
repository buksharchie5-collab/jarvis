'use strict';
// Resolves the user's AI mode (local / byok / hosted) into a ready ChatClient.
const crypto = require('crypto');
const { ChatClient } = require('./client');

const BYOK = {
  groq: { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', secret: 'groqKey' },
  gemini: { name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', secret: 'geminiKey' },
  openrouter: {
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    secret: 'openrouterKey',
    headers: { 'HTTP-Referer': 'https://github.com/jarvis-assistant', 'X-Title': 'JARVIS Desktop' },
  },
};

class Providers {
  constructor(settings) {
    this.settings = settings;
    this.cache = null;
    this.cacheKey = '';
    settings.on('change', () => { this.cache = null; });
  }

  deviceId() {
    let id = this.settings.get('deviceId');
    if (!id) {
      id = crypto.randomUUID();
      this.settings.update({ deviceId: id });
    }
    return id;
  }

  /** Register this install with the hosted backend and store the issued token (encrypted). */
  async registerHosted() {
    const { baseUrl, accessCode } = this.settings.get('ai.hosted');
    if (!baseUrl || /your-jarvis-backend/.test(baseUrl)) throw new Error('Set the hosted backend URL in Settings > AI first.');
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: this.deviceId(), accessCode: accessCode || undefined }),
      signal: AbortSignal.timeout(60000), // Render free tier can take ~50s to wake up
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Registration failed (HTTP ${res.status})`);
    this.settings.setSecret('hostedToken', data.token);
    return { ok: true, limits: data.limits };
  }

  /**
   * A cloud model was retired: list the models this key can use, pick the best match,
   * save it in settings and tell the user.
   */
  async pickReplacement(provider, p, apiKey, kind, failed) {
    const res = await fetch(`${p.baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}`, ...(p.headers || {}) } });
    if (!res.ok) return null;
    const ids = ((await res.json()).data || []).map((m) => String(m.id).replace(/^models\//, ''));
    const PREF = {
      groq: {
        chat: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'qwen/qwen3-32b', 'llama-3.1-8b-instant'],
        vision: ['meta-llama/llama-4-maverick-17b-128e-instruct', 'meta-llama/llama-4-scout-17b-16e-instruct'],
      },
      gemini: { chat: ['gemini-2.5-flash', 'gemini-2.0-flash'], vision: ['gemini-2.5-flash', 'gemini-2.0-flash'] },
    }[provider] || { chat: [], vision: [] };
    const skip = /(guard|whisper|tts|speech|embed|prompt-guard|safeguard|audio|image-gen|imagen|veo)/i;
    let pick = PREF[kind].find((m) => ids.includes(m) && m !== failed);
    if (!pick) {
      const loose = kind === 'vision' ? /(vision|scout|maverick|vl|gemini.*flash)/i : /(gpt-oss|llama|qwen|gemini.*flash|mistral|kimi)/i;
      const cands = ids.filter((m) => loose.test(m) && !skip.test(m) && m !== failed);
      pick = cands.find((m) => /(120b|70b|flash)/i.test(m)) || cands[0];
    }
    if (!pick) return null;
    this.settings.update({ ai: { [provider]: { [kind === 'vision' ? 'visionModel' : 'model']: pick } } });
    this.onNotice?.(`${p.name} retired ${failed}; switched to ${pick}.`);
    return pick;
  }

  async client() {
    const ai = this.settings.get('ai');
    const key = JSON.stringify(ai) + JSON.stringify(this.settings.secretStatus());
    if (this.cache && this.cacheKey === key) return this.cache;

    let client;
    if (ai.mode === 'local') {
      client = new ChatClient({
        name: 'Ollama',
        baseUrl: `${ai.local.baseUrl.replace(/\/+$/, '')}/v1`,
        apiKey: 'ollama',
        model: ai.local.model,
        visionModel: ai.local.visionModel,
        temperature: ai.temperature,
        timeoutMs: 300000, // first token on a cold local model can be slow
      });
    } else if (ai.mode === 'byok') {
      const p = BYOK[ai.byokProvider];
      if (!p) throw new Error(`Unknown provider "${ai.byokProvider}"`);
      const apiKey = this.settings.getSecret(p.secret);
      if (!apiKey) throw new Error(`No ${p.name} API key saved. Add it in Settings > AI.`);
      const cfg = ai[ai.byokProvider] || {};
      client = new ChatClient({ name: p.name, baseUrl: p.baseUrl, apiKey, headers: p.headers, model: cfg.model, visionModel: cfg.visionModel, temperature: ai.temperature });
      client.pickModel = (kind, failed) => this.pickReplacement(ai.byokProvider, p, apiKey, kind, failed);
      // When the cloud provider's free allowance runs out, carry on with Ollama on this PC.
      if (ai.local && ai.local.model && ai.localBackup !== false) {
        client.backup = new ChatClient({
          name: 'Ollama',
          baseUrl: `${ai.local.baseUrl.replace(/\/+$/, '')}/v1`,
          apiKey: 'ollama',
          model: ai.local.model,
          temperature: ai.temperature,
          timeoutMs: 300000,
        });
      }
    } else if (ai.mode === 'hosted') {
      if (!this.settings.getSecret('hostedToken')) await this.registerHosted();
      client = new ChatClient({
        name: 'JARVIS Cloud',
        baseUrl: `${ai.hosted.baseUrl.replace(/\/+$/, '')}/v1`,
        apiKey: this.settings.getSecret('hostedToken'),
        model: 'default',
        visionModel: 'vision',
        temperature: ai.temperature,
        timeoutMs: 120000,
      });
    } else {
      throw new Error(`Unknown AI mode "${ai.mode}"`);
    }
    this.cache = client;
    this.cacheKey = key;
    return client;
  }

  /** Quick connectivity test used by Settings/Onboarding. */
  async test() {
    const c = await this.client();
    const started = Date.now();
    const r = await c.chat({ messages: [{ role: 'user', content: 'Reply with exactly: Online.' }], maxTokens: 10 });
    return { ok: true, provider: c.name, model: c.model, reply: r.content, ms: Date.now() - started };
  }
}

module.exports = { Providers, BYOK };
