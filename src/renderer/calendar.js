'use strict';
/* global toast */
// Calendar tab + "Upcoming" HUD panel.
(() => {
  const J = window.jarvis;
  const DAY = 86400000;
  let view = new Date(); view.setDate(1);
  let selected = startOfDay(new Date());
  let monthEvents = [];

  function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const q = (s) => document.querySelector(s);

  async function renderMonth() {
    const first = new Date(view); const offset = (first.getDay() + 6) % 7;
    const gridStart = startOfDay(new Date(first.getTime() - offset * DAY));
    const gridEnd = gridStart.getTime() + 42 * DAY;
    monthEvents = await J.calendar.range(gridStart.getTime(), gridEnd);
    q('#cal-title').textContent = view.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }).toUpperCase();
    const today = startOfDay(new Date()).getTime();
    let html = '';
    for (let i = 0; i < 42; i++) {
      const d = new Date(gridStart); d.setDate(d.getDate() + i);
      const t = d.getTime();
      const evs = monthEvents.filter((e) => e.at >= t && e.at < t + DAY);
      html += `<div class="cal-cell${d.getMonth() !== view.getMonth() ? ' other' : ''}${t === today ? ' today' : ''}${t === selected.getTime() ? ' selected' : ''}" data-t="${t}">
        <div class="n">${d.getDate()}</div>
        ${evs.slice(0, 3).map((e) => `<div class="ev${e.action ? ' act' : ''}">${hhmm(e.at)} ${esc(e.title)}</div>`).join('')}
        ${evs.length > 3 ? `<div class="ev">+${evs.length - 3} more</div>` : ''}
      </div>`;
    }
    q('#cal-grid').innerHTML = html;
    renderDay();
  }

  function renderDay() {
    const t = selected.getTime();
    q('#cal-day-title').textContent = selected.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
    const evs = monthEvents.filter((e) => e.at >= t && e.at < t + DAY);
    q('#cal-day-list').innerHTML = evs.length ? evs.map((e) => `
      <div class="cal-item" data-id="${e.id}">
        <div class="t">${hhmm(e.at)}</div>
        <div><div>${esc(e.title)}</div>
          <div class="d">${e.repeat !== 'none' ? '↻ ' + e.repeat + ' · ' : ''}${e.action ? 'does: ' + esc(e.action) : ''}${e.say ? (e.action ? ' · ' : '') + 'says: ' + esc(e.say) : ''}</div></div>
      </div>`).join('') : '<div class="muted">Nothing on this day.</div>';
  }

  async function renderUpcoming() {
    const now = Date.now();
    const evs = (await J.calendar.range(now, now + 14 * DAY)).slice(0, 6);
    const el = q('#upcoming');
    if (!el) return;
    el.innerHTML = evs.length ? evs.map((e) => {
      const d = new Date(e.at);
      const day = startOfDay(d).getTime() === startOfDay(new Date()).getTime() ? 'Today' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' });
      return `<div class="up-item"><span class="t">${day} ${hhmm(e.at)}</span>${esc(e.title)}</div>`;
    }).join('') : '<div class="muted">Nothing scheduled.</div>';
  }

  function openForm(ev, at) {
    const f = q('#cal-form'); f.classList.remove('hidden');
    const when = new Date(ev ? ev.at : at || Date.now() + 3600000);
    if (!ev && !at) when.setMinutes(0, 0, 0);
    q('#cf-id').value = ev ? ev.id : '';
    q('#cf-title').value = ev ? ev.title : '';
    q('#cf-date').value = ymd(when);
    q('#cf-time').value = hhmm(when);
    q('#cf-repeat').value = ev ? ev.repeat : 'none';
    q('#cf-say').value = ev ? ev.say : '';
    q('#cf-action').value = ev ? ev.action : '';
    q('#cf-delete').classList.toggle('hidden', !ev);
    q('#cf-title').focus();
  }
  const closeForm = () => q('#cal-form').classList.add('hidden');

  q('#cal-grid').addEventListener('click', (e) => {
    const cell = e.target.closest('.cal-cell'); if (!cell) return;
    selected = new Date(Number(cell.dataset.t));
    q('#cal-grid').querySelectorAll('.cal-cell').forEach((c) => c.classList.toggle('selected', c === cell));
    renderDay();
  });
  q('#cal-grid').addEventListener('dblclick', (e) => {
    const cell = e.target.closest('.cal-cell'); if (!cell) return;
    const d = new Date(Number(cell.dataset.t)); d.setHours(new Date().getHours() + 1, 0, 0, 0);
    openForm(null, d.getTime());
  });
  q('#cal-day-list').addEventListener('click', (e) => {
    const it = e.target.closest('.cal-item'); if (!it) return;
    const ev = monthEvents.find((x) => String(x.id) === it.dataset.id);
    if (ev) openForm(ev);
  });
  q('#cal-prev').onclick = () => { view.setMonth(view.getMonth() - 1); renderMonth(); };
  q('#cal-next').onclick = () => { view.setMonth(view.getMonth() + 1); renderMonth(); };
  q('#cal-today').onclick = () => { view = new Date(); view.setDate(1); selected = startOfDay(new Date()); renderMonth(); };
  q('#cal-new').onclick = () => { const d = new Date(selected); d.setHours(new Date().getHours() + 1, 0, 0, 0); openForm(null, d.getTime()); };
  q('#cf-cancel').onclick = closeForm;
  q('#cf-delete').onclick = async () => {
    const id = q('#cf-id').value; if (!id) return;
    if (!confirm('Delete this event?')) return;
    await J.calendar.remove(Number(id)); closeForm(); toast('Event deleted.');
  };
  q('#cal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const [y, mo, d] = q('#cf-date').value.split('-').map(Number);
    const [h, mi] = q('#cf-time').value.split(':').map(Number);
    const startAt = new Date(y, mo - 1, d, h, mi).getTime();
    const r = await J.calendar.save({ id: q('#cf-id').value || undefined, title: q('#cf-title').value, startAt, repeat: q('#cf-repeat').value, say: q('#cf-say').value, action: q('#cf-action').value });
    if (r && r.error) return toast(r.error, 'error');
    closeForm(); toast('Saved to your calendar.');
  });
  q('#up-open').onclick = () => document.querySelector('.tab[data-view="calendar"]').click();

  J.on('calendar', () => { renderMonth(); renderUpcoming(); });
  renderMonth(); renderUpcoming();
  setInterval(renderUpcoming, 60000);
})();
