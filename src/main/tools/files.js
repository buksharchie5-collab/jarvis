'use strict';
// File tools: find, list, open, move, rename, organise, delete (to Recycle Bin).
// Nothing is ever overwritten silently, bulk changes are previewed and confirmed,
// and deletion always goes to the Recycle Bin / Trash after confirmation.
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const ALIASES = {
  desktop: () => app.getPath('desktop'),
  downloads: () => app.getPath('downloads'),
  documents: () => app.getPath('documents'),
  pictures: () => app.getPath('pictures'),
  music: () => app.getPath('music'),
  videos: () => app.getPath('videos'),
  home: () => os.homedir(),
};

const CATEGORIES = {
  Images: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.heic', '.tif', '.tiff', '.raw'],
  Videos: ['.mp4', '.mkv', '.mov', '.avi', '.webm', '.wmv', '.flv'],
  Audio: ['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.wma'],
  Documents: ['.pdf', '.doc', '.docx', '.txt', '.rtf', '.odt', '.md', '.pages'],
  Spreadsheets: ['.xls', '.xlsx', '.csv', '.ods', '.numbers'],
  Presentations: ['.ppt', '.pptx', '.key', '.odp'],
  Archives: ['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz'],
  Installers: ['.exe', '.msi', '.dmg', '.pkg', '.appx', '.msix'],
  Code: ['.js', '.ts', '.py', '.java', '.c', '.cpp', '.cs', '.html', '.css', '.json', '.xml', '.yml', '.yaml', '.sh', '.ps1'],
};

const SKIP_DIRS = new Set(['node_modules', '.git', 'AppData', '$Recycle.Bin', 'Windows', 'Program Files', 'Program Files (x86)', 'Library', '.cache']);

function resolvePath(p) {
  if (!p) throw new Error('No path given');
  let s = String(p).trim().replace(/^["']|["']$/g, '');
  const first = s.split(/[\\/]/)[0].toLowerCase();
  if (ALIASES[first]) s = path.join(ALIASES[first](), s.slice(first.length));
  if (s.startsWith('~')) s = path.join(os.homedir(), s.slice(1));
  return path.resolve(s);
}

// JARVIS may only change files inside the user's own folders: never Windows,
// Program Files, ProgramData, AppData, other drives' system folders, or hidden
// config folders like .ssh. Anything else is refused outright.
function assertSafeLocation(p) {
  const full = path.resolve(p);
  const home = os.homedir();
  const rel = path.relative(home, full);
  const insideHome = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!insideHome) throw new Error(`Refused: JARVIS only changes files inside your user folder (${home}), not ${full}.`);
  const top = rel.split(/[\\/]/)[0];
  if (/^(appdata|library)$/i.test(top) || top.startsWith('.') || /^ntuser/i.test(top)) {
    throw new Error(`Refused: ${full} holds app or system settings, which JARVIS never changes.`);
  }
}

// File types that change system settings or run scripts when opened: never opened.
const NEVER_OPEN = /\.(reg|msc|cpl|inf|bat|cmd|ps1|psm1|vbs|vbe|wsf|wsh|js|jse|scr|com|pif|hta|msi|msp|lnk|sys|dll|drv)$/i;

function categoryOf(file) {
  const ext = path.extname(file).toLowerCase();
  return Object.entries(CATEGORIES).find(([, exts]) => exts.includes(ext))?.[0] || 'Other';
}

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function search(root, matcher, { limit = 50, maxDepth = 6, signal } = {}) {
  const results = [];
  const queue = [{ dir: root, depth: 0 }];
  let scanned = 0;
  while (queue.length && results.length < limit && scanned < 60000) {
    if (signal?.aborted) throw new Error('Aborted');
    const { dir, depth } = queue.shift();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      scanned++;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.') && depth < maxDepth) queue.push({ dir: full, depth: depth + 1 });
        if (matcher(e.name, true)) results.push({ path: full, type: 'folder' });
      } else if (matcher(e.name, false)) {
        try {
          const st = await fsp.stat(full);
          results.push({ path: full, type: 'file', sizeKB: Math.round(st.size / 1024), modified: st.mtime.toISOString().slice(0, 16) });
        } catch { results.push({ path: full, type: 'file' }); }
      }
      if (results.length >= limit) break;
    }
  }
  return { results, scanned };
}

