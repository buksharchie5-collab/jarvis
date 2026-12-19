'use strict';
// Calendar heads-ups on your phone: a message 1 hour and 30 minutes before each event
// (the event itself is already announced at its time), and a morning summary of the day
// at your wake-up time. Phone only - nothing is spoken on the PC.
const cal = require('./calendar');

const TICK_MS = 20000;
const WINDOW_MS = 3 * 60 * 1000;          // a heads-up is still sent if JARVIS was busy/asleep for up to 3 min
const MORNING_GRACE_MS = 3 * 3600 * 1000; // PC switched on late? still send the summary up to 3 h after wake-up time

const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const lead = (m) => (m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);

class PhoneReminders {
  constructor({ store, settings, send, now }) {
    this.store = store;
    this.settings = settings;
    this.send = send;          // (text) => void : delivers to your phone
    this.now = now || Date.now;
    this.sent = new Set();
    this.timer = null;
  }

  cfg() {
    const t = this.settings.get('telegram') || {};
    const leads = Array.isArray(t.leadMinutes) ? t.leadMinutes : [60, 30];
    return {
      leads: leads.map(Number).filter((n) => n > 0 && n <= 24 * 60),
      morning: t.morningSummary !== false,
      morningTime: /^\d{1,2}:\d{2}$/.test(t.morningTime || '') ? t.morningTime : '08:00',
      lastMorning: t.lastMorning || '',
    };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.tick(); } catch { /* never break the app */ } }, TICK_MS);
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  tick() {
    const now = this.now();
    const c = this.cfg();
    let events = [];
    try { events = this.store.allEvents(); } catch { return; }
    const addr = this.settings.get('user.address') || 'sir';

    // 1. Heads-ups before each event.
    const maxLead = Math.max(0, ...c.leads);
    for (const occ of cal.occurrences(events, now, now + maxLead * 60000 + WINDOW_MS)) {
      for (const m of c.leads) {
        const due = occ.at - m * 60000;
        const key = `${occ.id}:${occ.at}:${m}`;
        if (now >= due && now < due + WINDOW_MS && !this.sent.has(key)) {
          this.sent.add(key);
          this.send(`In ${lead(m)}, ${addr}: ${occ.title} at ${hhmm(occ.at)}.`);
        }
      }
    }
    if (this.sent.size > 1000) this.sent = new Set([...this.sent].slice(-300));

    // 2. Morning summary of today's events, once a day.
    if (c.morning) {
      const [h, mi] = c.morningTime.split(':').map(Number);
      const wake = new Date(now); wake.setHours(h, mi, 0, 0);
      const today = dayKey(now);
      if (now >= wake.getTime() && now - wake.getTime() < MORNING_GRACE_MS && c.lastMorning !== today) {
        this.settings.update({ telegram: { ...(this.settings.get('telegram') || {}), lastMorning: today } });
        const end = new Date(now); end.setHours(23, 59, 59, 999);
        const todays = cal.occurrences(events, wake.getTime() - h * 3600000 - mi * 60000, end.getTime()).filter((o) => o.at >= now - 60000);
        if (todays.length) {
          const list = todays.slice(0, 12).map((o) => `${hhmm(o.at)} ${o.title}`).join('\n');
          this.send(`Good morning, ${addr}. Today you have ${todays.length === 1 ? 'one thing' : `${todays.length} things`} on:\n${list}`);
        }
      }
    }
  }
}

module.exports = { PhoneReminders };
