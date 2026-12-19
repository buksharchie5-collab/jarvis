'use strict';
// One OpenAI-compatible chat client for every backend:
//   Ollama (/v1), Groq, Gemini (OpenAI-compat endpoint), OpenRouter and the hosted JARVIS backend.
// Supports native tool calling, and automatically falls back to "prompted" tool calling
// (the model emits <tool_call>{...}</tool_call>) for local models without tool support.

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Aborted')); }, { once: true });
  });
}

function stripThinking(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function safeJson(text) {
  if (text && typeof text === 'object') return text;
  try { return JSON.parse(text || '{}'); } catch { /* try to salvage */ }
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* give up */ } }
  return {};
}

function describeToolsForPrompt(tools) {
  return tools.map((t) => {
    const f = t.function;
    return `- ${f.name}: ${f.description}\n  parameters: ${JSON.stringify(f.parameters)}`;
  }).join('\n');
}

const PROMPTED_TOOL_INSTRUCTIONS = (tools) => `

## Tool use
You can call tools. To call one, reply with ONLY this (no other text):
<tool_call>{"name": "tool_name", "arguments": {"param": "value"}}</tool_call>
You may emit several <tool_call> blocks in one reply. Tool results will be sent back to you as messages starting with "TOOL RESULT".
When the task is complete, reply normally with no <tool_call> block.

Available tools:
${describeToolsForPrompt(tools)}`;

/** Rewrite native tool-call history into plain text for models without tool support. */
function toPromptedMessages(messages, tools) {
  return messages.map((m, i) => {
    if (i === 0 && m.role === 'system') return { role: 'system', content: m.content + PROMPTED_TOOL_INSTRUCTIONS(tools) };
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const calls = m.tool_calls.map((tc) => `<tool_call>${JSON.stringify({ name: tc.function.name, arguments: safeJson(tc.function.arguments) })}</tool_call>`).join('\n');
      return { role: 'assistant', content: `${m.content || ''}\n${calls}`.trim() };
    }
    if (m.role === 'tool') return { role: 'user', content: `TOOL RESULT (${m.name || m.tool_call_id}):\n${m.content}` };
    return m;
  });
}

function parsePromptedToolCalls(text) {
  const calls = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let m;
  while ((m = re.exec(text))) {
    const obj = safeJson(m[1]);
    if (obj.name) calls.push({ id: `call_${Date.now()}_${calls.length}`, name: obj.name, arguments: obj.arguments || obj.parameters || {} });
  }
  if (!calls.length) {
    // Some models emit a bare JSON object instead of tags.
    const bare = String(text).trim().replace(/^```(?:json)?|```$/g, '').trim();
    if (bare.startsWith('{') && bare.includes('"name"')) {
      const obj = safeJson(bare);
      if (obj.name && (obj.arguments || obj.parameters)) calls.push({ id: `call_${Date.now()}`, name: obj.name, arguments: obj.arguments || obj.parameters });
    }
  }
  const content = String(text).replace(re, '').trim();
  return { calls, content };
}

function isMissingModel(err) {
  const t = String(err.body || err.message || '');
  return (err.status === 404 || err.status === 400) && /model/i.test(t) && /(does not exist|not found|decommission|deprecat|no longer|not supported|invalid model|unknown model)/i.test(t);
}

class ChatClient {
  /**
   * @param {object} o
   * @param {string} o.name        display name, e.g. "Groq"
   * @param {string} o.baseUrl     OpenAI-compatible base URL ending in /v1 (or equivalent)
   * @param {string} [o.apiKey]
   * @param {string} o.model       text/agent model
   * @param {string} [o.visionModel]
   * @param {object} [o.headers]
   * @param {number} [o.temperature]
   * @param {number} [o.timeoutMs]
   */
  constructor(o) {
    Object.assign(this, { temperature: 0.3, timeoutMs: 120000, headers: {}, ...o });
    this.nativeTools = o.nativeTools !== false;
  }

