'use strict';
// Window + tray management: full HUD, compact always-on-top mini mode, onboarding.
const { BrowserWindow, Tray, Menu, nativeImage, screen, shell } = require('electron');
const path = require('path');
const { paths } = require('./paths');

function hardenWebContents(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
}

class WindowManager {
  constructor({ onStop, onPushToTalk, onQuit }) {
    this.main = null;
    this.mini = null;
    this.onboarding = null;
    this.overlays = [];
    this.tray = null;
    this.quitting = false;
    this.handlers = { onStop, onPushToTalk, onQuit };
  }

  baseOptions(extra = {}) {
    return {
      backgroundColor: '#00000000',
      show: false,
      icon: paths.icon() || undefined,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
      ...extra,
    };
  }

  createMain({ show = true } = {}) {
    if (this.main && !this.main.isDestroyed()) return this.main;
    this.main = new BrowserWindow(this.baseOptions({
      width: 1360, height: 860, minWidth: 1020, minHeight: 680,
      frame: false, backgroundColor: '#02070d', title: 'JARVIS',
    }));
    hardenWebContents(this.main);
    this.main.loadFile(paths.renderer('hud.html'));
    this.main.once('ready-to-show', () => { if (show) this.main.show(); });
    this.main.on('close', (e) => {
      if (!this.quitting) { e.preventDefault(); this.main.hide(); }
    });
    return this.main;
  }

  createMini() {
    if (this.mini && !this.mini.isDestroyed()) return this.mini;
    const { workArea } = screen.getPrimaryDisplay();
    const w = 400; const h = 150;
    this.mini = new BrowserWindow(this.baseOptions({
      width: w, height: h,
      x: workArea.x + workArea.width - w - 24, y: workArea.y + workArea.height - h - 24,
      frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
      alwaysOnTop: true, skipTaskbar: true, hasShadow: false, focusable: true,
    }));
    this.mini.setAlwaysOnTop(true, 'screen-saver');
    this.mini.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    hardenWebContents(this.mini);
    this.mini.loadFile(paths.renderer('mini.html'));
    this.mini.on('closed', () => { this.mini = null; });
    return this.mini;
  }

  createOnboarding() {
    if (this.onboarding && !this.onboarding.isDestroyed()) return this.onboarding;
    this.onboarding = new BrowserWindow(this.baseOptions({
      width: 920, height: 680, resizable: false, frame: false, backgroundColor: '#02070d', title: 'Welcome to JARVIS',
    }));
    hardenWebContents(this.onboarding);
    this.onboarding.loadFile(paths.renderer('onboarding.html'));
    this.onboarding.once('ready-to-show', () => this.onboarding.show());
    this.onboarding.on('closed', () => { this.onboarding = null; });
    return this.onboarding;
  }

  showMain() {
    const w = this.createMain({ show: false });
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    if (this.mini && !this.mini.isDestroyed()) this.mini.hide();
  }

  showMini() {
    const m = this.createMini();
    m.showInactive();
    if (this.main && !this.main.isDestroyed()) this.main.hide();
  }

  toggleMain() {
    if (this.main && this.main.isVisible() && this.main.isFocused()) this.main.hide();
    else this.showMain();
  }

  // ---------- control overlay (blue ring while JARVIS drives the screen) ----------
  showOverlay() {
    if (this.overlays.some((o) => !o.isDestroyed())) {
      for (const o of this.overlays) if (!o.isDestroyed() && !o.isVisible()) o.showInactive();
      return;
    }
    const primaryId = screen.getPrimaryDisplay().id;
    this.overlays = screen.getAllDisplays().map((d) => {
      const o = new BrowserWindow(this.baseOptions({
        x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
        frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, movable: false,
        focusable: false, skipTaskbar: true, hasShadow: false, alwaysOnTop: true, fullscreenable: false,
        title: 'JARVIS control overlay',
      }));
      o.setAlwaysOnTop(true, 'screen-saver');
      o.setIgnoreMouseEvents(true, { forward: true });
      // Hidden from screenshots, so JARVIS's own vision never sees the ring.
      o.setContentProtection(true);
      o.setVisibleOnAllWorkspaces(true);
      hardenWebContents(o);
      o.loadFile(paths.renderer('overlay.html'), { query: { primary: d.id === primaryId ? '1' : '0' } });
      o.once('ready-to-show', () => { if (this.overlayWanted) o.showInactive(); });
      return o;
    });
    this.overlayWanted = true;
  }

  hideOverlay() {
    this.overlayWanted = false;
    for (const o of this.overlays) if (!o.isDestroyed()) o.hide();
  }

  setOverlayInteractive(sender, on) {
    const o = this.overlays.find((x) => !x.isDestroyed() && x.webContents === sender);
    if (o) o.setIgnoreMouseEvents(!on, { forward: true });
  }

  all() {
    return [this.main, this.mini, this.onboarding, ...this.overlays].filter((w) => w && !w.isDestroyed());
  }

  broadcast(channel, data) {
    for (const w of this.all()) {
      try { w.webContents.send(channel, data); } catch { /* window closing */ }
    }
  }

  createTray() {
    if (this.tray) return this.tray;
    const iconPath = paths.icon();
    let image = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
    if (!image.isEmpty()) image = image.resize({ width: 16, height: 16 });
    this.tray = new Tray(image);
    this.tray.setToolTip('JARVIS');
    const menu = Menu.buildFromTemplate([
      { label: 'Open HUD', click: () => this.showMain() },
      { label: 'Mini mode', click: () => this.showMini() },
      { label: 'Push to talk', click: () => this.handlers.onPushToTalk() },
      { type: 'separator' },
      { label: 'STOP everything  (Ctrl+Alt+J)', click: () => this.handlers.onStop() },
      { type: 'separator' },
      { label: 'Quit JARVIS', click: () => this.handlers.onQuit() },
    ]);
    this.tray.setContextMenu(menu);
    this.tray.on('click', () => this.toggleMain());
    return this.tray;
  }
}

module.exports = { WindowManager };
