'use strict';
// Timers, reminders, notes and clipboard history (all persisted in SQLite).
const { clipboard } = require('electron');

function fmt(ts) {
  return new Date(ts).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
}

module.exports = [
  {
    name: 'set_timer',
    description: 'Start a countdown timer. JARVIS announces it when it ends.',
    parameters: {
      type: 'object',
      properties: { seconds: { type: 'integer' }, label: { type: 'string' } },
      required: ['seconds'],
    },
    async run({ seconds, label }, ctx) {
      const s = Math.max(1, Math.min(7 * 24 * 3600, seconds));
      const id = ctx.scheduler.add(label ? `${label} timer is done` : `Your ${Math.round(s / 60) || s} ${s >= 60 ? 'minute' : 'second'} timer is done`, Date.now() + s * 1000, 'timer');
      return { id, endsAt: fmt(Date.now() + s * 1000) };
    },
  },
  {
    name: 'set_reminder',
    description: 'Set a reminder. Give either in_minutes, or at (ISO 8601 local date-time, computed from the current time in your context).',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to remind about' },
        in_minutes: { type: 'number' },
        at: { type: 'string', description: 'e.g. 2026-12-18T17:30:00' },
      },
      required: ['text'],
    },
    async run({ text, in_minutes, at }, ctx) {
      let due;
      if (in_minutes != null) due = Date.now() + Number(in_minutes) * 60000;
      else if (at) due = new Date(at).getTime();
      else return { error: 'Provide in_minutes or at.' };
      if (!Number.isFinite(due)) return { error: `Could not understand the time "${at}".` };
      const id = ctx.scheduler.add(text, due, 'reminder');
      return { id, due: fmt(due) };
    },
  },
  {
    name: 'list_reminders',
    description: 'List pending reminders and timers.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) {
      return ctx.store.pendingReminders().map((r) => ({ id: r.id, kind: r.kind, text: r.text, due: fmt(r.due_at) }));
    },
  },
  {
    name: 'cancel_reminder',
    description: 'Cancel a pending reminder or timer by id.',
    parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    async run({ id }, ctx) { return { cancelled: ctx.store.cancelReminder(id) > 0 }; },
  },
  {
    name: 'add_note',
    description: 'Save a quick note.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run({ text }, ctx) { return { id: ctx.store.addNote(text) }; },
  },
  {
    name: 'list_notes',
    description: 'List saved notes (newest first).',
    parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    async run({ limit = 20 }, ctx) {
      return ctx.store.listNotes().slice(0, limit).map((n) => ({ id: n.id, text: n.content, created: fmt(n.created_at) }));
    },
  },
  {
    name: 'delete_note',
    description: 'Delete a note by id (asks for confirmation).',
    parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    confirm: ({ id }, ctx) => {
      const n = ctx.store.listNotes().find((x) => x.id === id);
      return { title: 'Delete this note?', detail: n ? `"${n.content.slice(0, 200)}"` : `Note #${id}` };
    },
    async run({ id }, ctx) { return { deleted: ctx.store.deleteNote(id) > 0 }; },
  },
  {
    name: 'clipboard_history',
    description: 'Show recent clipboard history (passwords and card numbers are never recorded).',
    parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    async run({ limit = 10 }, ctx) {
      return ctx.store.listClipboard(Math.min(50, limit)).map((c) => ({ id: c.id, text: c.content.slice(0, 500), copied: fmt(c.created_at) }));
    },
  },
  {
    name: 'copy_to_clipboard',
    description: 'Put text on the clipboard (or restore an item from clipboard history by id).',
    parameters: { type: 'object', properties: { text: { type: 'string' }, history_id: { type: 'integer' } } },
    async run({ text, history_id }, ctx) {
      let value = text;
      if (history_id != null) value = ctx.store.listClipboard(100).find((c) => c.id === history_id)?.content;
      if (!value) return { error: 'Nothing to copy.' };
      clipboard.writeText(value);
      return { copied: value.length };
    },
  },
  {
    name: 'read_clipboard',
    description: 'Read the current clipboard text.',
    parameters: { type: 'object', properties: {} },
    async run() { return { text: clipboard.readText().slice(0, 5000) }; },
  },
];
