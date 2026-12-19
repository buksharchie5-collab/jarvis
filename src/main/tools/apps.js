'use strict';
// Launch / close / switch applications and windows - direct methods first.
const { execFile } = require('child_process');
const { listSteamGames } = require('../services/steam');
const { score } = require('../services/appIndex');

function taskkill(imageName, force) {
  return new Promise((resolve, reject) => {
    const args = ['/IM', imageName.endsWith('.exe') ? imageName : `${imageName}.exe`];
    if (force) args.push('/F');
    execFile('taskkill', args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

async function findWindow(ctx, query) {
  const windows = await ctx.py('window.list', {});
  const ranked = windows
    .map((w) => ({ ...w, score: Math.max(score(query, w.title), score(query, w.app || '')) }))
    .filter((w) => w.score >= 45)
    .sort((a, b) => b.score - a.score);
  return { best: ranked[0], windows };
}

module.exports = [
  {
    name: 'open_app',
    description: 'Open/launch an installed application by name (e.g. "Spotify", "Chrome", "Discord", "Notepad", "Steam"). System tools (Settings, Control Panel, terminals, Task Manager) are not allowed. Uses Start Menu shortcuts, Store apps and known URIs. If the app is already open this brings it to the front.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'App name as the user said it' } },
      required: ['name'],
    },
    async run({ name }, ctx) {
      // If it's already running, just focus it - faster and avoids duplicate instances.
      try {
        const { best } = await findWindow(ctx, name);
        if (best && best.score >= 80) {
          await ctx.py('window.action', { id: best.id, action: 'focus' });
          return { alreadyOpen: true, focused: best.title };
        }
      } catch { /* sidecar unavailable: launch anyway */ }
      const r = await ctx.appIndex.launch(name);
      return { ...r, note: 'Launched. Use wait then list_windows to confirm it opened if the next step depends on it.' };
    },
  },
  {
    name: 'find_app',
    description: 'Search installed applications and games by name. Use when unsure of an app\'s exact name.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    async run({ query }, ctx) {
      return (await ctx.appIndex.search(query, 10)).map((a) => ({ name: a.name, kind: a.kind, score: Math.round(a.score) }));
    },
  },
  {
    name: 'list_windows',
    description: 'List open windows with their titles and apps, and which one is active.',
    parameters: { type: 'object', properties: {} },
    async run(_args, ctx) {
      const windows = await ctx.py('window.list', {});
      return windows.slice(0, 40).map((w) => ({ id: w.id, title: w.title, app: w.app, active: w.active, minimized: w.minimized }));
    },
  },
  {
    name: 'window_action',
    description: 'Focus (switch to), minimize, maximize, restore or close a window, matched by title or app name. Closing asks the app to close normally (it may prompt to save).',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Window title or app name, e.g. "Spotify" or "Untitled - Notepad"' },
        action: { type: 'string', enum: ['focus', 'minimize', 'maximize', 'restore', 'close'] },
      },
      required: ['target', 'action'],
    },
    async run({ target, action }, ctx) {
      const { best, windows } = await findWindow(ctx, target);
      if (!best) return { error: `No window matching "${target}". Open windows: ${windows.slice(0, 12).map((w) => w.title).join(' | ')}` };
      await ctx.py('window.action', { id: best.id, action });
      return { ok: true, action, window: best.title };
    },
  },
  {
    name: 'force_quit_app',
    description: 'Forcefully terminate an application process (unsaved work is lost). Only use if a normal close failed.',
    platforms: ['win32'],
    parameters: {
      type: 'object',
      properties: { process_name: { type: 'string', description: 'Executable name, e.g. "chrome.exe"' } },
      required: ['process_name'],
    },
    confirm: ({ process_name }) => ({ title: `Force quit ${process_name}?`, detail: 'Any unsaved work in that app will be lost.' }),
    async run({ process_name }) {
      const out = await taskkill(process_name, true);
      return { ok: true, output: out };
    },
  },
  {
    name: 'launch_steam_game',
    description: 'Launch an installed Steam game directly by name (e.g. "Rocket League"). Much faster than clicking through Steam.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run({ name }, ctx) {
      const games = await listSteamGames(true);
      if (!games.length) return { error: 'No Steam installation or games found on this computer.' };
      const ranked = games.map((g) => ({ ...g, s: score(name, g.name) })).sort((a, b) => b.s - a.s);
      const best = ranked[0];
      if (best.s < 55) return { error: `No installed Steam game matches "${name}". Installed: ${games.slice(0, 25).map((g) => g.name).join(', ')}` };
      await ctx.shell.openExternal(`steam://rungameid/${best.appid}`);
      return { launched: best.name, appid: best.appid, note: 'Steam may take a few seconds to start the game.' };
    },
  },
  {
    name: 'list_steam_games',
    description: 'List installed Steam games.',
    parameters: { type: 'object', properties: {} },
    async run() {
      return (await listSteamGames(true)).map((g) => g.name);
    },
  },
];
