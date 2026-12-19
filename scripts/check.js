'use strict';
// Offline self-test: syntax-checks every JS file, validates JSON configs, loads every
// tool module against a stubbed Electron and validates its shape, and unit-tests the
// safety guards. Run with: npm run check
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let failures = 0;
const ok = (m) => console.log(`  \u2713 ${m}`);
const bad = (m) => { failures++; console.log(`  \u2717 ${m}`); };

function walk(dir, ext, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.venv', 'dist', 'release', 'build', '.git'].includes(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, ext, out);
    else if (e.name.endsWith(ext)) out.push(full);
  }
  return out;
}

console.log('Syntax');
for (const f of walk(ROOT, '.js')) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); ok(path.relative(ROOT, f)); } catch (e) { bad(`${path.relative(ROOT, f)}\n${e.stderr}`); }
}

console.log('JSON');
for (const f of ['package.json', 'config/default-settings.json', 'backend/package.json']) {
  try { JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); ok(f); } catch (e) { bad(`${f}: ${e.message}`); }
}

// ---- stub electron so main-process modules can be required in plain Node ----
const electronStub = {
  app: { getPath: () => require('os').tmpdir(), isPackaged: false, getVersion: () => '0.0.0' },
  shell: { openExternal: async () => {}, openPath: async () => '', trashItem: async () => {} },
  clipboard: { readText: () => '', writeText: () => {} },
  safeStorage: { isEncryptionAvailable: () => false },
  Notification: class { show() {} },
};
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'electron') return electronStub;
  return origLoad.call(this, req, parent, isMain);
};

console.log('Tools');
const toolsDir = path.join(ROOT, 'src', 'main', 'tools');
const names = new Set();
for (const f of fs.readdirSync(toolsDir).filter((x) => x.endsWith('.js') && x !== 'index.js' && !x.startsWith('_'))) {
  try {
    const mod = require(path.join(toolsDir, f));
    const list = Array.isArray(mod) ? mod : [mod];
    for (const t of list) {
      if (!/^[a-z][a-z0-9_]+$/.test(t.name)) throw new Error(`bad name ${t.name}`);
      if (names.has(t.name)) throw new Error(`duplicate ${t.name}`);
      if (typeof t.run !== 'function' || !t.description) throw new Error(`${t.name} incomplete`);
      if (t.parameters && t.parameters.type !== 'object') throw new Error(`${t.name} parameters not object`);
      for (const r of t.parameters?.required || []) if (!t.parameters.properties?.[r]) throw new Error(`${t.name}: required "${r}" not in properties`);
      names.add(t.name);
    }
    ok(`${f}: ${list.map((t) => t.name).join(', ')}`);
  } catch (e) { bad(`${f}: ${e.message}`); }
}
console.log(`  ${names.size} tools total`);

console.log('Guarded tools (must require confirmation)');
const mustGuard = ['delete_file', 'force_quit_app', 'forget_fact', 'delete_note', 'delete_calendar_event', 'shutdown_pc'];
const all = fs.readdirSync(toolsDir).filter((x) => x.endsWith('.js') && x !== 'index.js' && !x.startsWith('_'))
  .flatMap((f) => { const m = require(path.join(toolsDir, f)); return Array.isArray(m) ? m : [m]; });
for (const n of mustGuard) {
  const t = all.find((x) => x.name === n);
  if (t && t.confirm) ok(n); else bad(`${n} has no confirm gate`);
}

