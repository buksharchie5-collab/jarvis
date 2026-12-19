'use strict';
// Builds a searchable index of installed applications so JARVIS can launch apps
// directly (Start Menu shortcuts, UWP/Store apps, Steam games, macOS .app bundles)
// instead of clicking around the desktop.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { shell } = require('electron');
const { listSteamGames } = require('./steam');

// Common names people say -> direct launch targets.
const WIN_ALIASES = {
  'settings': { uri: 'ms-settings:' },
  'windows settings': { uri: 'ms-settings:' },
  'calculator': { exe: 'calc.exe' },
  'notepad': { exe: 'notepad.exe' },
  'paint': { exe: 'mspaint.exe' },
  'file explorer': { exe: 'explorer.exe' },
  'explorer': { exe: 'explorer.exe' },
  'files': { exe: 'explorer.exe' },
  'task manager': { exe: 'taskmgr.exe' },
  'command prompt': { exe: 'cmd.exe' },
  'powershell': { exe: 'powershell.exe' },
  'terminal': { exe: 'wt.exe' },
  'control panel': { exe: 'control.exe' },
  'snipping tool': { uri: 'ms-screenclip:' },
  'spotify': { uri: 'spotify:', preferIndex: true },
  'steam': { uri: 'steam://open/main', preferIndex: true },
  'discord': { uri: 'discord://', preferIndex: true },
  'edge': { uri: 'microsoft-edge:' },
  'microsoft edge': { uri: 'microsoft-edge:' },
  'store': { uri: 'ms-windows-store:' },
  'camera': { uri: 'microsoft.windows.camera:' },
  'mail': { uri: 'outlookmail:' },
  'calendar': { uri: 'outlookcal:' },
};

function norm(s) {
  return String(s).toLowerCase().replace(/\(.*?\)|®|™/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

function dice(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a); const B = bigrams(b);
  let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) || 0);
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

// Collapse doubled letters ("rroblox" -> "roblox") so speech-to-text stutters still match.
const squash = (s) => s.replace(/(.)\1+/g, '$1');

// Edit distance, for near-miss spellings ("robloks", "spotfy").
function lev(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

// Helpers, installers and uninstallers lose ties against the real app.
const SIDEKICK = /\b(studio|installer|install|uninstall|uninstaller|setup|updater|update|helper|help|readme|manual|documentation|crash|reporter|launcher settings|safe mode|website|support)\b/;

function score(query, name) {
  const base = rawScore(query, name);
  const n = norm(name); const q = norm(query);
  const penalty = SIDEKICK.test(n) && !SIDEKICK.test(q) ? 8 : 0;
  return Math.max(0, base - penalty);
}

function rawScore(query, name) {
  let q = norm(query); let n = norm(name);
  if (!q || !n) return 0;
  if (squash(q) === squash(n)) return 100;
  const sq = squash(q); const sn = squash(n);
  if (sn.startsWith(sq + ' ') && sq.length >= 3) q = sq, n = sn;
  const first = sn.split(' ')[0];
  if (q.length >= 4 && lev(sq, first) <= (sq.length >= 7 ? 2 : 1)) return 70;
  if (q === n) return 100;
  if (n.startsWith(q + ' ') || n.startsWith(q)) return 85 - Math.min(20, n.length - q.length);
  if (n.split(' ').includes(q)) return 75;
  if (n.includes(q)) return 65;
  const qt = q.split(' '); const nt = n.split(' ');
  const overlap = qt.filter((t) => nt.some((x) => x.startsWith(t))).length / qt.length;
  return Math.max(overlap * 60, dice(q, n) * 70);
}

function walk(dir, exts, out, depth = 0) {
  if (depth > 5) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.endsWith('.app')) out.push(full);
      else walk(full, exts, out, depth + 1);
    } else if (exts.some((x) => e.name.toLowerCase().endsWith(x))) {
      out.push(full);
    }
  }
}

function getStartApps() {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 15000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout.trim()) return resolve([]);
      try {
        const data = JSON.parse(stdout);
        resolve((Array.isArray(data) ? data : [data]).filter((a) => a && a.Name && a.AppID));
      } catch { resolve([]); }
    });
  });
}

class AppIndex {
  constructor() {
    this.apps = [];
    this.builtAt = 0;
    this.building = null;
  }

  async build(force = false) {
    if (!force && this.apps.length && Date.now() - this.builtAt < 10 * 60 * 1000) return this.apps;
    if (this.building) return this.building;
    this.building = this._build().finally(() => { this.building = null; });
    return this.building;
  }

