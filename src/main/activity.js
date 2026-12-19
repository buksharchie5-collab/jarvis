'use strict';
// Every action JARVIS takes goes through here: persisted to SQLite and pushed live
// to the Activity panel. Nothing is executed without leaving a trace.
const { EventEmitter } = require('events');

const REDACT_KEYS = /pass(word)?|secret|token|api[_-]?key|card|cvv|pin/i;

function redact(args) {
  if (!args || typeof args !== 'object') return args;
  const out = Array.isArray(args) ? [] : {};
  for (const [k, v] of Object.entries(args)) {
    if (REDACT_KEYS.test(k)) out[k] = '[redacted]';
    else if (typeof v === 'string' && v.length > 500) out[k] = v.slice(0, 500) + '...';
    else if (v && typeof v === 'object') out[k] = redact(v);
    else out[k] = v;
  }
  return out;
}

class Activity extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
  }

  /** Start an entry; returns a handle with done()/fail(). */
  begin(kind, tool, args) {
    const entry = { ts: Date.now(), kind, tool, args: redact(args), status: 'running' };
    entry.id = this.store.logActivity(entry);
    this.emit('entry', entry);
    return {
      id: entry.id,
      done: (detail) => this._finish(entry, 'ok', detail),
      fail: (detail) => this._finish(entry, 'error', detail),
      set: (status, detail) => this._finish(entry, status, detail),
    };
  }

  /** One-shot log line (kill switch, confirmations, voice events...). */
  log(kind, detail, status = 'info', tool = null) {
    const entry = { ts: Date.now(), kind, tool, status, detail: String(detail ?? '') };
    entry.id = this.store.logActivity(entry);
    this.emit('entry', entry);
    return entry.id;
  }

  _finish(entry, status, detail) {
    const text = typeof detail === 'string' ? detail : detail == null ? '' : JSON.stringify(detail);
    this.store.updateActivity(entry.id, status, text);
    this.emit('entry', { ...entry, status, detail: text.slice(0, 4000) });
  }

  list(limit) {
    return this.store.listActivity(limit);
  }
}

module.exports = { Activity, redact };
