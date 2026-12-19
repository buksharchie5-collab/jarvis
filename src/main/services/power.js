'use strict';
// The ONE power action JARVIS may take: shutting the PC down, on request, with a countdown.
// No restart, sleep, lock or sign-out - ever. Guards:
//  - The tool asks for a clear YES first and only runs when the user's words asked for it.
//  - Windows gets a 60-second countdown; STOP / Ctrl+Alt+J / "stop" cancels it (cancel()).
//  - At most one shutdown per 10 minutes, so a confused task can never loop it.
const { execFile } = require('child_process');

const DELAY_SEC = 60;
const COOLDOWN_MS = 10 * 60 * 1000;

let pendingUntil = 0;
let lastRequestAt = 0;
let runner = execFile; // swapped out in tests so nothing really shuts down

function cmd(kind) {
  if (process.platform === 'win32') {
    return kind === 'start'
      ? ['shutdown', ['/s', '/t', String(DELAY_SEC), '/c', `JARVIS: shutting down in ${DELAY_SEC} seconds. Press STOP in JARVIS (or Ctrl+Alt+J) to cancel.`]]
      : ['shutdown', ['/a']];
  }
  // macOS / Linux: shutdown takes minutes; +1 = one minute.
  return kind === 'start' ? ['shutdown', ['-h', '+1']] : ['shutdown', ['-c']];
}

function run(kind) {
  const [file, args] = cmd(kind);
  return new Promise((resolve) => runner(file, args, { windowsHide: true }, (err) => resolve(err)));
}

async function scheduleShutdown() {
  const now = Date.now();
  if (now < pendingUntil) return { error: 'A shutdown is already counting down.' };
  if (now - lastRequestAt < COOLDOWN_MS) return { error: 'I shut down only once per 10 minutes. Please do it yourself if it is still needed.' };
  lastRequestAt = now;
  const err = await run('start');
  if (err) return { error: `Windows refused the shutdown: ${err.message}` };
  pendingUntil = now + DELAY_SEC * 1000;
  return { ok: true, shuttingDownInSeconds: DELAY_SEC, cancel: 'Press STOP or say "stop" to cancel.' };
}

/** Called by the kill switch: aborts a countdown if one is running. */
async function cancel() {
  if (Date.now() >= pendingUntil) return false;
  pendingUntil = 0;
  await run('abort');
  return true;
}

const pending = () => Date.now() < pendingUntil;

module.exports = { scheduleShutdown, cancel, pending, DELAY_SEC, _setRunner: (r) => { runner = r; }, _reset: () => { pendingUntil = 0; lastRequestAt = 0; } };
