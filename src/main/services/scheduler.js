'use strict';
// Fires timers and reminders stored in SQLite, even across restarts.
const { Notification } = require('electron');
const { EventEmitter } = require('events');
const cal = require('./calendar');

class Scheduler extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 1000);
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  tick() {
    this.tickEvents();
    for (const r of this.store.dueReminders()) {
      this.store.completeReminder(r.id);
      const late = Date.now() - r.due_at > 5 * 60 * 1000;
      const title = r.kind === 'timer' ? 'Timer finished' : 'Reminder';
      try {
        new Notification({ title: `JARVIS - ${title}`, body: r.text + (late ? ' (missed while JARVIS was closed)' : '') }).show();
      } catch { /* notifications unavailable */ }
      this.emit('fire', { ...r, late });
    }
  }

  tickEvents() {
    let due = [];
    try { due = this.store.dueEvents(); } catch { return; }
    for (const ev of due) {
      const late = Date.now() - ev.next_at > 10 * 60 * 1000;
      this.store.setEventNext(ev.id, cal.nextOccurrence(ev));
      try { new Notification({ title: 'JARVIS - Calendar', body: ev.title + (late ? ' (missed while JARVIS was closed)' : '') }).show(); } catch { /* ignore */ }
      this.emit('calendar-event', { ...ev, late });
      this.emit('calendar-changed');
    }
  }

  add(text, dueAt, kind = 'reminder') {
    if (!Number.isFinite(dueAt)) throw new Error('Invalid time');
    if (dueAt < Date.now() - 1000) throw new Error('That time is in the past');
    return this.store.addReminder(text, dueAt, kind);
  }
}

module.exports = { Scheduler };
