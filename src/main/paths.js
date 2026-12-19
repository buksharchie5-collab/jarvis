'use strict';
// Central place for every filesystem location JARVIS uses, so dev and packaged
// builds resolve paths the same way.
const path = require('path');
const fs = require('fs');
const { app } = require('electron');

const ROOT = path.join(__dirname, '..', '..'); // project root in dev, app.asar in prod

function userData(...p) {
  return path.join(app.getPath('userData'), ...p);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const paths = {
  root: ROOT,
  renderer: (...p) => path.join(ROOT, 'src', 'renderer', ...p),
  defaultSettings: path.join(ROOT, 'config', 'default-settings.json'),
  builtinTools: path.join(ROOT, 'src', 'main', 'tools'),
  icon: () => {
    const candidates = [
      path.join(process.resourcesPath || '', 'icon.png'),
      path.join(ROOT, 'build', 'icon.png'),
    ];
    return candidates.find((c) => fs.existsSync(c)) || null;
  },
  settingsFile: () => userData('settings.json'),
  database: () => userData('jarvis.db'),
  userTools: () => ensureDir(userData('tools')),
  models: () => ensureDir(userData('models')),
  logs: () => ensureDir(userData('logs')),
  // Python sidecar: packaged exe in resources/sidecar, or the dev venv.
  sidecar: () => {
    const isWin = process.platform === 'win32';
    const packaged = path.join(process.resourcesPath || '', 'sidecar', isWin ? 'jarvis-sidecar.exe' : 'jarvis-sidecar');
    if (app.isPackaged && fs.existsSync(packaged)) {
      return { command: packaged, args: [], cwd: path.dirname(packaged) };
    }
    const pyDir = path.join(ROOT, 'python');
    // setup-venv.ps1 writes venv-path.txt when it puts the venv outside the
    // project (deep folders break Windows DLL loading).
    let venvDir = path.join(pyDir, '.venv');
    try {
      const recorded = fs.readFileSync(path.join(pyDir, 'venv-path.txt'), 'utf8').trim();
      if (recorded) venvDir = recorded;
    } catch { /* no override */ }
    if (process.env.JARVIS_VENV) venvDir = process.env.JARVIS_VENV;
    const venvPy = isWin
      ? path.join(venvDir, 'Scripts', 'python.exe')
      : path.join(venvDir, 'bin', 'python');
    const python = fs.existsSync(venvPy) ? venvPy : (isWin ? 'python' : 'python3');
    return { command: python, args: ['-u', path.join(pyDir, 'jarvis_sidecar.py')], cwd: pyDir };
  },
};

module.exports = { paths, ensureDir };
