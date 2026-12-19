'use strict';
// Tool registry. Every *.js file in this folder (except index.js and files starting
// with "_") is loaded automatically, plus any *.js dropped into
//   %APPDATA%/JARVIS/tools   (Windows)   or   ~/Library/Application Support/JARVIS/tools (macOS)
// so new tools can be added after installation without rebuilding. See README.md here.
const fs = require('fs');
const path = require('path');
const { paths } = require('../paths');
const lockdown = require('../lockdown');

function validateTool(t, file) {
  const problems = [];
  if (!t || typeof t !== 'object') problems.push('export is not an object');
  else {
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(t.name || '')) problems.push('name must be snake_case');
    if (!t.description) problems.push('missing description');
    if (typeof t.run !== 'function') problems.push('missing run(args, ctx)');
    if (t.parameters && t.parameters.type !== 'object') problems.push('parameters must be a JSON schema of type "object"');
  }
  if (problems.length) throw new Error(`${path.basename(file)}: ${problems.join(', ')}`);
}

function coerceArgs(schema, args) {
  const out = { ...(args || {}) };
  const props = schema?.properties || {};
  for (const [k, spec] of Object.entries(props)) {
    if (out[k] == null) continue;
    if ((spec.type === 'number' || spec.type === 'integer') && typeof out[k] === 'string' && out[k].trim() !== '') {
      const n = Number(out[k]);
      if (Number.isFinite(n)) out[k] = spec.type === 'integer' ? Math.round(n) : n;
    }
    if (spec.type === 'boolean' && typeof out[k] === 'string') out[k] = out[k].toLowerCase() === 'true';
    if (spec.type === 'array' && typeof out[k] === 'string') {
      try { out[k] = JSON.parse(out[k]); } catch { out[k] = out[k].split(',').map((s) => s.trim()).filter(Boolean); }
    }
  }
  const missing = (schema?.required || []).filter((k) => out[k] == null || out[k] === '');
  if (missing.length) throw new Error(`Missing required argument(s): ${missing.join(', ')}`);
  return out;
}

class ToolRegistry {
  constructor({ activity }) {
    this.activity = activity;
    this.tools = new Map();
    this.errors = [];
  }

  load() {
    this.tools.clear();
    this.errors = [];
    const dirs = [{ dir: paths.builtinTools, source: 'builtin' }, { dir: paths.userTools(), source: 'user' }];
    for (const { dir, source } of dirs) {
      let files = [];
      try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'index.js' && !f.startsWith('_')); } catch { continue; }
      for (const f of files) {
        const file = path.join(dir, f);
        try {
          delete require.cache[require.resolve(file)];
          const mod = require(file);
          const list = Array.isArray(mod) ? mod : (Array.isArray(mod.tools) ? mod.tools : [mod]);
          for (const t of list) {
            validateTool(t, file);
            if (t.platforms && !t.platforms.includes(process.platform)) continue;
            if (lockdown.BANNED_TOOLS.has(t.name)) { this.errors.push(`${f}: tool ${t.name} is not allowed`); continue; }
            if (this.tools.has(t.name) && source === 'builtin') throw new Error(`duplicate tool name ${t.name}`);
            this.tools.set(t.name, { ...t, source, file: f });
          }
        } catch (err) {
          this.errors.push(err.message);
          console.error('[tools] failed to load', f, err.message);
        }
      }
    }
    return this;
  }

  /** OpenAI-style tool definitions for the model. */
  definitions() {
    return [...this.tools.values()].map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters || { type: 'object', properties: {} },
      },
    }));
  }

  list() {
    return [...this.tools.values()].map((t) => ({ name: t.name, description: t.description, source: t.source, file: t.file, guarded: Boolean(t.confirm) }));
  }

  /**
   * Execute a tool with confirmation gating and activity logging.
   * Errors are returned to the model as data, so it can adapt instead of crashing the loop.
   */
  async execute(name, rawArgs, ctx) {
    // Right after STOP nothing runs at all, even if a stale call slips through.
    if (ctx.signal?.aborted || (ctx.safety && Date.now() - (ctx.safety.killedAt || 0) < 3000)) {
      return { cancelled: true, message: 'Stopped by the user. Do nothing further.' };
    }
    const tool = this.tools.get(name);
    if (!tool) return { error: `Unknown tool "${name}". Available: ${[...this.tools.keys()].join(', ')}` };
    let args;
    try { args = coerceArgs(tool.parameters, rawArgs); } catch (err) { return { error: err.message }; }

    // Hard limits (no power, terminal, system settings, system windows, system keys).
    const block = await lockdown.check(name, args, ctx);
    if (block) {
      this.activity.log('blocked', `${name} blocked - ${block.error.split('. JARVIS')[0]}`, 'warn', name);
      return block;
    }

    // Intent guard: some tools only run when the user's own words asked for them,
    // so a confused model can't decide to (say) lock or shut down the PC.
    if (tool.intent && !(tool.intent instanceof RegExp ? tool.intent.test(ctx.userText || '') : true)) {
      this.activity.log('blocked', `${name} blocked: the request did not ask for it`, 'warn', name);
      return { error: `Refused: ${name} only runs when the user explicitly asks for it, and they did not. Do not try other ways to do this.` };
    }

    // Static confirmation gate declared by the tool.
    if (tool.confirm) {
      let req = typeof tool.confirm === 'function' ? await tool.confirm(args, ctx) : `Run ${name}?`;
      if (req) {
        if (typeof req === 'string') req = { title: req };
        const ok = await ctx.safety.confirm({ ...req, tool: name, args }, ctx.signal);
        if (!ok) {
          return { cancelled: true, declined: true, message: 'The user did NOT confirm, so nothing was done.' };
        }
      }
    }

    if (ctx.signal?.aborted) return { cancelled: true, message: 'Task was stopped.' };
    const entry = this.activity.begin('tool', name, args);
    try {
      const result = await tool.run(args, ctx);
      // Remember which window this task is working in (see lockdown.js typing rule).
      if (/^(open_app|window_action|mouse_click|click_element|launch_steam_game|spotify_play)$/.test(name) && !(result && (result.error || result.cancelled)) && ctx.py) {
        if (name === 'open_app' || name === 'launch_steam_game') await new Promise((r) => setTimeout(r, 1200));
        try { const w = await ctx.py('window.active', {}, { timeout: 3000 }); if (w && w.id) ctx.controlTarget = { id: w.id, app: String(w.app || '').toLowerCase(), title: w.title }; } catch { /* ignore */ }
      }
      entry.done(typeof result === 'string' ? result : JSON.stringify(result ?? 'ok').slice(0, 1500));
      return result ?? { ok: true };
    } catch (err) {
      const message = ctx.signal?.aborted ? 'Stopped by user.' : err.message;
      entry.fail(message);
      return { error: message };
    }
  }
}

module.exports = { ToolRegistry };
