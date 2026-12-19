'use strict';
// Launches the real app with throwaway user data, screenshots every window, then quits.
// Output: <os tmp>/jarvis-smoke/{hud,mini,onboarding,settings}.png + report.json
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

const electron = require('electron'); // path to the Electron binary when required from Node
const base = path.join(os.tmpdir(), 'jarvis-smoke');
const child = spawn(electron, [path.join(__dirname, '..')], {
  stdio: 'inherit',
  env: { ...process.env, JARVIS_USER_DATA: path.join(base, 'userdata'), JARVIS_SMOKE: base },
});
child.on('exit', (code) => {
  console.log(`\nScreenshots and report in ${base}`);
  process.exit(code || 0);
});