  async _post(path, body, signal) {
    const url = this.baseUrl.replace(/\/+$/, '') + path;
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) throw new Error('Aborted');
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
            ...this.headers,
          },
          body: JSON.stringify(body),
          signal: combined,
        });
      } catch (err) {
        if (signal?.aborted) throw new Error('Aborted');
        lastErr = new Error(`${this.name}: could not reach ${url} (${err.cause?.code || err.message})`);
        await sleep(800 * (attempt + 1), signal);
        continue;
      }
      if (res.ok) return res.json();
      const text = await res.text().catch(() => '');
      let message = text;
      try { message = JSON.parse(text).error?.message || JSON.parse(text).error || text; } catch { /* raw */ }
      const err = new Error(`${this.name} ${res.status}: ${String(message).slice(0, 400)}`);
      err.status = res.status;
      err.body = String(message);
      if (!RETRYABLE.has(res.status)) throw err;
      lastErr = err;
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 20) * 1000 : 1500 * (attempt + 1), signal);
    }
    throw lastErr;
  }

  /**
   * Chat with optional tools.
   * @returns {Promise<{content: string, toolCalls: {id, name, arguments}[]}>}
   */
  async chat({ messages, tools = [], signal, model, temperature, maxTokens = 1024 }) {
    const useNative = tools.length && this.nativeTools;
    const body = {
      model: model || this.model,
      messages: useNative || !tools.length ? messages : toPromptedMessages(messages, tools),
      temperature: temperature ?? this.temperature,
      max_tokens: maxTokens,
    };
    if (useNative) { body.tools = tools; body.tool_choice = 'auto'; }
    // Reasoning models (gpt-oss) think before answering; keep it brief for snappy replies.
    if (/gpt-oss/i.test(body.model) && /groq|openrouter/i.test(this.baseUrl)) body.reasoning_effort = 'low';

    let data;
    try {
      data = await this._post('/chat/completions', body, signal);
    } catch (err) {
      // Model does not support tools -> switch to prompted mode permanently for this client.
      // Model retired / not available on this key -> ask the provider what exists and switch.
      if (isMissingModel(err) && this.pickModel && !this._repicked) {
        this._repicked = true;
        const next = await this.pickModel('chat', body.model).catch(() => null);
        if (next && next !== body.model) { this.model = next; return this.chat({ messages, tools, signal, temperature, maxTokens }); }
      }
      // Chat-only request, but the model tried to call a tool anyway (gpt-oss does this):
      // retry once with a plain chat model and an explicit "words only" instruction.
      if (!tools.length && !this._chatRetry && /tool choice is none|called a tool|tool_use_failed/i.test(err.body || err.message)) {
        this._chatRetry = true;
        try {
          const plain = /groq/i.test(this.baseUrl) ? 'llama-3.1-8b-instant' : body.model;
          const msgs = [{ role: 'system', content: 'Reply with plain spoken words only. You cannot use any tools.' }, ...messages];
          return await this.chat({ messages: msgs, tools: [], signal, model: plain, temperature, maxTokens });
        } finally { this._chatRetry = false; }
      }
      if (useNative && err.status >= 400 && err.status < 500 && /tool|function/i.test(err.body || err.message)) {
        this.nativeTools = false;
        return this.chat({ messages, tools, signal, model, temperature, maxTokens });
      }
      throw err;
    }

    const msg = data.choices?.[0]?.message || {};
    const content = stripThinking(msg.content);
    if (useNative) {
      const toolCalls = (msg.tool_calls || []).map((tc, i) => ({
        id: tc.id || `call_${Date.now()}_${i}`,
        name: tc.function?.name,
        arguments: safeJson(tc.function?.arguments),
      })).filter((tc) => tc.name);
      // Some models put a tagged call in content even in native mode.
      if (!toolCalls.length && content.includes('<tool_call>')) {
        const parsed = parsePromptedToolCalls(content);
        return { content: parsed.content, toolCalls: parsed.calls };
      }
      return { content, toolCalls };
    }
    if (!tools.length) return { content, toolCalls: [] };
    const parsed = parsePromptedToolCalls(content);
    return { content: parsed.content, toolCalls: parsed.calls };
  }

  /** Ask the vision model about an image. Returns plain text. */
  async vision({ prompt, imageBase64, mime = 'image/jpeg', signal, maxTokens = 600, system }) {
    if (!this.visionModel) throw new Error(`No vision model configured for ${this.name}. Set one in Settings > AI.`);
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${imageBase64}` } },
      ],
    });
    let data;
    try {
      data = await this._post('/chat/completions', { model: this.visionModel, messages, temperature: 0, max_tokens: maxTokens }, signal);
    } catch (err) {
      if (!(isMissingModel(err) && this.pickModel)) throw err;
      const next = await this.pickModel('vision', this.visionModel).catch(() => null);
      if (!next || next === this.visionModel) throw err;
      this.visionModel = next;
      data = await this._post('/chat/completions', { model: next, messages, temperature: 0, max_tokens: maxTokens }, signal);
    }
    return stripThinking(data.choices?.[0]?.message?.content);
  }
}

module.exports = { ChatClient, parsePromptedToolCalls, safeJson, stripThinking };