module.exports = [
  {
    name: 'find_files',
    description: 'Search for files or folders by name (case-insensitive substring or *wildcard*). Searches the home folder by default. Folder aliases like "Desktop", "Downloads", "Documents" work in paths.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name fragment or glob, e.g. "invoice" or "*.pdf"' },
        folder: { type: 'string', description: 'Where to search (default: home folder)' },
        extension: { type: 'string', description: 'Optional extension filter, e.g. ".pdf"' },
        limit: { type: 'integer' },
      },
      required: ['query'],
    },
    async run({ query, folder = 'home', extension, limit = 30 }, ctx) {
      const root = resolvePath(folder);
      const q = query.toLowerCase();
      const re = q.includes('*') ? new RegExp('^' + q.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$') : null;
      const ext = extension ? (extension.startsWith('.') ? extension : '.' + extension).toLowerCase() : null;
      const matcher = (name, isDir) => {
        const n = name.toLowerCase();
        if (ext && (isDir || !n.endsWith(ext))) return false;
        return re ? re.test(n) : n.includes(q);
      };
      const { results, scanned } = await search(root, matcher, { limit: Math.min(100, limit), signal: ctx.signal });
      return { root, scanned, count: results.length, results };
    },
  },
  {
    name: 'list_folder',
    description: 'List the contents of a folder.',
    parameters: { type: 'object', properties: { folder: { type: 'string' } }, required: ['folder'] },
    async run({ folder }) {
      const dir = resolvePath(folder);
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      return { folder: dir, count: entries.length, items: entries.slice(0, 200).map((e) => (e.isDirectory() ? e.name + '/' : e.name)) };
    },
  },
  {
    name: 'open_path',
    description: 'Open a file with its default app, or open a folder in the file manager.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run({ path: p }, ctx) {
      const full = resolvePath(p);
      if (!(await exists(full))) return { error: `Not found: ${full}` };
      if (NEVER_OPEN.test(full)) return { error: `Refused: JARVIS never opens ${path.extname(full)} files - they can run scripts or change system settings.` };
      const sysRoot = /^[a-z]:\\(windows|program files|program files \(x86\)|programdata)(\\|$)/i;
      if (sysRoot.test(full) && /\.exe$/i.test(full)) return { error: 'Refused: JARVIS does not run programs from system folders directly. Use open_app with the app name instead.' };
      if (/\.(exe|jar|sh|app|command)$/i.test(full)) {
        const ok = await ctx.confirm(`Run the program ${path.basename(full)}?`, full);
        if (!ok) return { cancelled: true, message: 'User did not confirm running it.' };
      }
      const err = await ctx.shell.openPath(full);
      return err ? { error: err } : { opened: full };
    },
  },
  {
    name: 'create_folder',
    description: 'Create a folder (and any missing parents).',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run({ path: p }) {
      const full = resolvePath(p);
      assertSafeLocation(full);
      await fsp.mkdir(full, { recursive: true });
      return { created: full };
    },
  },
  {
    name: 'move_file',
    description: 'Move a file or folder into another folder (or to a full new path). Never overwrites existing files.',
    parameters: {
      type: 'object',
      properties: { source: { type: 'string' }, destination: { type: 'string', description: 'Target folder or full path' } },
      required: ['source', 'destination'],
    },
    async run({ source, destination }) {
      const src = resolvePath(source);
      let dest = resolvePath(destination);
      assertSafeLocation(src); assertSafeLocation(dest);
      if (!(await exists(src))) return { error: `Source not found: ${src}` };
      if (fs.existsSync(dest) && fs.statSync(dest).isDirectory()) dest = path.join(dest, path.basename(src));
      if (await exists(dest)) return { error: `Destination already exists: ${dest}. Choose another name.` };
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      try { await fsp.rename(src, dest); } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await fsp.cp(src, dest, { recursive: true, errorOnExist: true });
        await fsp.rm(src, { recursive: true });
      }
      return { moved: src, to: dest };
    },
  },
  {
    name: 'rename_file',
    description: 'Rename a file or folder in place. Never overwrites existing files.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, new_name: { type: 'string', description: 'New name only, not a path' } },
      required: ['path', 'new_name'],
    },
    async run({ path: p, new_name }) {
      const src = resolvePath(p);
      assertSafeLocation(src);
      if (/[\\/]/.test(new_name)) return { error: 'new_name must not contain slashes; use move_file to move.' };
      const dest = path.join(path.dirname(src), new_name);
      if (!(await exists(src))) return { error: `Not found: ${src}` };
      if (await exists(dest)) return { error: `A file named ${new_name} already exists there.` };
      await fsp.rename(src, dest);
      return { renamed: src, to: dest };
    },
  },
  {
    name: 'organise_folder',
    description: 'Tidy a folder by moving its loose files into subfolders by type (Images, Documents, Videos...) or by month. Shows the user a preview and asks for confirmation before moving anything.',
    parameters: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'e.g. "Downloads" or "Desktop"' },
        mode: { type: 'string', enum: ['by_type', 'by_month'] },
      },
      required: ['folder'],
    },
    async run({ folder, mode = 'by_type' }, ctx) {
      const dir = resolvePath(folder);
      assertSafeLocation(dir);
      const entries = (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith('.') && e.name !== 'desktop.ini');
      if (!entries.length) return { message: 'No loose files to organise.' };
      const plan = [];
      for (const e of entries) {
        const src = path.join(dir, e.name);
        let sub;
        if (mode === 'by_month') {
          const st = await fsp.stat(src);
          sub = st.mtime.toISOString().slice(0, 7);
        } else sub = categoryOf(e.name);
        plan.push({ src, sub });
      }
      const summary = Object.entries(plan.reduce((acc, p) => ((acc[p.sub] = (acc[p.sub] || 0) + 1), acc), {}))
        .map(([k, v]) => `${k}: ${v}`).join(', ');
      const ok = await ctx.confirm(`Organise ${plan.length} files in ${path.basename(dir)}?`, `Into subfolders - ${summary}. Existing names are never overwritten.`);
      if (!ok) return { cancelled: true, message: 'User did not confirm. Nothing moved.' };
      let moved = 0; const skipped = [];
      for (const p of plan) {
        if (ctx.signal?.aborted) break;
        const destDir = path.join(dir, p.sub);
        await fsp.mkdir(destDir, { recursive: true });
        const dest = path.join(destDir, path.basename(p.src));
        if (await exists(dest)) { skipped.push(path.basename(p.src)); continue; }
        try { await fsp.rename(p.src, dest); moved++; } catch { skipped.push(path.basename(p.src)); }
      }
      return { moved, skipped: skipped.slice(0, 20), summary };
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file or folder by sending it to the Recycle Bin / Trash. Always requires user confirmation.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    confirm: async ({ path: p }) => {
      const full = resolvePath(p);
      let detail = full;
      try {
        const st = await fsp.stat(full);
        detail += st.isDirectory() ? ' (folder and everything in it)' : ` (${Math.round(st.size / 1024)} KB)`;
      } catch { detail += ' (not found)'; }
      return { title: `Delete ${path.basename(full)}?`, detail: `${detail}. It will go to the Recycle Bin.` };
    },
    async run({ path: p }, ctx) {
      const full = resolvePath(p);
      assertSafeLocation(full);
      if (!(await exists(full))) return { error: `Not found: ${full}` };
      await ctx.shell.trashItem(full);
      return { deleted: full, recoverable: true };
    },
  },
];
