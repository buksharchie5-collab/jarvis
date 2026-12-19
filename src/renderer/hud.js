'use strict';
// Main HUD: reactor, transcript, task steps, telemetry, confirmations, STOP.
(function () {
  const J = window.jarvis;
  const reactor = new window.ArcReactor($('#reactor'));
  let currentState = 'idle';
  let toolLines = [];
  let confirmTimer = null;

  // ---------------- tabs & window chrome ----------------
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${t.dataset.view}`));
    window.Panels?.onShow(t.dataset.view);
  }));
  $('#btn-mini').onclick = () => J.win.mini();
  $('#btn-min').onclick = () => J.win.minimize();
  $('#btn-max').onclick = () => J.win.maximize();
  $('#btn-close').onclick = () => J.win.hide();

  // ---------------- input ----------------
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    J.send(text);
  });
  $('#mic').onclick = () => J.pushToTalk();
  $('#stop').onclick = () => J.stop();
  $('#clear-transcript').onclick = () => { $('#transcript').innerHTML = ''; };

  // ---------------- state ----------------
  function setState(state) {
    currentState = state;
    reactor.setState(state);
    $('#state-label').textContent = STATE_LABELS[state] || state;
    $('#mic').classList.toggle('live', state === 'listening');
  }
  J.on('state', ({ state }) => setState(state));
  J.on('level', ({ level }) => reactor.setLevel(level));

  // ---------------- transcript ----------------
  function addMessage({ role, text, error }) {
    const box = $('#transcript');
    const who = role === 'user' ? 'YOU' : role === 'assistant' ? 'JARVIS' : 'SYSTEM';
    const el = document.createElement('div');
    el.className = `msg ${role}${error ? ' error' : ''}`;
    el.innerHTML = `<div class="who">${who}</div><div class="bubble">${esc(text)}</div>`;
    box.appendChild(el);
    box.scrollTop = box.scrollHeight;
    while (box.children.length > 300) box.firstChild.remove();
  }
  J.on('transcript', (m) => {
    if (m.partial) {
      $('#caption').textContent = m.text;
      $('#caption').classList.add('partial');
      return;
    }
    $('#caption').classList.remove('partial');
    $('#caption').textContent = m.text;
    addMessage(m);
    if (m.role === 'user') { toolLines = []; renderTools(); }
  });
  J.on('thought', ({ text }) => {
    const el = document.createElement('div');
    el.className = 'thought';
    el.textContent = text;
    $('#transcript').appendChild(el);
  });

  // ---------------- plan & tool steps ----------------
  const ICONS = { pending: '○', active: '◉', done: '✓', failed: '✕', skipped: '–' };
  J.on('plan', (plan) => {
    const box = $('#plan');
    if (!plan || !plan.length) { box.innerHTML = '<div class="muted">No plan - single-step task.</div>'; $('#step-count').textContent = ''; return; }
    box.innerHTML = plan.map((s) => `<div class="plan-step ${s.status}"><span class="ico">${ICONS[s.status] || '○'}</span><span>${esc(s.text)}${s.note ? ` <span class="muted">(${esc(s.note)})</span>` : ''}</span></div>`).join('');
    const done = plan.filter((s) => s.status === 'done').length;
    $('#step-count').textContent = `${done}/${plan.length}`;
  });
  function summarise(v) {
    try {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      return s.length > 90 ? s.slice(0, 90) + '…' : s;
    } catch { return ''; }
  }
  function renderTools() {
    $('#tool-log').innerHTML = toolLines.slice(-14).map((l) => `<div class="tool-line ${l.cls}" title="${esc(l.full)}">${esc(l.text)}</div>`).join('');
  }
  J.on('step', (t) => {
    if (t.name === 'plan_task' || t.name === 'mark_step') return;
    if (t.phase === 'start') {
      toolLines.push({ id: `${t.step}-${t.name}`, cls: 'run', text: `▸ ${t.name} ${summarise(t.args)}`, full: JSON.stringify(t.args) });
    } else {
      const line = [...toolLines].reverse().find((l) => l.id === `${t.step}-${t.name}` && l.cls === 'run');
      const bad = t.result && (t.result.error || t.result.cancelled || t.result.refused);
      if (line) {
        line.cls = bad ? 'err' : 'ok';
        line.text = `${bad ? '✕' : '✓'} ${t.name} ${summarise(t.result?.error || t.result?.message || t.result)}`;
        line.full = JSON.stringify(t.result);
      }
    }
    renderTools();
  });

  // ---------------- status chips ----------------
  function chip(id, cls, text) {
    const el = $(id);
    el.classList.remove('ok', 'warn', 'err');
    if (cls) el.classList.add(cls);
    el.querySelector('.txt').textContent = text;
  }
  async function refreshAiChip() {
    const { settings } = await J.getSettings();
    const mode = settings.ai.mode;
    const label = mode === 'local' ? `OLLAMA · ${settings.ai.local.model}` : mode === 'byok' ? `${settings.ai.byokProvider.toUpperCase()} · ${settings.ai[settings.ai.byokProvider].model}` : 'JARVIS CLOUD';
    chip('#chip-ai', 'ok', label);
    if (!settings.voice.enabled) chip('#chip-voice', 'warn', 'VOICE OFF');
  }
  J.on('settings-changed', refreshAiChip);
  J.on('sidecar', (s) => {
    if (s.status === 'ready') chip('#chip-sidecar', 'ok', 'CONTROL ONLINE');
    else if (s.status === 'starting') chip('#chip-sidecar', 'warn', 'CONTROL STARTING');
    else chip('#chip-sidecar', 'err', 'CONTROL OFFLINE');
    if (s.status !== 'ready') chip('#chip-voice', 'err', 'VOICE OFFLINE');
  });
  J.on('voice-status', (d) => {
    if (d.wake) chip('#chip-voice', 'ok', 'WAKE WORD ARMED');
    else if (d.mic) chip('#chip-voice', 'ok', 'MIC ONLINE');
    window.Panels?.voiceStatus(d);
  });

  // ---------------- confirmations ----------------
  J.on('confirm', (req) => {
    $('#confirm-title').textContent = req.title;
    $('#confirm-detail').textContent = req.detail || '';
    $('#confirm-detail').classList.toggle('hidden', !req.detail);
    $('#confirm').classList.remove('hidden');
    $('#confirm').dataset.id = req.id;
    clearInterval(confirmTimer);
    const tick = () => {
      const left = Math.max(0, Math.round((req.expiresAt - Date.now()) / 1000));
      $('#confirm-timer').textContent = `Auto-cancel in ${left}s`;
    };
    tick();
    confirmTimer = setInterval(tick, 500);
    J.win.full();
  });
  J.on('confirm-clear', ({ id, approved }) => {
    if (String($('#confirm').dataset.id) === String(id)) {
      $('#confirm').classList.add('hidden');
      clearInterval(confirmTimer);
    }
    toast(approved ? 'Approved.' : 'Cancelled - nothing was done.', approved ? 'info' : 'warn', 3000);
  });
  $('#confirm-yes').onclick = () => J.confirmReply(Number($('#confirm').dataset.id), true);
  $('#confirm-no').onclick = () => J.confirmReply(Number($('#confirm').dataset.id), false);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#confirm').classList.contains('hidden')) $('#confirm-no').click();
  });

  // ---------------- misc events ----------------
  J.on('toast', (t) => toast(t.text, t.level));
  J.on('killed', ({ reason }) => {
    reactor.flashAlert(1800);
    const f = document.createElement('div');
    f.className = 'kill-flash';
    document.body.appendChild(f);
    setTimeout(() => f.remove(), 1500);
    $('#caption').textContent = `ALL ACTIONS HALTED · ${reason}`;
    $('#confirm').classList.add('hidden');
    toolLines.forEach((l) => { if (l.cls === 'run') { l.cls = 'err'; l.text = l.text.replace('▸', '✕'); } });
    renderTools();
  });
  // Update ready: "Updating to the newest version in 10 s" with Update now / Later.
  let updTimer = null;
  J.on('update', (u) => {
    const bar = $('#update-banner');
    if (u.status === 'latest' && u.manual) toast(`You're on the newest version (v${u.version}).`);
    if (u.status === 'error' && u.message) toast(`Update check failed: ${u.message}`, 'error');
    if (u.status === 'downloading') { bar.classList.remove('hidden'); $('#update-text').textContent = `Downloading update... ${u.percent ?? 0}%`; }
    if (u.status !== 'ready') return;
    bar.classList.remove('hidden');
    clearInterval(updTimer);
    if (!u.auto) { $('#update-text').textContent = `JARVIS v${u.version} is ready to install.`; return; }
    let n = 10;
    const show = () => { $('#update-text').textContent = `Updating to the newest version (v${u.version}) in ${n}s...`; };
    show();
    updTimer = setInterval(() => { n -= 1; show(); if (n <= 0) { clearInterval(updTimer); $('#update-text').textContent = 'Updating to the newest version now...'; J.app.installUpdate(); } }, 1000);
  });
  $('#update-now').onclick = () => { clearInterval(updTimer); $('#update-text').textContent = 'Updating to the newest version now...'; J.app.installUpdate(); };
  $('#update-later').onclick = () => { clearInterval(updTimer); $('#update-banner').classList.add('hidden'); toast('OK - it will install next time you quit JARVIS.'); };

  // ---------------- boot ----------------
  (async () => {
    refreshAiChip();
    const info = await J.app.info();
    setState(info.state || 'idle');
    const sc = info.sidecar || {};
    if (sc.status === 'ready') chip('#chip-sidecar', 'ok', 'CONTROL ONLINE');
    else chip('#chip-sidecar', sc.status === 'starting' ? 'warn' : 'err', `CONTROL ${String(sc.status || 'offline').toUpperCase()}`);
  })();
})();
