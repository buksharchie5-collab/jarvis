'use strict';
// Bridge to the Python sidecar (voice + low-level computer control).
// Protocol: newline-delimited JSON over stdin/stdout. No network port is opened.
//   Node -> Py : {"id": 7, "method": "input.click", "params": {...}}
//   Py -> Node : {"id": 7, "result": ...} | {"id": 7, "error": {"message": "..."}}
//   Py -> Node : {"event": "wake", "data": {...}}   (unsolicited events)
// Python logs go to stderr and are forwarded to the console.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const { paths } = require('./paths');

class Sidecar extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.inflight = new Map(); // id -> method, until the sidecar actually answers
    this.ready = false;
    this.restarts = 0;
    this.stopping = false;
    this.lastConfig = null;
    this.info = {};
  }

  /** Voice engine messages and crashes go to logs/sidecar.log (kept small) so problems can be traced. */
  _log(text) {
    try {
      if (!this.logFile) {
        this.logFile = path.join(paths.logs(), 'sidecar.log');
        try { if (fs.statSync(this.logFile).size > 2_000_000) fs.renameSync(this.logFile, this.logFile + '.old'); } catch { /* new file */ }
      }
      fs.appendFileSync(this.logFile, `${new Date().toISOString()} ${text}\n`);
    } catch { /* logging must never break anything */ }
  }

  start() {
    if (this.proc) return;
    const { command, args, cwd } = paths.sidecar();
    this.stopping = false;
    try {
      this.proc = spawn(command, args, {
        cwd,
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', JARVIS_MODELS_DIR: paths.models() },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this._setStatus('error', `Could not start sidecar: ${err.message}`);
      return;
    }
    this._setStatus('starting', `${command} ${args.join(' ')}`);
    this._log(`--- starting ${command}`);

    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => this._onLine(line));
    this.proc.stderr.on('data', (d) => {
      const text = d.toString().trim();
      if (text) { console.log('[sidecar]', text); this._log(text); }
    });
    this.proc.on('error', (err) => this._setStatus('error', err.message));
    this.proc.on('exit', (code, signal) => {
      this._log(`--- exited (code ${code}${signal ? ', ' + signal : ''})${this.stopping ? ' on purpose' : this.hardKilled ? ' (stopped by STOP)' : ''}`);
      this.proc = null;
      this.ready = false;
      for (const [, p] of this.pending) p.reject(new Error('Sidecar exited'));
      this.pending.clear();
      this.inflight.clear();
      if (this.stopping) return this._setStatus('stopped', '');
      this._setStatus('error', `Sidecar exited (code ${code}). Restarting...`);
      const delay = this.hardKilled ? 300 : Math.min(30000, 1000 * 2 ** this.restarts++);
      this.hardKilled = false;
      setTimeout(() => this.start(), delay);
    });
  }

  stop() {
    this.stopping = true;
    if (!this.proc) return;
    try { this._write({ id: 0, method: 'shutdown', params: {} }); } catch { /* ignore */ }
    const p = this.proc;
    setTimeout(() => { try { p.kill(); } catch { /* ignore */ } }, 1500);
  }

  _setStatus(status, detail) {
    this.status = status;
    this.emit('status', { status, detail, info: this.info });
  }

  _write(obj) {
    if (!this.proc?.stdin?.writable) throw new Error(this.stopping ? 'The voice engine is switched off.' : 'The voice engine is restarting - try again in a few seconds.');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  _onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return console.log('[sidecar:stdout]', line); }
    if (msg.event) {
      if (msg.event === 'ready') {
        this.ready = true;
        this.restarts = 0;
        this.info = msg.data || {};
        this._setStatus('ready', '');
        if (this.lastConfig) this.request('configure', this.lastConfig).catch(() => {});
      }
      this.emit('event', msg.event, msg.data || {});
      this.emit(`event:${msg.event}`, msg.data || {});
      return;
    }
    this.inflight.delete(msg.id);
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message || 'Sidecar error'));
    else p.resolve(msg.result);
  }

  /** Call a sidecar method. Rejects on timeout or abort. */
  request(method, params = {}, { timeout = 30000, signal } = {}) {
    if (method === 'configure') this.lastConfig = params;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('Aborted'));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Sidecar call "${method}" timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.inflight.set(id, method);
      signal?.addEventListener('abort', () => {
        if (this.pending.delete(id)) { clearTimeout(timer); reject(new Error('Aborted')); }
      }, { once: true });
      try {
        this._write({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /**
   * STOP: ask the sidecar to halt, and if a mouse/keyboard/screen action is still
   * running 1.2 s later, kill the process outright (it restarts by itself).
   */
  hardStop() {
    this.notify('stop_all', {});
    const stuck = () => [...this.inflight.values()].filter((m) => /^(input|uia|window|screen)\./.test(m));
    setTimeout(() => {
      const s = stuck();
      if (s.length && this.proc) {
        console.log('[sidecar] hard stop: killing process, still running', s.join(', '));
        this.hardKilled = true;
        try { this.proc.kill(); } catch { /* already gone */ }
      }
    }, 1200);
  }

  /** Fire-and-forget, used by the kill switch so it never waits on anything. */
  notify(method, params = {}) {
    try { this._write({ id: 0, method, params }); } catch { /* sidecar down: nothing to stop */ }
  }
}

module.exports = { Sidecar };