  async _build() {
    const apps = [];
    const seen = new Set();
    const add = (app) => {
      const key = norm(app.name) + '|' + app.kind;
      if (!app.name || seen.has(key)) return;
      if (/uninstall|readme|help|documentation|release notes|website|support/i.test(app.name)) return;
      seen.add(key);
      apps.push(app);
    };

    if (process.platform === 'win32') {
      const dirs = [
        path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        path.join(os.homedir(), 'Desktop'),
        path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
      ];
      const files = [];
      for (const d of dirs) walk(d, ['.lnk', '.url'], files);
      for (const f of files) add({ name: path.basename(f).replace(/\.(lnk|url)$/i, ''), kind: 'shortcut', target: f });
      for (const a of await getStartApps()) {
        // AppIDs containing "!" are packaged (UWP/Store) apps.
        add({ name: a.Name, kind: 'uwp', target: a.AppID });
      }
    } else if (process.platform === 'darwin') {
      const files = [];
      for (const d of ['/Applications', '/System/Applications', path.join(os.homedir(), 'Applications')]) walk(d, [], files);
      for (const f of files) add({ name: path.basename(f, '.app'), kind: 'macapp', target: f });
    } else if (process.platform === 'linux') {
      // Fedora & other distros: .desktop launchers (system, user, Flatpak, Snap).
      const dirs = ['/usr/share/applications', '/usr/local/share/applications', path.join(os.homedir(), '.local/share/applications'),
        '/var/lib/flatpak/exports/share/applications', path.join(os.homedir(), '.local/share/flatpak/exports/share/applications'), '/var/lib/snapd/desktop/applications'];
      for (const d of dirs) {
        let names = [];
        try { names = fs.readdirSync(d).filter((n) => n.endsWith('.desktop')); } catch { continue; }
        for (const n of names) {
          let txt = '';
          try { txt = fs.readFileSync(path.join(d, n), 'utf8'); } catch { continue; }
          const entry = txt.split(/\n\[/)[0];
          if (/^NoDisplay=true/m.test(entry) || /^Hidden=true/m.test(entry) || !/^Type=Application/m.test(entry)) continue;
          const name = (entry.match(/^Name=(.+)$/m) || [])[1];
          if (name) add({ name: name.trim(), kind: 'desktop', target: n.replace(/\.desktop$/, '') });
        }
      }
    }

    for (const g of await listSteamGames()) add({ name: g.name, kind: 'steam', target: g.appid });

    this.apps = apps;
    this.builtAt = Date.now();
    return apps;
  }

  async search(query, limit = 8) {
    await this.build();
    return this.apps
      .map((a) => ({ ...a, score: score(query, a.name) }))
      .filter((a) => a.score >= 40)
      .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
      .slice(0, limit);
  }

  /** Launch the best match for a spoken app name. Returns a description of what was done. */
  async launch(query) {
    const q = norm(query);
    const alias = process.platform === 'win32' ? WIN_ALIASES[q] : null;
    const [best] = await this.search(query, 1);
    if (alias && !(alias.preferIndex && best && best.score >= 85)) {
      if (alias.uri) { await shell.openExternal(alias.uri); return { launched: q, via: `URI ${alias.uri}` }; }
      if (alias.exe) { spawn(alias.exe, [], { detached: true, stdio: 'ignore', shell: false }).unref(); return { launched: q, via: alias.exe }; }
    }
    if (!best || best.score < 55) {
      const suggestions = (await this.search(query, 5)).map((a) => a.name);
      throw new Error(`No installed app matches "${query}".${suggestions.length ? ' Closest: ' + suggestions.join(', ') : ''}`);
    }
    await this.launchEntry(best);
    return { launched: best.name, via: best.kind, score: Math.round(best.score) };
  }

  async launchEntry(app) {
    switch (app.kind) {
      case 'shortcut': {
        // Start the shortcut's program directly (fast, and works where ShellExecute
        // refuses, e.g. Roblox); fall back to opening the shortcut, then Explorer.
        if (process.platform === 'win32' && /\.lnk$/i.test(app.target)) {
          try {
            const link = shell.readShortcutLink(app.target);
            if (link.target && /\.exe$/i.test(link.target) && fs.existsSync(link.target)) {
              const args = link.args ? link.args.match(/"[^"]*"|\S+/g).map((x) => x.replace(/^"|"$/g, '')) : [];
              spawn(link.target, args, { cwd: link.cwd || path.dirname(link.target), detached: true, stdio: 'ignore', windowsHide: false }).unref();
              break;
            }
          } catch { /* fall through */ }
        }
        const err = await shell.openPath(app.target);
        if (err) spawn('explorer.exe', [app.target], { detached: true, stdio: 'ignore' }).unref();
        break;
      }
      case 'uwp':
        if (/^[a-z]+:\/\//i.test(app.target) && !/^[a-z]:/i.test(app.target)) { await shell.openExternal(app.target); break; }
        if (/^[a-z]:\\.*\.exe$/i.test(app.target) && fs.existsSync(app.target)) {
          spawn(app.target, [], { cwd: path.dirname(app.target), detached: true, stdio: 'ignore' }).unref();
          break;
        }
        spawn('explorer.exe', [`shell:AppsFolder\\${app.target}`], { detached: true, stdio: 'ignore' }).unref();
        break;
      case 'desktop':
        spawn('gtk-launch', [app.target], { detached: true, stdio: 'ignore' }).unref();
        break;
      case 'macapp':
        spawn('open', ['-a', app.target], { detached: true, stdio: 'ignore' }).unref();
        break;
      case 'steam':
        await shell.openExternal(`steam://rungameid/${app.target}`);
        break;
      default:
        throw new Error(`Unknown app kind ${app.kind}`);
    }
  }
}

module.exports = { AppIndex, score, norm };
