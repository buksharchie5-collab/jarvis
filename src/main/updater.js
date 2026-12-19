'use strict';
// Auto-update from GitHub Releases (configured under "publish" in electron-builder.yml).
const { app } = require('electron');

function initUpdater({ settings, broadcast, activity, isBusy = () => false }) {
  if (!app.isPackaged) {
    return { check: async () => ({ ok: false, message: 'Updates are only checked in installed builds.' }) };
  }

  // Builds made without a real GitHub repo (owner still the placeholder, or
  // publishing switched off) have nothing to check, so stay quiet.
  const path = require('path');
  const fs = require('fs');
  let feed = '';
  try { feed = fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8'); } catch { /* none */ }
  if (!feed || feed.includes('YOUR_GITHUB_USER')) {
    return initLocalUpdater({ settings, broadcast, activity, isBusy })
      || { check: async () => ({ ok: false, message: 'Auto-update is not set up for this build.' }) };
  }
  // Lazy require so dev runs never touch the updater.
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  let readyVersion = null; let manual = false;

  autoUpdater.on('checking-for-update', () => broadcast('update', { status: 'checking' }));
  autoUpdater.on('update-available', (i) => { broadcast('update', { status: 'available', version: i.version }); activity.log('update', `Update ${i.version} available`); });
  autoUpdater.on('update-not-available', () => { broadcast('update', { status: 'latest', manual, version: app.getVersion() }); manual = false; });
  autoUpdater.on('download-progress', (p) => broadcast('update', { status: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => {
    readyVersion = i.version;
    activity.log('update', `JARVIS ${i.version} downloaded`);
    // The HUD shows "Updating to the newest version..." with Update now / Later.
    broadcast('update', { status: 'ready', version: i.version, auto: settings.get('system.autoInstallUpdates') !== false });
  });
  autoUpdater.on('error', (err) => broadcast('update', { status: 'error', message: err.message }));

  const check = async () => {
    manual = true;
    if (readyVersion) { broadcast('update', { status: 'ready', version: readyVersion, auto: false }); return { ok: true, version: readyVersion }; }
    try {
      const r = await autoUpdater.checkForUpdates();
      return { ok: true, version: r?.updateInfo?.version };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  };

  if (settings.get('system.autoUpdate') !== false) {
    setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 15000);
    setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 60 * 60 * 1000);
  }
  const install = async () => {
    if (!readyVersion) return { ok: false, message: 'No update downloaded yet.' };
    for (let i = 0; i < 120 && isBusy(); i++) await new Promise((r) => setTimeout(r, 1000)); // let a running task finish
    app.isQuittingForUpdate = true;
    setImmediate(() => autoUpdater.quitAndInstall(true, true)); // silent install, then reopen
    return { ok: true };
  };
  return { check, install };
}

// ---------------------------------------------------------------- local updates
// Builds made on this PC (npm run release:local) record the folder their installers
// go to. JARVIS watches that folder and installs a newer version by itself when idle.
function newer(a, b) {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
}

function initLocalUpdater({ settings, broadcast, activity, isBusy }) {
  const path = require('path');
  const fs = require('fs');
  const { spawn } = require('child_process');
  let folder = '';
  try { folder = JSON.parse(fs.readFileSync(path.join(process.resourcesPath, 'local-update.json'), 'utf8')).folder; } catch { return null; }
  if (!folder) return null;
  let installing = false;

  const find = () => {
    let best = null;
    for (const f of fs.readdirSync(folder)) {
      const m = /^JARVIS-Setup-(\d+\.\d+\.\d+)\.exe$/.exec(f);
      if (m && newer(m[1], best ? best.version : app.getVersion())) best = { version: m[1], file: path.join(folder, f) };
    }
    return best;
  };

  const triedFile = path.join(app.getPath('userData'), 'update-attempt.json');
  const tried = () => { try { return JSON.parse(fs.readFileSync(triedFile, 'utf8')); } catch { return {}; } };
  const install = (u) => {
    if (installing) return;
    const t = tried();
    if ((t[u.version] || 0) >= 2) { activity.log('update', `Installing JARVIS ${u.version} failed twice - not retrying`, 'error'); return; }
    t[u.version] = (t[u.version] || 0) + 1;
    try { fs.writeFileSync(triedFile, JSON.stringify(t)); } catch { /* ignore */ }
    installing = true;
    activity.log('update', `Installing JARVIS ${u.version} from ${folder}`);
    broadcast('toast', { level: 'info', text: `Updating JARVIS to ${u.version} - back in a few seconds.` });
    const exe = process.execPath;
    // A helper waits for JARVIS to close, installs silently, then starts the new version.
    const q = (s) => `'${s.replace(/'/g, "''")}'`;
    const ps = [
      `Wait-Process -Id ${process.pid} -Timeout 20 -ErrorAction SilentlyContinue`,
      // Close any JARVIS process still holding files (helpers that outlive the main one).
      `Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${q(exe)} } | Stop-Process -Force -ErrorAction SilentlyContinue`,
      'Stop-Process -Name jarvis-sidecar -Force -ErrorAction SilentlyContinue',
      'Start-Sleep -Seconds 2',
      `Start-Process -Wait -FilePath ${q(u.file)} -ArgumentList '/S'`,
      `Start-Process -FilePath ${q(exe)}`,
    ].join('; ');
    spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => { app.isQuittingForUpdate = true; app.quit(); }, 1500);
  };

  const check = async ({ manual = false } = {}) => {
    try {
      const u = find();
      if (!u) { broadcast('update', { status: 'latest' }); return { ok: true, version: app.getVersion(), latest: true }; }
      broadcast('update', { status: 'ready', version: u.version });
      if (manual || !isBusy()) install(u);
      else if (!u.logged) { activity.log('update', `JARVIS ${u.version} is ready - installing once the current task finishes`); }
      return { ok: true, version: u.version };
    } catch (err) {
      return { ok: false, message: `Update folder not readable: ${err.message}` };
    }
  };

  if (settings.get('system.autoUpdate') !== false) {
    setTimeout(() => check(), 20000);
    setInterval(() => check(), 2 * 60 * 1000);
  }
  return { check: () => check({ manual: true }), install: () => check({ manual: true }) };
}

module.exports = { initUpdater };
