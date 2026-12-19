'use strict';
// All renderer -> main IPC handlers. Secrets never leave the main process.
const { ipcMain, shell, dialog, app, BrowserWindow } = require('electron');
const fs = require('fs');
const ollama = require('./llm/ollama');
const { paths } = require('./paths');

function registerIpc(c) {
  const { settings, store, activity, safety, sidecar, providers, tools, windows, assistant, stats, broadcast, applySystemSettings, updater, phone, telegram, cloudLink } = c;
  const handle = (ch, fn) => ipcMain.handle(ch, async (e, ...args) => {
    try { return await fn(e, ...args); } catch (err) { return { error: err.message }; }
  });

  // ---------- conversation ----------
  handle('chat:send', (_e, text) => {
    const t = String(text || '').trim();
    if (t) assistant.handleUtterance(t, 'text');
    return { ok: true };
  });
  handle('agent:stop', (e) => {
    const url = e.sender.getURL();
    const where = /mini\.html/.test(url) ? 'mini mode' : /overlay\.html/.test(url) ? 'screen overlay' : 'HUD';
    safety.killAll(`STOP button (${where})`);
    return { ok: true };
  });
  handle('overlay:interactive', (e, on) => { windows.setOverlayInteractive(e.sender, on); return { ok: true }; });
  handle('voice:ptt', () => { assistant.pushToTalk(); return { ok: true }; });
  handle('confirm:reply', (_e, id, approved) => ({ ok: safety.resolveConfirm(id, approved === true, 'button') }));

  // ---------- settings ----------
  handle('settings:get', () => ({
    settings: settings.get(),
    secrets: settings.secretStatus(),
    platform: process.platform,
    version: app.getVersion(),
    settingsFile: paths.settingsFile(),
  }));
  handle('settings:set', (_e, patch) => {
    const data = settings.update(patch);
    applySystemSettings(patch);
    broadcast('settings-changed', data);
    return { ok: true, settings: data };
  });
  handle('secrets:set', (_e, name, value) => {
    settings.setSecret(name, value);
    return { ok: true, secrets: settings.secretStatus() };
  });
  handle('settings:open-file', () => shell.openPath(paths.settingsFile()));
  handle('ai:test', () => providers.test());
  handle('hosted:register', () => providers.registerHosted());

  // ---------- memory ----------
  handle('memory:list', () => store.listFacts());
  handle('memory:add', (_e, content, category) => { const id = store.addFact(content, category); broadcast('memory-changed'); return { id }; });
  handle('memory:update', (_e, id, content, category) => { store.updateFact(id, content, category); broadcast('memory-changed'); return { ok: true }; });
  handle('memory:remove', (_e, id) => { store.deleteFact(id); activity.log('memory', `Fact #${id} deleted from settings`); broadcast('memory-changed'); return { ok: true }; });
  handle('memory:conversations', () => store.listConversations());
  handle('memory:conversation', (_e, id) => store.conversationMessages(id));
  handle('memory:remove-conversation', (_e, id) => { store.deleteConversation(id); return { ok: true }; });
  handle('memory:export', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Export JARVIS memory',
      defaultPath: `jarvis-memory-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { canceled: true };
    fs.writeFileSync(filePath, JSON.stringify(store.exportMemory(), null, 2), 'utf8');
    activity.log('memory', `Memory exported to ${filePath}`, 'ok');
    return { ok: true, filePath };
  });
  handle('memory:wipe', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Cancel', 'Wipe everything'],
      defaultId: 0,
      cancelId: 0,
      title: 'Wipe memory',
      message: 'Permanently delete all remembered facts, conversations, notes and clipboard history?',
      detail: 'This cannot be undone. Consider exporting first. (The activity log is kept for safety.)',
    });
    if (response !== 1) return { canceled: true };
    store.wipeMemory();
    activity.log('memory', 'All memory wiped by user', 'warn');
    broadcast('memory-changed');
    return { ok: true };
  });

  // ---------- activity & tools ----------
  handle('activity:list', (_e, limit) => activity.list(Math.min(2000, Number(limit) || 300)));
  handle('tools:list', () => ({ tools: tools.list(), errors: tools.errors, userFolder: paths.userTools() }));
  handle('tools:reload', () => { tools.load(); return { tools: tools.list(), errors: tools.errors }; });
  handle('tools:open-folder', () => shell.openPath(paths.userTools()));

  // ---------- ollama ----------
  handle('ollama:status', () => ollama.status(settings.get('ai.local.baseUrl')));
  handle('ollama:start', () => ollama.start(settings.get('ai.local.baseUrl')));
  handle('ollama:recommend', async () => {
    const gpu = await stats.readGpu();
    return { gpu, ...ollama.recommend(gpu?.vramMB || 0) };
  });
  handle('ollama:pull', async (_e, model) => {
    activity.log('ollama', `Pulling model ${model}`);
    await ollama.pull(settings.get('ai.local.baseUrl'), model, (p) => broadcast('ollama-pull', p));
    return { ok: true };
  });

  // ---------- voice ----------
  handle('voice:devices', () => sidecar.request('voice.devices', {}, { timeout: 10000 }));
  handle('voice:test-mic', (_e, seconds) => sidecar.request('voice.test_mic', { seconds: Math.min(10, Number(seconds) || 3) }, { timeout: 20000 }));
  handle('voice:test-tts', (_e, text) => sidecar.request('tts.speak', { text: text || 'Good evening. All systems are online.' }, { timeout: 120000 }));
  handle('voice:status', () => ({ status: sidecar.status, ready: sidecar.ready, info: sidecar.info }));

  // ---------- windows ----------
  handle('win:mini', () => { windows.showMini(); return { ok: true }; });
  handle('win:full', () => { windows.showMain(); return { ok: true }; });
  handle('win:minimize', (e) => { BrowserWindow.fromWebContents(e.sender)?.minimize(); return { ok: true }; });
  handle('win:maximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w) { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
    return { ok: true };
  });
  handle('win:hide', (e) => { BrowserWindow.fromWebContents(e.sender)?.hide(); return { ok: true }; });

  // ---------- app ----------
  handle('app:info', () => ({
    version: app.getVersion(), platform: process.platform, packaged: app.isPackaged,
    sidecar: { status: sidecar.status, info: sidecar.info }, state: assistant.state,
  }));
  handle('app:finish-onboarding', (_e, patch) => {
    settings.update({ ...(patch || {}), onboarded: true });
    applySystemSettings(patch || {});
    if (windows.onboarding) windows.onboarding.close();
    windows.showMain();
    return { ok: true };
  });
  handle('app:check-updates', () => updater.check());
  handle('app:install-update', () => (updater.install ? updater.install() : { ok: false }));
  handle('app:open-privacy', (_e, which) => {
    const map = process.platform === 'darwin'
      ? {
        accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
        screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
        microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
      }
      : { microphone: 'ms-settings:privacy-microphone', screen: 'ms-settings:privacy-graphicsCaptureProgrammatic', accessibility: 'ms-settings:easeofaccess' };
    if (map[which]) shell.openExternal(map[which]);
    return { ok: Boolean(map[which]) };
  });
  handle('stats:get', () => stats.latest);

  // ---------- calendar ----------
  const cal = require('./services/calendar');
  handle('calendar:range', (_e, from, to) => cal.occurrences(store.allEvents(), Number(from), Number(to)));
  handle('calendar:all', () => store.allEvents());
  const phoneTry = async (fn) => { try { return await fn(); } catch (err) { return { error: err.message }; } };
  handle('telegram:pair', () => phoneTry(() => telegram.startPairing()));
  handle('telegram:unpair', () => phoneTry(() => { telegram.unpair(); return { ok: true }; }));
  handle('telegram:cloud-check', () => phoneTry(async () => {
    if (!telegram.ready()) throw new Error('Pair your phone with Telegram first (above).');
    await cloudLink.beat({ force: true });
    return { ok: true };
  }));
  handle('telegram:test', () => phoneTry(async () => {
    await telegram.message('JARVIS here. The Telegram link is working.');
    await telegram.voiceNote(`Good day, ${settings.get('user.address') || 'sir'}. This is how I sound in a voice note.`);
    return { ok: true };
  }));
  handle('phone:test-message', () => phoneTry(() => phone.message(`JARVIS here, ${settings.get('user.address') || 'sir'}. The phone link is working. Message me a command any time, e.g. "what's on my calendar".`)));
  handle('phone:test-call', () => phoneTry(() => phone.call(`Good day, ${settings.get('user.address') || 'sir'}. This is JARVIS. The phone link is working.`)));
  handle('calendar:save', (_e, ev) => {
    const v = cal.validate(ev || {});
    const id = ev.id ? (store.updateEvent(Number(ev.id), v), Number(ev.id)) : store.addEvent({ ...v, createdBy: 'user' });
    activity.log('calendar', `${ev.id ? 'Updated' : 'Added'} "${v.title}"`, 'ok');
    broadcast('calendar');
    return { ok: true, id };
  });
  handle('calendar:delete', (_e, id) => {
    const ev = store.getEvent(Number(id));
    store.deleteEvent(Number(id));
    if (ev) activity.log('calendar', `Deleted "${ev.title}"`, 'ok');
    broadcast('calendar');
    return { ok: true };
  });
}

module.exports = { registerIpc };