console.log('Lockdown (hard limits, whatever the AI asks)');
{
  const lockdown = require(path.join(ROOT, 'src', 'main', 'lockdown.js'));
  for (const n of ['power_action', 'run_command', 'set_brightness', 'cancel_shutdown']) (!all.find((x) => x.name === n) ? ok : bad)(`no ${n} tool`);
  const fakeCtx = (app, title) => ({ py: async () => ({ app, title }) });
  const cases = [
    ['open_app', { name: 'Settings' }, null, true], ['open_app', { name: 'Control Panel' }, null, true],
    ['open_app', { name: 'Command Prompt' }, null, true], ['open_app', { name: 'PowerShell' }, null, true],
    ['open_app', { name: 'regedit' }, null, true], ['open_app', { name: 'Task Manager' }, null, true],
    ['open_app', { name: 'Spotify' }, null, false], ['open_app', { name: 'Notepad' }, null, false],
    ['open_url', { url: 'ms-settings:display' }, null, true], ['open_url', { url: 'https://youtube.com' }, null, false],
    ['press_keys', { keys: ['win', 'l'] }, fakeCtx('chrome.exe', 'x'), true], ['press_keys', { keys: ['win', 'r'] }, fakeCtx('chrome.exe', 'x'), true],
    ['press_keys', { keys: ['ctrl', 'alt', 'delete'] }, fakeCtx('chrome.exe', 'x'), true], ['press_keys', { keys: ['alt', 'f4'] }, fakeCtx('chrome.exe', 'x'), true],
    ['press_keys', { keys: ['ctrl', 't'] }, Object.assign(fakeCtx('chrome.exe', 'New Tab'), { controlTarget: { app: 'chrome.exe' } }), false],
    ['type_text', { text: 'hi' }, fakeCtx('SystemSettings.exe', 'Settings'), true],
    ['mouse_click', { x: 1, y: 1 }, fakeCtx('cmd.exe', 'Command Prompt'), true],
    ['type_text', { text: 'hi' }, Object.assign(fakeCtx('notepad.exe', 'Untitled - Notepad'), { controlTarget: { app: 'notepad.exe' } }), false],
    ['type_text', { text: 'hi' }, fakeCtx('notepad.exe', 'Untitled - Notepad'), true],
    ['type_text', { text: 'hi' }, Object.assign(fakeCtx('chrome.exe', 'API Keys - GroqCloud'), { controlTarget: { app: 'notepad.exe' } }), true],
    ['type_text', { text: 'hi' }, Object.assign(fakeCtx('chrome.exe', 'API Keys - GroqCloud'), { controlTarget: { app: 'chrome.exe' } }), true],
  ];
  globalThis.__pending = (async () => {
    for (const [tool, args, ctx, blocked] of cases) {
      const r = await lockdown.check(tool, args, ctx);
      ((!!r) === blocked ? ok : bad)(`${tool} ${JSON.stringify(args)}${ctx ? ' in ' + (await ctx.py()).app : ''} -> ${blocked ? 'blocked' : 'allowed'}`);
    }
  })().catch((e) => bad('lockdown test crashed: ' + e.message));
}

console.log('Safety guards');
const { isClearYes, containsCardNumber, looksLikeSecret } = require(path.join(ROOT, 'src', 'main', 'safety.js'));
const yes = ['yes', 'Yes.', 'yes please', 'go ahead', 'Do it', 'Jarvis, yes', 'yes sir'];
const no = ['no', 'yes no', 'not yet', "don't", 'maybe', 'yes but wait', '(no answer)', '(unclear answer)', 'what?', 'yes delete everything else too'];
for (const y of yes) (isClearYes(y) ? ok : bad)(`"${y}" -> yes`);
for (const n of no) (!isClearYes(n) ? ok : bad)(`"${n}" -> not yes`);
(containsCardNumber('4111 1111 1111 1111') ? ok : bad)('detects Visa test number');
(!containsCardNumber('call me on 07700 900123') ? ok : bad)('ignores phone number');
(looksLikeSecret('Hunter2!pass') ? ok : bad)('detects password-like string');
(!looksLikeSecret('hello world') ? ok : bad)('ignores normal text');
(!looksLikeSecret('https://example.com/Path1') ? ok : bad)('ignores URLs');

console.log('LLM prompted tool-call parsing');
const { parsePromptedToolCalls } = require(path.join(ROOT, 'src', 'main', 'llm', 'client.js'));
const p = parsePromptedToolCalls('Sure.\n<tool_call>{"name": "open_app", "arguments": {"name": "Spotify"}}</tool_call>');
(p.calls.length === 1 && p.calls[0].name === 'open_app' && p.calls[0].arguments.name === 'Spotify' ? ok : bad)('parses <tool_call> blocks');

Promise.resolve(globalThis.__pending).then(() => {
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
});
