'use strict';
// Calendar tools: JARVIS can add, list and remove events in your calendar.
const cal = require('../services/calendar');

const fmt = (ts) => new Date(ts).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

module.exports = [
  {
    name: 'add_calendar_event',
    description: 'Add an event to the user\'s calendar ONLY when they ask. At the time, JARVIS says "say" (or announces the title) and, if "action" is given, carries out that command, e.g. "open Warframe". "at" is ISO 8601 local date-time computed from the current time in your context.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        at: { type: 'string', description: 'e.g. 2026-12-19T18:00:00' },
        repeat: { type: 'string', enum: cal.REPEATS },
        say: { type: 'string', description: 'What to say at that time (optional)' },
        action: { type: 'string', description: 'A command to carry out at that time, in plain words (optional)' },
      },
      required: ['title', 'at'],
    },
    async run({ title, at, repeat, say, action }, ctx) {
      const ev = cal.validate({ title, startAt: new Date(at).getTime(), repeat, say, action });
      if (ev.startAt < Date.now() - 60000 && ev.repeat === 'none') return { error: 'That time is in the past.' };
      const id = ctx.store.addEvent({ ...ev, createdBy: 'jarvis' });
      ctx.calendarChanged?.();
      return { id, when: fmt(ev.startAt), repeat: ev.repeat, action: ev.action || null };
    },
  },
  {
    name: 'list_calendar_events',
    description: 'List calendar events in the next N days (default 7).',
    parameters: { type: 'object', properties: { days: { type: 'number' } } },
    async run({ days = 7 }, ctx) {
      const now = Date.now();
      const list = cal.occurrences(ctx.store.allEvents(), now, now + Math.min(366, days) * 86400000).slice(0, 30);
      return { events: list.map((e) => ({ id: e.id, title: e.title, when: fmt(e.at), repeat: e.repeat, action: e.action || null })) };
    },
  },
  {
    name: 'delete_calendar_event',
    description: 'Delete a calendar event by id (asks for confirmation).',
    parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    confirm: ({ id }, ctx) => {
      const ev = ctx.store.getEvent(id);
      return ev ? `Delete the calendar event "${ev.title}"?` : `Delete calendar event ${id}?`;
    },
    async run({ id }, ctx) {
      const n = ctx.store.deleteEvent(id);
      ctx.calendarChanged?.();
      return n ? { deleted: id } : { error: 'No such event.' };
    },
  },
];
