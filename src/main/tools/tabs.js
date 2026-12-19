'use strict';
// Switch apps and browser tabs without touching the mouse or keyboard
// (window focus + UI Automation "select" on the tab).
const { score } = require('../services/appIndex');

async function focusWindow(ctx, query) {
  const windows = await ctx.py('window.list', {});
  const best = windows
    .map((w) => ({ ...w, s: Math.max(score(query, w.title), score(query, (w.app || '').replace(/\.exe$/i, ''))) }))
    .filter((w) => w.s >= 60)
    .sort((a, b) => b.s - a.s)[0];
  if (!best) return null;
  await ctx.py('window.action', { id: best.id, action: 'focus' });
  return best;
}

module.exports = [
  {
    name: 'switch_tab',
    platforms: ['win32'],
    description: 'Switch to an open browser tab by its title (e.g. "YouTube", "Gmail"). Does not move the mouse or type.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run({ name }, ctx) {
      return ctx.py('uia.switch_tab', { name }, { timeout: 8000 });
    },
  },
  {
    name: 'switch_to',
    description: 'Bring an open app window or browser tab to the front by name ("Spotify", "Discord", "YouTube"). No mouse or keyboard control. Prefer this over clicking.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run({ name }, ctx) {
      const w = await focusWindow(ctx, name);
      if (w) return { switched: w.title, kind: 'window' };
      if (process.platform === 'win32') {
        const r = await ctx.py('uia.switch_tab', { name }, { timeout: 8000 });
        if (r && r.switched) return { switched: r.switched, kind: 'tab' };
        return { error: `Nothing open called "${name}".${r && r.error && /Open tabs/.test(r.error) ? ' ' + r.error.split('. ').pop() : ''}` };
      }
      return { error: `No open window called "${name}".` };
    },
  },
];
