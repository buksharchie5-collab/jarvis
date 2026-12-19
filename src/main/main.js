'use strict';
// JARVIS - main process entry. Wires every module together.
//
//   Renderer (HUD) <--IPC/preload--> Main process <--stdio JSON-RPC--> Python sidecar
//                                        |                               (voice, input, screen, UIA)
//                                        +--> LLM provider (Ollama / Groq / Gemini / OpenRouter / hosted)
//                                        +--> SQLite (memory, activity, notes, reminders)
const { app, globalShortcut, session, shell } = require('electron');

const { Settings } = require('./settings');
const { Store } = require('./db');
const { Activity } = require('./activity');
const { Safety } = require('./safety');
const { Sidecar } = require('./sidecar');
const { Providers } = require('./llm/providers');
const { ToolRegistry } = require('./tools');
const { Agent } = require('./agent/agent');
const { Assistant } = require('./assistant');
const { WindowManager } = require('./windows');
const { AppIndex } = require('./services/appIndex');
const { Stats } = require('./services/stats');
const { Scheduler } = require('./services/scheduler');
const { Phone } = require('./services/phone');
const { Telegram } = require('./services/telegram');
const { PhoneReminders } = require('./services/phoneReminders');
const { CloudLink } = require('./services/cloudLink');
const { ClipboardWatcher } = require('./services/clipboard');
const { registerIpc } = require('./ipc');
const { initUpdater } = require('./updater');

const KILL_HOTKEY = 'Control+Alt+J'; // fixed, cannot be changed or disabled

// Dev/testing: isolate all data (settings, memory DB, models) in another folder.
if (process.env.JARVIS_USER_DATA) app.setPath('userData', process.env.JARVIS_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.jarvis.assistant');
  app.on('second-instance', () => core.windows?.showMain());
  app.whenReady().then(boot).catch((err) => {
    console.error('Fatal boot error', err);
    const { dialog } = require('electron');
    dialog.showErrorBox('JARVIS failed to start', `${err.stack || err.message}\n\nSee README > Troubleshooting.`);
    app.exit(1);
  });
}

const core = {};

