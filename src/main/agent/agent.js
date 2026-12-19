'use strict';
// The agent loop: plan -> act (tool calls) -> observe -> repeat, until the model gives a
// final answer, the step budget runs out, or the kill switch aborts the task.
const { EventEmitter } = require('events');
const { buildSystemPrompt } = require('./prompt');

const MAX_TOOL_RESULT_CHARS = 6000;

function truncate(s, n = MAX_TOOL_RESULT_CHARS) {
  return s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s;
}

class Agent extends EventEmitter {
  constructor({ settings, store, providers, tools, makeContext }) {
    super();
    this.settings = settings;
    this.store = store;
    this.providers = providers;
    this.tools = tools;
    this.makeContext = makeContext; // (signal) => tool context
    this.plan = [];
  }

  // ---------- plan panel ----------
  setPlan(steps) {
    this.plan = steps.map((text, i) => ({ index: i, text: String(text), status: i === 0 ? 'active' : 'pending' }));
    this.emit('plan', this.plan);
  }
  markStep(index, status, note) {
    const step = this.plan[index];
    if (!step) return false;
    step.status = status;
    if (note) step.note = note;
    if (status === 'done') {
      const next = this.plan.find((s) => s.status === 'pending');
      if (next) next.status = 'active';
    }
    this.emit('plan', this.plan);
    return true;
  }

