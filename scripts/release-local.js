'use strict';
// Builds a new JARVIS version for this PC: bumps the patch version, records the
// release folder (the installed app watches it and updates itself), builds the installer.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const root = path.join(__dirname, '..');
const pkgFile = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
const v = pkg.version.split('.').map(Number); v[2] += 1;
pkg.version = v.join('.');
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
const release = path.join(root, 'release');
fs.writeFileSync(path.join(root, 'build', 'local-update.json'), JSON.stringify({ folder: release }));
execSync('npx electron-builder --win --publish never', { cwd: root, stdio: 'inherit' });
// Keep only the newest two installers.
const setups = fs.readdirSync(release).filter((f) => /^JARVIS-Setup-.*\.exe$/.test(f))
  .sort((a, b) => fs.statSync(path.join(release, b)).mtimeMs - fs.statSync(path.join(release, a)).mtimeMs);
for (const f of setups.slice(2)) fs.rmSync(path.join(release, f), { force: true });
console.log('Built JARVIS ' + pkg.version);