function boot() {
  // Renderer never needs camera/mic/geolocation etc. - the Python sidecar owns the mic.
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  const settings = (core.settings = new Settings());
  const store = (core.store = new Store());
  const activity = (core.activity = new Activity(store));
  const safety = (core.safety = new Safety({ settings, activity }));
  const sidecar = (core.sidecar = new Sidecar());
  const providers = (core.providers = new Providers(settings));
  providers.onNotice = (text) => { core.activity?.log('ai', text, 'info'); core.windows?.broadcast('toast', { level: 'info', text }); };
  const tools = (core.tools = new ToolRegistry({ activity }).load());
  const appIndex = (core.appIndex = new AppIndex());
  const stats = (core.stats = new Stats());
  const scheduler = (core.scheduler = new Scheduler(store));
  const clip = (core.clipboard = new ClipboardWatcher(store, settings));

  const windows = (core.windows = new WindowManager({
    onStop: () => safety.killAll('Tray STOP'),
    onPushToTalk: () => core.assistant.pushToTalk(),
    onQuit: () => { windows.quitting = true; app.quit(); },
  }));
  const phone = (core.phone = new Phone({ settings, activity }));
  const telegram = (core.telegram = new Telegram({
    settings, activity,
    renderVoice: (text) => sidecar.request('tts.render', { text }, { timeout: 90000 }).then((r) => r.path),
  }));
  // Replies to commands that came from your phone go back to your phone as well.
  const relayToPhone = (channel, data) => {
    const src = core.assistant?.lastSource;
    if ((src !== 'phone' && src !== 'telegram') || !data) return;
    const link = src === 'telegram' ? telegram : phone;
    let text = null;
    if (channel === 'transcript' && !data.partial && (data.role === 'assistant' || (data.role === 'system' && /stopped/i.test(data.text)))) text = data.text;
    if (channel === 'confirm') text = `Confirm: ${data.title}${data.detail ? ' - ' + data.detail : ''}\nReply YES to allow it or NO to cancel.`;
    if (text) link.message(text).catch((err) => activity.log('phone', err.message, 'error'));
  };
  const broadcast = (channel, data) => { windows.broadcast(channel, data); relayToPhone(channel, data); };

  const makeContext = (signal, agentRef) => ({
    py: (method, params, opts = {}) => sidecar.request(method, params, { signal, ...opts }),
    llm: () => providers.client(),
    confirm: (title, detail) => safety.confirm({ title, detail }, signal),
    speak: (text) => core.assistant.speak(text),
    notifyMemoryChanged: () => broadcast('memory-changed'),
    calendarChanged: () => broadcast('calendar'),
    phone,
    telegram,
    safety, store, settings, appIndex, stats, scheduler, shell, tools, signal,
    agent: agentRef,
  });

  const agent = (core.agent = new Agent({ settings, store, providers, tools, makeContext }));
  const assistant = (core.assistant = new Assistant({ settings, store, activity, safety, sidecar, agent, broadcast }));
  assistant.init();

  activity.on('entry', (e) => broadcast('activity', e));

  // WhatsApp commands from your own number run exactly like spoken ones (same confirmations,
  // "stop" halts everything); the reply goes back to WhatsApp via relayToPhone.
  phone.on('command', (text) => assistant.handleUtterance(text, 'phone'));
  phone.start();
  telegram.on('command', (text) => assistant.handleUtterance(text, 'telegram'));
  telegram.on('paired', () => broadcast('telegram-paired'));
  telegram.start();
  const phoneAlert = (text) => {
    const tg = settings.get('telegram') || {};
    if (tg.enabled && tg.remindersToTelegram !== false && telegram.ready()) {
      (tg.voiceNotes !== false ? telegram.voiceNote(text) : telegram.message(text))
        .catch(() => telegram.message(text)).catch((err) => activity.log('phone', err.message, 'error'));
    }
    const p = settings.get('phone') || {};
    if (!p.enabled) return;
    if (p.remindersToWhatsApp !== false) phone.message(text).catch((err) => activity.log('phone', err.message, 'error'));
    if (p.callForReminders) phone.call(text).catch((err) => activity.log('phone', err.message, 'error'));
  };

  // Blue ring around the screen whenever JARVIS takes control of mouse/keyboard/apps;
  // gone the moment the task ends or STOP is pressed.
  // Only real mouse/keyboard control gets the ring; opening apps, switching windows/tabs don't.
  const CONTROL_TOOLS = /^(mouse_click|mouse_move|scroll|type_text|press_keys|click_element)$/;
  agent.on('tool', (t) => { if (t.phase === 'start' && CONTROL_TOOLS.test(t.name) && settings.get('safety.controlOverlay') !== false) windows.showOverlay(); });
  assistant.on('state', (s) => { if (s === 'idle' || s === 'listening' || s === 'speaking') windows.hideOverlay(); });
  safety.on('kill', () => windows.hideOverlay());
  // STOP / Ctrl+Alt+J / "stop" also cancels a shutdown countdown.
  safety.on('kill', () => { require('./services/power').cancel().then((was) => { if (was) { activity.log('safety', 'Shutdown cancelled', 'ok'); broadcast('toast', { level: 'info', text: 'Shutdown cancelled.' }); } }); });
  scheduler.on('fire', (r) => {
    const addr = settings.get('user.address') || 'sir';
    broadcast('toast', { level: 'info', text: `${r.kind === 'timer' ? 'Timer' : 'Reminder'}: ${r.text}` });
    activity.log('reminder', r.text, 'ok');
    assistant.speak(r.kind === 'timer' ? `${addr}, ${r.text}.` : `A reminder, ${addr}: ${r.text}.`);
    phoneAlert(r.kind === 'timer' ? `Timer: ${r.text}` : `Reminder: ${r.text}`);
  });

  // Phone heads-ups: 1 hour and 30 minutes before each calendar event, plus a morning summary.
  core.phoneReminders = new PhoneReminders({ store, settings, send: phoneAlert });
  core.phoneReminders.start();

  // Cloud JARVIS (JARVIS Lite): answers Telegram while this PC is off.
  core.cloudLink = new CloudLink({ settings, store, activity, telegram, phoneReminders: core.phoneReminders });
  core.cloudLink.start();

  // Calendar: at the event time, say it and/or carry out its command.
  scheduler.on('calendar-changed', () => broadcast('calendar'));
  scheduler.on('calendar-event', async (ev) => {
    const addr = settings.get('user.address') || 'sir';
    activity.log('calendar', `${ev.title}${ev.late ? ' (missed)' : ''}`, 'ok');
    broadcast('toast', { level: 'info', text: `Calendar: ${ev.title}` });
    if (ev.late) { assistant.speak(`You missed a calendar event while I was closed, ${addr}: ${ev.title}.`); return; }
    const say = ev.say || (ev.action ? '' : `${addr}, it's time for ${ev.title}.`);
    if (say) { broadcast('transcript', { role: 'assistant', text: say }); assistant.speak(say); }
    phoneAlert(say || `Calendar: ${ev.title}`);
    if (!ev.action) return;
    // Let the announcement finish and any task you're running end first (up to 5 minutes).
    await new Promise((r) => setTimeout(r, say ? Math.min(8000, 1200 + say.length * 65) : 0));
    for (let i = 0; i < 300 && assistant.busy; i++) await new Promise((r) => setTimeout(r, 1000));
    assistant.handleUtterance(ev.action, 'calendar');
  });

  // ---------- hotkeys ----------
  const registerHotkeys = () => {
    globalShortcut.unregisterAll();
    const ok = globalShortcut.register(KILL_HOTKEY, () => safety.killAll('Kill switch (Ctrl+Alt+J)'));
    if (!ok) activity.log('safety', `Could not register kill switch ${KILL_HOTKEY} - another app owns it. Use the STOP button or tray.`, 'error');
    const hk = settings.get('hotkeys') || {};
    if (hk.pushToTalk && !globalShortcut.register(hk.pushToTalk, () => assistant.pushToTalk())) {
      activity.log('hotkey', `Push-to-talk hotkey ${hk.pushToTalk} is in use by another app`, 'error');
    }
    if (hk.toggleHud && !globalShortcut.register(hk.toggleHud, () => windows.toggleMain())) {
      activity.log('hotkey', `HUD hotkey ${hk.toggleHud} is in use by another app`, 'error');
    }
  };

  const applySystemSettings = (patch = {}) => {
    if (patch.system && 'launchOnStartup' in patch.system || patch.onboarded) {
      app.setLoginItemSettings({ openAtLogin: Boolean(settings.get('system.launchOnStartup')), args: ['--hidden'] });
    }
    if (patch.hotkeys) registerHotkeys();
  };

  const updater = (core.updater = initUpdater({ settings, broadcast, activity, isBusy: () => Boolean(core.assistant && core.assistant.busy) }));

  registerIpc({ settings, store, activity, safety, sidecar, providers, tools, windows, assistant, stats, broadcast, applySystemSettings, updater, phone: core.phone, telegram: core.telegram, cloudLink: core.cloudLink });
  registerHotkeys();

  sidecar.start();
  // Stats are read on demand only (system_stats); no background polling.
  scheduler.start();
  clip.start();
  appIndex.build().then((apps) => {
    const names = [...new Set(apps.map((x) => x.name).filter((n) => n.length <= 24 && /^[A-Za-z0-9 .'+-]+$/.test(n)))];
    const prefer = names.filter((n) => apps.some((x) => x.name === n && x.kind === 'steam')).concat(names);
    assistant.vocab = [...new Set(prefer)].slice(0, 60);
    assistant.configureSidecar();
  }).catch((err) => console.error('[appIndex]', err.message));
  windows.createTray();

  const hidden = process.argv.includes('--hidden') || settings.get('system.startMinimized');
  if (!settings.get('onboarded')) {
    windows.createOnboarding();
    windows.createMain({ show: false });
  } else if (settings.get('system.startInMini')) {
    windows.createMain({ show: false });
    windows.showMini();
  } else {
    windows.createMain({ show: !hidden });
  }
  activity.log('system', `JARVIS ${app.getVersion()} started`, 'ok');
  setupDailyGreeting();
  keepModelWarm();

  // Smoke test: JARVIS_SMOKE=<folder> screenshots every window after startup, then quits.
  if (process.env.JARVIS_SMOKE) runSmoke(process.env.JARVIS_SMOKE);
  // End-to-end test: JARVIS_E2E=<tasks.json> runs each task through the real agent
  // (real LLM, real tools), declines every confirmation, and writes a report.
  if (process.env.JARVIS_E2E) runE2E(process.env.JARVIS_E2E, process.env.JARVIS_E2E_OUT || app.getPath('temp'));
}

/**
 * GPU memory manners for local Ollama (an 8 GB card can't hold the chat and vision
 * models at once): preload the chat model at startup for a fast first reply, let it
 * unload after 10 idle minutes, and unload the vision model straight after each use.
 */
function keepModelWarm() {
  const { settings, agent } = core;
  const base = () => (settings.get('ai.local.baseUrl') || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const ollama = (model, keep_alive) => {
    if (settings.get('ai.mode') !== 'local' || !model) return;
    fetch(`${base()}/api/generate`, { method: 'POST', body: JSON.stringify({ model, prompt: '', keep_alive }) }).catch(() => {});
  };
  const unloadLocal = () => {
    for (const model of [settings.get('ai.local.model'), settings.get('ai.local.visionModel')]) {
      if (model) fetch(`${base()}/api/generate`, { method: 'POST', body: JSON.stringify({ model, prompt: '', keep_alive: 0 }) }).catch(() => {});
    }
  };
  // Local AI: keep the model ready. Cloud AI: free the GPU memory straight away.
  setTimeout(() => (settings.get('ai.mode') === 'local' ? ollama(settings.get('ai.local.model'), '10m') : unloadLocal()), 3000);
  core.settings.on('change', (_d, patch) => {
    if (!(patch && patch.ai)) return;
    if (settings.get('ai.mode') === 'local') ollama(settings.get('ai.local.model'), '10m');
    else unloadLocal(); // switched to a cloud AI
  });
  agent.on('tool', (t) => {
    if (t.phase === 'end' && /^(look_at_screen|click_element|spotify_play)$/.test(t.name)) {
      const vision = settings.get('ai.local.visionModel');
      if (vision && vision !== settings.get('ai.local.model')) ollama(vision, 0);
    }
  });
}

/**
 * First time JARVIS is used each day it says hello. Checked at startup, when
 * onboarding finishes, and whenever the main window is focused (so a JARVIS
 * left running overnight still greets you in the morning).
 */
function setupDailyGreeting() {
  const { settings, sidecar, windows, assistant } = core;
  const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
  let pending = false;

  const greet = () => {
    if (pending || process.env.JARVIS_SMOKE) return;
    if (!settings.get('onboarded') || settings.get('user.lastGreeted') === today()) return;
    pending = true;
    const name = (settings.get('user.name') || '').trim();
    const who = name || settings.get('user.address') || 'sir';
    const hour = new Date().getHours();
    const part = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    const text = `${part}, ${who}. What are we going to be doing today?`;
    const say = () => {
      settings.update({ user: { lastGreeted: today() } });
      windows.broadcast('transcript', { role: 'assistant', text });
      if (settings.get('voice.enabled') !== false) assistant.speak(text, { listenAfter: true });
      pending = false;
    };
    // Give the voice engine a moment to load its models before speaking.
    if (sidecar.ready) setTimeout(say, 2500);
    else {
      let done = false;
      const go = () => { if (!done) { done = true; setTimeout(say, 3000); } };
      sidecar.once('event:ready', go);
      setTimeout(go, 20000); // no voice engine: still show the greeting on screen
    }
  };

  greet();
  app.on('browser-window-focus', greet);
  settings.on?.('change', greet);
}

async function runE2E(tasksFile, outDir) {
  const fs = require('fs');
  const path = require('path');
  const { assistant, activity, safety, sidecar, windows } = core;
  fs.mkdirSync(outDir, { recursive: true });
  const tasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8').replace(/^\uFEFF/, ''));
  const log = (...a) => console.log('[e2e]', ...a);
  const entries = [];
  activity.on('entry', (e) => entries.push({ t: Date.now(), kind: e.kind, tool: e.tool, args: e.args, status: e.status, detail: String(e.detail || '').slice(0, 300) }));
  const confirms = [];
  safety.on('confirm-request', (req) => { confirms.push(req.title || req.reason || req); setTimeout(() => safety.resolveConfirm(req.id, false, 'e2e'), 300); });
  const until = (fn, ms) => new Promise((res) => { const s = Date.now(); const iv = setInterval(() => { if (fn() || Date.now() - s > ms) { clearInterval(iv); res(fn()); } }, 250); });
  await until(() => sidecar.ready, 60000);
  log('sidecar ready:', sidecar.ready);
  const results = [];
  for (const task of tasks) {
    const text = typeof task === 'string' ? task : task.text;
    const start = Date.now();
    const before = entries.length;
    confirms.length = 0;
    let reply = null;
    const onT = (ch, d) => { if (ch === 'transcript' && d.role === 'assistant') reply = d.text; };
    const origBroadcast = assistant.broadcast;
    assistant.broadcast = (ch, d) => { onT(ch, d); return origBroadcast(ch, d); };
    log('>>', text);
    try {
      await Promise.race([assistant.runTask(text, 'text'), new Promise((r) => setTimeout(r, 180000))]);
    } catch (err) { reply = 'THREW: ' + err.message; }
    assistant.broadcast = origBroadcast;
    const ms = Date.now() - start;
    const steps = entries.slice(before).filter((e) => e.kind === 'tool').map((e) => `${e.tool}:${e.status}`);
    log('<<', ms + 'ms', reply, steps.join(' '));
    results.push({ text, ms, reply, steps, confirms: [...confirms], activity: entries.slice(before) });
    await new Promise((r) => setTimeout(r, (task.pauseAfter || 2) * 1000));
  }
  fs.writeFileSync(path.join(outDir, 'e2e.json'), JSON.stringify(results, null, 2));
  log('done');
  app.exit(0);
}

function runSmoke(outDir) {
  const fs = require('fs');
  const path = require('path');
  fs.mkdirSync(outDir, { recursive: true });
  const { windows, assistant } = core;
  windows.showMain();
  windows.createMini().showInactive();
  for (const w of windows.all()) {
    w.webContents.on('console-message', (e) => {
      const { level, message, lineNumber, sourceId } = e.message !== undefined ? e : { level: arguments[1], message: arguments[2] };
      console.log(`[renderer:${level}] ${message} (${String(sourceId || '').split('/').pop()}:${lineNumber || ''})`);
    });
  }
  core.safety.on('kill', (reason) => console.log('SMOKE kill:', reason));
  setTimeout(() => {
    // Exercise the UI pipeline without an LLM: a transcript, a plan and a tool step.
    windows.broadcast('transcript', { role: 'user', text: 'Open Spotify and play my liked songs' });
    windows.broadcast('plan', [
      { index: 0, text: 'Open Spotify', status: 'done' },
      { index: 1, text: 'Open Liked Songs', status: 'active' },
      { index: 2, text: 'Press play', status: 'pending' },
    ]);
    windows.broadcast('step', { phase: 'start', name: 'open_app', args: { name: 'Spotify' }, step: 1 });
    windows.broadcast('step', { phase: 'end', name: 'open_app', result: { launched: 'Spotify', via: 'shortcut' }, step: 1 });
    windows.broadcast('transcript', { role: 'assistant', text: 'Liked Songs are playing, sir.' });
    assistant.setState('speaking');
  }, 2500);
  setTimeout(async () => {
    const shots = { hud: windows.main, mini: windows.mini, onboarding: windows.onboarding };
    for (const [name, w] of Object.entries(shots)) {
      if (!w || w.isDestroyed()) continue;
      try {
        const img = await w.webContents.capturePage();
        fs.writeFileSync(path.join(outDir, `${name}.png`), img.toPNG());
      } catch (err) { console.error('smoke capture failed', name, err.message); }
    }
    // Settings tab (also exercises Ollama detection + GPU-based recommendations).
    try {
      await windows.main.webContents.executeJavaScript("document.querySelector('[data-view=settings]').click()");
      await new Promise((r) => setTimeout(r, 2500));
      fs.writeFileSync(path.join(outDir, 'settings.png'), (await windows.main.webContents.capturePage()).toPNG());
    } catch (err) { console.error('smoke settings capture failed', err.message); }
    const report = {
      tools: core.tools.list().length,
      toolErrors: core.tools.errors,
      sidecar: core.sidecar.status,
      facts: core.store.listFacts().length,
    };
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    console.log('SMOKE', JSON.stringify(report));
    windows.quitting = true;
    app.quit();
  }, 6000);
}

app.on('window-all-closed', (e) => {
  // Stay alive in the tray.
  e.preventDefault?.();
});

let handedOver = false;
app.on('before-quit', (e) => {
  // Tell Cloud JARVIS to take over Telegram straight away (waits at most 3 seconds).
  if (!handedOver && core.cloudLink?.active()) {
    handedOver = true;
    e.preventDefault();
    core.telegram?.stop();
    core.cloudLink.beat({ offline: true }).catch(() => {}).finally(() => app.quit());
    return;
  }
  if (core.windows) core.windows.quitting = true;
  try { core.safety?.killAll('Application quitting'); } catch { /* ignore */ }
  core.sidecar?.stop();
  core.stats?.stop();
  core.scheduler?.stop();
  core.clipboard?.stop();
});

// Windows is shutting down or signing out: hand Telegram to Cloud JARVIS.
app.on('session-end', () => { if (core.cloudLink?.active()) { core.telegram?.stop(); core.cloudLink.beat({ offline: true }).catch(() => {}); } });

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  core.store?.close();
});
