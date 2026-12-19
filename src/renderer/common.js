'use strict';
// Small shared helpers for every JARVIS window.
(function () {
  window.$ = (sel, root = document) => root.querySelector(sel);
  window.$$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  window.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  window.STATE_LABELS = {
    idle: 'Standing by',
    listening: 'Listening',
    thinking: 'Working',
    speaking: 'Speaking',
  };

  window.fmtTime = (ts) => new Date(ts).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

  window.toast = (text, level = 'info', ms = 5000) => {
    let box = document.getElementById('toasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'toasts';
      box.className = 'toasts';
      document.body.appendChild(box);
    }
    const el = document.createElement('div');
    el.className = `toast ${level}`;
    el.textContent = text;
    box.appendChild(el);
    setTimeout(() => el.remove(), ms);
    while (box.children.length > 5) box.firstChild.remove();
  };

  /** Build {a:{b:{c:value}}} from "a.b.c". */
  window.patchFor = (path, value) => {
    const keys = path.split('.');
    const root = {};
    let cur = root;
    keys.forEach((k, i) => {
      if (i === keys.length - 1) cur[k] = value;
      else cur = cur[k] = {};
    });
    return root;
  };

  window.getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
})();
