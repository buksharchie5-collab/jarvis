'use strict';
// Raw mouse and keyboard control (via pyautogui in the sidecar, with FAILSAFE on).
// Typing is guarded: never into password fields, never card numbers or password-like strings.

const RISKY_KEYS = /^(enter|return)$/i;

module.exports = [
  {
    name: 'mouse_click',
    description: 'Click at absolute screen coordinates (physical pixels). Prefer click_element, which finds things for you. Use only when you already know exact coordinates.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer' },
        y: { type: 'integer' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clicks: { type: 'integer', description: '1 = single, 2 = double click' },
      },
      required: ['x', 'y'],
    },
    async run({ x, y, button = 'left', clicks = 1 }, ctx) {
      return ctx.py('input.click', { x, y, button, clicks: Math.min(3, Math.max(1, clicks)) });
    },
  },
  {
    name: 'mouse_move',
    description: 'Move the mouse pointer to absolute screen coordinates.',
    parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } }, required: ['x', 'y'] },
    async run({ x, y }, ctx) { return ctx.py('input.move', { x, y, duration: 0.15 }); },
  },
  {
    name: 'scroll',
    description: 'Scroll the mouse wheel. Positive = up, negative = down. Optionally at a screen position.',
    parameters: {
      type: 'object',
      properties: { amount: { type: 'integer', description: 'Wheel notches, e.g. -5 to scroll down' }, x: { type: 'integer' }, y: { type: 'integer' } },
      required: ['amount'],
    },
    async run(args, ctx) { return ctx.py('input.scroll', args); },
  },
  {
    name: 'type_text',
    description: 'Type text into the currently focused field. Will refuse password fields, passwords and payment details - ask the user to type those.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        press_enter: { type: 'boolean', description: 'Press Enter after typing' },
      },
      required: ['text'],
    },
    async run({ text, press_enter = false }, ctx) {
      let focus = {};
      try { focus = await ctx.py('input.focus_info', {}); } catch { /* best effort */ }
      const refusal = ctx.safety.checkTypedText(text, focus);
      if (refusal) return { refused: true, message: refusal };
      if (press_enter && /send|message|chat|reply|comment|post|tweet/i.test(`${focus.windowTitle} ${focus.name}`)) {
        const ok = await ctx.confirm(`Send this message in ${focus.windowTitle || 'the active window'}?`, `"${text.slice(0, 200)}"`);
        if (!ok) return { cancelled: true, message: 'User did not confirm sending. Text was not typed.' };
      }
      await ctx.py('input.type', { text, interval: 0.01 }, { timeout: 120000 });
      if (press_enter) await ctx.py('input.press', { key: 'enter' });
      return { typed: text.length, pressedEnter: press_enter, field: focus.name || null };
    },
  },
  {
    name: 'press_keys',
    description: 'Press a key or key combination, e.g. ["ctrl","t"] for a new tab, ["alt","tab"], ["win"], ["enter"], ["esc"]. Keys use pyautogui names.',
    parameters: {
      type: 'object',
      properties: {
        keys: { type: 'array', items: { type: 'string' }, description: 'Keys pressed together, in order' },
        repeat: { type: 'integer', description: 'Times to press (default 1)' },
      },
      required: ['keys'],
    },
    async run({ keys, repeat = 1 }, ctx) {
      const list = (Array.isArray(keys) ? keys : [keys]).map((k) => String(k).toLowerCase());
      if (list.length === 1 && RISKY_KEYS.test(list[0])) {
        let focus = {};
        try { focus = await ctx.py('input.focus_info', {}); } catch { /* ignore */ }
        if (/send|message|chat|checkout|payment|order|purchase/i.test(`${focus.windowTitle} ${focus.name}`)) {
          const ok = await ctx.confirm(`Press Enter in "${focus.windowTitle}"?`, 'This may send or submit something.');
          if (!ok) return { cancelled: true, message: 'User did not confirm.' };
        }
      }
      if (list.includes('delete') && list.includes('shift')) {
        const ok = await ctx.confirm('Press Shift+Delete?', 'This permanently deletes the selection in most apps.');
        if (!ok) return { cancelled: true, message: 'User did not confirm.' };
      }
      return ctx.py('input.hotkey', { keys: list, repeat: Math.min(50, Math.max(1, repeat)) });
    },
  },
];
