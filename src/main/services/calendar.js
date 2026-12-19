'use strict';
// Calendar events: saved in this Windows user's JARVIS database. At the event time
// JARVIS says something and/or runs a command (through the same safety rules as
// anything you ask it - lockdown limits and confirmations still apply).
const REPEATS = ['none', 'daily', 'weekdays', 'weekly', 'monthly'];

function nextOccurrence(ev, after = Date.now()) {
  if (ev.repeat === 'none') return 0;
  const d = new Date(ev.next_at || ev.start_at);
  const step = () => {
    if (ev.repeat === 'daily') d.setDate(d.getDate() + 1);
    else if (ev.repeat === 'weekly') d.setDate(d.getDate() + 7);
    else if (ev.repeat === 'monthly') d.setMonth(d.getMonth() + 1);
    else if (ev.repeat === 'weekdays') { do { d.setDate(d.getDate() + 1); } while (d.getDay() === 0 || d.getDay() === 6); }
  };
  let guard = 0;
  do { step(); } while (d.getTime() <= after && ++guard < 5000);
  return d.getTime();
}

/** Expand events (incl. repeats) into occurrences inside [from, to] for the calendar view. */
function occurrences(events, from, to) {
  const out = [];
  for (const ev of events) {
    if (!ev.next_at) continue;
    let t = ev.next_at; let guard = 0;
    const cur = { ...ev };
    while (t && t <= to && guard++ < 400) {
      if (t >= from) out.push({ ...ev, at: t });
      if (ev.repeat === 'none') break;
      cur.next_at = t; t = nextOccurrence(cur, t);
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

function validate({ title, startAt, repeat = 'none', say = '', action = '' }) {
  title = String(title || '').trim().slice(0, 200);
  if (!title) throw new Error('The event needs a title.');
  startAt = Number(startAt);
  if (!Number.isFinite(startAt)) throw new Error('Invalid date or time.');
  if (!REPEATS.includes(repeat)) repeat = 'none';
  return { title, startAt, repeat, say: String(say || '').trim().slice(0, 500), action: String(action || '').trim().slice(0, 300) };
}

module.exports = { nextOccurrence, occurrences, validate, REPEATS };
