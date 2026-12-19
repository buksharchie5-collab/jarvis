'use strict';
// Finds installed Steam games by reading Steam's own library files, so games can be
// launched directly with steam://rungameid/<id> - no clicking through the Steam UI.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function regQuery(key, value) {
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', value], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const m = stdout.match(new RegExp(`${value}\\s+REG_\\w+\\s+(.+)`));
      resolve(m ? m[1].trim() : null);
    });
  });
}

async function findSteamRoot() {
  if (process.platform === 'win32') {
    const fromReg = (await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath'))
      || (await regQuery('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'));
    const candidates = [fromReg, 'C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'].filter(Boolean);
    return candidates.map((p) => p.replace(/\//g, '\\')).find((p) => fs.existsSync(p)) || null;
  }
  if (process.platform === 'darwin') {
    const p = path.join(os.homedir(), 'Library', 'Application Support', 'Steam');
    return fs.existsSync(p) ? p : null;
  }
  const p = path.join(os.homedir(), '.steam', 'steam');
  return fs.existsSync(p) ? p : null;
}

function libraryFolders(root) {
  const libs = new Set([path.join(root, 'steamapps')]);
  const vdf = path.join(root, 'steamapps', 'libraryfolders.vdf');
  try {
    const text = fs.readFileSync(vdf, 'utf8');
    for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) {
      libs.add(path.join(m[1].replace(/\\\\/g, '\\'), 'steamapps'));
    }
  } catch { /* no extra libraries */ }
  return [...libs].filter((p) => fs.existsSync(p));
}

let cache = { at: 0, games: [] };

async function listSteamGames(force = false) {
  if (!force && Date.now() - cache.at < 5 * 60 * 1000) return cache.games;
  const root = await findSteamRoot();
  if (!root) return (cache = { at: Date.now(), games: [] }).games;
  const games = [];
  for (const lib of libraryFolders(root)) {
    let files = [];
    try { files = fs.readdirSync(lib).filter((f) => /^appmanifest_\d+\.acf$/.test(f)); } catch { continue; }
    for (const f of files) {
      try {
        const text = fs.readFileSync(path.join(lib, f), 'utf8');
        const appid = text.match(/"appid"\s+"(\d+)"/)?.[1];
        const name = text.match(/"name"\s+"([^"]+)"/)?.[1];
        // Skip runtimes/redistributables that are not games.
        if (appid && name && !/steamworks common|redistributable|proton|steam linux runtime/i.test(name)) {
          games.push({ appid, name, library: lib });
        }
      } catch { /* unreadable manifest */ }
    }
  }
  games.sort((a, b) => a.name.localeCompare(b.name));
  cache = { at: Date.now(), games };
  return games;
}

module.exports = { listSteamGames, findSteamRoot };