  history() {
    const turns = Math.max(0, Number(this.settings.get('ai.historyTurns')) || 12);
    const msgs = this.store.recentMessages(turns * 2).filter((m) => m.role === 'user' || m.role === 'assistant');
    // Drop instant-command turns (user line + its "(instant)" reply).
    const out = [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role === 'user' && msgs[i + 1]?.role === 'assistant' && String(msgs[i + 1].content).startsWith('(instant) ')) { i++; continue; }
      if (msgs[i].role === 'assistant' && String(msgs[i].content).startsWith('(instant) ')) continue;
      out.push({ role: msgs[i].role, content: msgs[i].content });
    }
    return out;
  }

  /** Conversation only: one quick reply, no tools offered, so nothing on the PC is touched. */
  async talk(text, signal, onSentence) {
    let system = buildSystemPrompt({ settings: this.settings, facts: this.store.listFacts() });
    system += '\nThis is casual conversation, not a task: reply naturally in one or two short spoken sentences. You have no tools in this reply. If the user actually wants something done on the computer, ask them to say it as a command, e.g. "open Spotify".';
    if (this.settings.get('ai.mode') === 'local' && /qwen3/i.test(this.settings.get('ai.local.model') || '')) system += '\n/no_think';
    const messages = [{ role: 'system', content: system }, ...this.history().slice(-8), { role: 'user', content: text }];
    const client = await this.providers.client();
    try {
      if (!onSentence || !client.chatStream) {
        const res = await client.chat({ messages, tools: [], signal, maxTokens: 220 });
        return (res.content || '').trim() || 'Quite.';
      }
      // Speak each sentence as soon as it is complete instead of waiting for the whole reply.
      // Each sentence goes out the moment it is complete; a final empty call marks the end.
      let sent = 0;
      const push = (s) => onSentence(s, false);
      const res = await client.chatStream({ messages, signal, maxTokens: 220, onText: (all) => {
        const rest = all.slice(sent);
        const m = /^[\s\S]*?[.!?](?=\s)/.exec(rest);
        if (m && m[0].trim().length >= 12) { push(m[0].trim()); sent += m[0].length; }
      } });
      const full = (res.content || '').trim();
      const tail = full.slice(sent).trim();
      if (tail) push(tail);
      onSentence('', true);
      return full || 'Quite.';
    } catch (err) {
      if (signal && signal.aborted) throw err;
      // Small talk should never end in an error message.
      return "Sorry, I didn't quite catch that. Could you say it again?";
    }
  }

  /**
   * Run one user request to completion.
   * @param {string} text
   * @param {AbortSignal} signal
   * @returns {Promise<string>} final spoken reply
   */
  async run(text, signal) {
    this.plan = [];
    this.emit('plan', this.plan);
    const ctx = this.makeContext(signal, this);
    ctx.userText = text; // tools with an intent guard check what the user actually asked
    const addr = this.settings.get('user.address') || 'sir';
    const callCounts = new Map(); // same tool + same args, per task
    let totalCalls = 0;
    let nudged = false;
    const toolDefs = this.tools.definitions();
    let system = buildSystemPrompt({ settings: this.settings, facts: this.store.listFacts() });
    // Qwen3 'thinks' out loud by default, which is slow; switch that off for snappy replies.
    if (this.settings.get('ai.mode') === 'local' && /qwen3/i.test(this.settings.get('ai.local.model') || '')) system += '\n/no_think';
    const messages = [{ role: 'system', content: system }, ...this.history(), { role: 'user', content: text }];
    const maxSteps = Math.min(60, Math.max(3, Number(this.settings.get('ai.maxSteps')) || 20));
    let retriedAuth = false;

    for (let step = 1; step <= maxSteps; step++) {
      if (signal.aborted) throw new Error('Aborted');
      this.emit('status', { phase: 'thinking', step });

      let res;
      try {
        const client = await this.providers.client();
        res = await client.chat({ messages, tools: toolDefs, signal, maxTokens: 1024 });
      } catch (err) {
        if (signal.aborted) throw new Error('Aborted');
        if (err.status === 401 && this.settings.get('ai.mode') === 'hosted' && !retriedAuth) {
          retriedAuth = true;
          this.settings.setSecret('hostedToken', '');
          step--;
          continue;
        }
        throw err;
      }

      if (!res.toolCalls.length) {
        // Small models sometimes *say* they're doing something without calling a tool.
        // Catch "Opening X..." / "Checking..." style claims once and make it act or admit it can't.
        const claim = /^(opening|launching|closing|locking|checking|running|starting|setting|playing|searching|turning|shutting|restarting|moving|deleting|creating|sending|typing)\b|\.\.\.\s*$/i;
        if (!nudged && claim.test((res.content || '').trim())) {
          nudged = true;
          messages.push({ role: 'assistant', content: res.content });
          messages.push({ role: 'user', content: 'You did not call any tool, so nothing happened. Either call the right tool now, or say plainly that you cannot do it (for example because it is not allowed).' });
          continue;
        }
        const answer = (res.content || '').trim();
        if (!answer && !nudged) {
          nudged = true;
          messages.push({ role: 'user', content: totalCalls
            ? 'Now answer my question in one or two short sentences using those tool results.'
            : 'You did not call any tool and gave no answer. Call the right tool now, or say plainly that you cannot do it.' });
          continue;
        }
        if (!answer) return totalCalls ? "That's done, though I couldn't put the result into words." : "I'm afraid I didn't manage that one.";
        return answer;
      }

      if (res.content) this.emit('thought', res.content);
      messages.push({
        role: 'assistant',
        content: res.content || '',
        tool_calls: res.toolCalls.map((tc) => ({
          id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
        })),
      });

      for (const tc of res.toolCalls) {
        if (signal.aborted) throw new Error('Aborted');
        // Loop breakers: small models sometimes repeat the same call forever.
        const key = tc.name + JSON.stringify(tc.arguments || {});
        const n = (callCounts.get(key) || 0) + 1;
        callCounts.set(key, n);
        totalCalls++;
        const repeatable = /^(wait|mark_step|look_at_screen|scroll|press_keys|mouse_click|click_element|list_ui_elements)$/.test(tc.name);
        if ((n >= 3 && !repeatable) || n >= 6 || totalCalls > 30) {
          this.emit('status', { phase: 'loop-stopped', tool: tc.name });
          return `I seem to be going round in circles with ${tc.name.replace(/_/g, ' ')}, ${addr}, so I've stopped. Could you put it another way?`;
        }
        this.emit('tool', { phase: 'start', name: tc.name, args: tc.arguments, step });
        const result = await this.tools.execute(tc.name, tc.arguments || {}, ctx);
        this.emit('tool', { phase: 'end', name: tc.name, result, step });
        // A declined confirmation ends the whole task: no trying other routes.
        if (result && result.declined) {
          return `Very well, ${addr}. I've left it alone.`;
        }
        let content;
        try { content = typeof result === 'string' ? result : JSON.stringify(result); } catch { content = String(result); }
        messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.name, content: truncate(`[${tc.name} result] ${content || 'ok'}`) });
      }
    }
    return `I've reached my limit of ${maxSteps} steps on that one, ${this.settings.get('user.address') || 'sir'}. Shall I keep going?`;
  }
}

module.exports = { Agent };
