'use strict';
// Clipboard history. Anything that looks like a password or card number is never stored.
const { clipboard } = require('electron');
const { containsCardNumber, looksLikeSecret } = require('../safety');

class ClipboardWatcher {
  constructor(store, settings) {
    this.store = store;
    this.settings = settings;
    this.last = '';
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    try { this.last = clipboard.readText(); } catch { this.last = ''; }
    this.timer = setInterval(() => this.poll(), 1000);
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  poll() {
    if (!this.settings.get('system.clipboardHistory')) return;
    let text = '';
    try { text = clipboard.readText(); } catch { return; }
    if (!text || text === this.last) return;
    this.last = text;
    if (text.length > 20000) return;
    if (containsCardNumber(text) || looksLikeSecret(text)) return;
    this.store.addClipboard(text);
  }
}

module.exports = { ClipboardWatcher };
