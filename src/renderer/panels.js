'use strict';
// Activity, Memory and Settings views.
(function () {
  const J = window.jarvis;
  let settings = null;
  let secrets = {};
  let activityRows = [];

  // =============== shared nav (memory/settings sections) ===============
  function wireNav(navId) {
    $$(`#${navId} button`).forEach((b) => b.addEventListener('click', () => {
      $$(`#${navId} button`).forEach((x) => x.classList.toggle('active', x === b));
      const container = b.closest('.split');
      $$('.section', container).forEach((s) => s.classList.toggle('active', s.id === b.dataset.sec));
      if (b.dataset.sec === 'mem-convos') loadConversations();
      if (b.dataset.sec === 'set-tools') loadTools();
      if (b.dataset.sec === 'set-voice') loadDevices();
      if (b.dataset.sec === 'set-ai') loadOllama();
    }));
  }
  wireNav('memory-nav');
  wireNav('settings-nav');

  // =============== ACTIVITY ===============
  function activityRow(a) {
    const status = a.status || 'info';
    let args = '';
    try { args = a.args ? (typeof a.args === 'string' ? a.args : JSON.stringify(a.args)) : ''; } catch { /* ignore */ }
    const detail = [args, a.detail].filter(Boolean).join('  →  ');
    return `<tr data-id="${a.id}"><td>${esc(fmtTime(a.ts))}</td><td>${esc(a.kind)}</td><td class="mono">${esc(a.tool || '')}</td>
      <td><span class="status-pill ${esc(status)}">${esc(status)}</span></td><td class="detail">${esc(detail.slice(0, 1200))}</td></tr>`;
  }
  function renderActivity() {
    const f = $('#activity-filter').value.toLowerCase();
    const rows = f ? activityRows.filter((a) => JSON.stringify(a).toLowerCase().includes(f)) : activityRows;
    $('#activity-body').innerHTML = rows.slice(0, 600).map(activityRow).join('');
  }
  async function loadActivity() {
    activityRows = await J.activity.list(600);
    renderActivity();
  }
  $('#activity-filter').addEventListener('input', renderActivity);
  $('#activity-refresh').onclick = loadActivity;
  J.on('activity', (entry) => {
    const i = activityRows.findIndex((a) => a.id === entry.id);
    if (i >= 0) activityRows[i] = { ...activityRows[i], ...entry };
    else activityRows.unshift(entry);
    if (activityRows.length > 1000) activityRows.length = 1000;
    if (!$('#view-activity').classList.contains('hidden')) renderActivity();
  });

  // =============== MEMORY ===============
  async function loadFacts() {
    const facts = await J.memory.list();
    const box = $('#fact-list');
    if (!facts.length) { box.innerHTML = '<div class="muted">Nothing remembered yet. Tell JARVIS about yourself, or add facts here.</div>'; return; }
    box.innerHTML = facts.map((f) => `
      <div class="fact" data-id="${f.id}">
        <span class="cat">${esc(f.category)}</span>
        <input type="text" value="${esc(f.content)}" />
        <button class="btn small" data-act="save">Save</button>
        <button class="btn small danger" data-act="del">Delete</button>
      </div>`).join('');
  }
  $('#fact-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const row = btn.closest('.fact');
    const id = Number(row.dataset.id);
    if (btn.dataset.act === 'save') { await J.memory.update(id, row.querySelector('input').value); toast('Fact updated.'); }
    if (btn.dataset.act === 'del') { await J.memory.remove(id); loadFacts(); }
  });
  $('#fact-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#fact-text').value.trim();
    if (!text) return;
    await J.memory.add(text, $('#fact-cat').value);
    $('#fact-text').value = '';
    loadFacts();
  });
  async function loadConversations() {
    const convos = await J.memory.conversations();
    const box = $('#convo-list');
    if (!convos.length) { box.innerHTML = '<div class="muted">No conversations yet.</div>'; return; }
    box.innerHTML = convos.map((c) => `
      <div class="card" data-id="${c.id}">
        <div class="row"><strong style="flex:1">${esc(c.title || 'Untitled')}</strong>
          <span class="muted">${esc(fmtTime(c.started_at))} · ${c.messages} msgs</span>
          <button class="btn small" data-act="open">View</button>
          <button class="btn small danger" data-act="del">Delete</button></div>
        <div class="convo-body hidden" style="margin-top:8px"></div>
      </div>`).join('');
  }
  $('#convo-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const card = btn.closest('.card');
    const id = Number(card.dataset.id);
    if (btn.dataset.act === 'del') { await J.memory.removeConversation(id); loadConversations(); return; }
    const body = card.querySelector('.convo-body');
    if (body.classList.toggle('hidden')) return;
    const msgs = await J.memory.conversation(id);
    body.innerHTML = msgs.map((m) => `<div class="msg ${m.role}"><div class="who">${m.role === 'user' ? 'YOU' : 'JARVIS'}</div><div class="bubble">${esc(m.content)}</div></div>`).join('');
  });
  $('#mem-export').onclick = async () => {
    const r = await J.memory.exportToFile();
    $('#mem-export-result').textContent = r.ok ? `Saved to ${r.filePath}` : r.error || '';
  };
  $('#mem-wipe').onclick = async () => {
    const r = await J.memory.wipe();
    $('#mem-wipe-result').textContent = r.ok ? 'Memory wiped.' : r.canceled ? 'Cancelled.' : (r.error || '');
    loadFacts();
  };
  J.on('memory-changed', () => { if (!$('#view-memory').classList.contains('hidden')) loadFacts(); });

  // =============== SETTINGS ===============
  function applyVisibility() {
    $$('[data-show]').forEach((el) => {
      const [path, val] = el.dataset.show.split('=');
      el.classList.toggle('hidden', String(getPath(settings, path)) !== val);
    });
  }
  function fillFields() {
    $$('[data-path]').forEach((el) => {
      const v = getPath(settings, el.dataset.path);
      if (el.type === 'checkbox') el.checked = Boolean(v);
      else el.value = v ?? '';
      if (el._show) el._show();
    });
    $$('[data-secret-status]').forEach((el) => {
      el.textContent = secrets[el.dataset.secretStatus] ? '✓ saved' : 'not set';
      el.className = secrets[el.dataset.secretStatus] ? 'ok-text' : 'muted';
    });
    if (secrets.encryptionAvailable === false) $('#enc-note').textContent = 'Warning: OS encryption is unavailable, keys are only obfuscated on disk.';
    applyVisibility();
  }
  async function loadSettings() {
    const r = await J.getSettings();
    settings = r.settings;
    secrets = r.secrets;
    $('#version-line').textContent = `JARVIS v${r.version} · ${r.platform} · settings file: ${r.settingsFile}`;
    fillFields();
  }
  async function save(path, value) {
    const r = await J.setSettings(patchFor(path, value));
    if (r.error) return toast(r.error, 'error');
    settings = r.settings;
    applyVisibility();
  }
  // Controls apply as you use them: toggles/selects instantly, sliders while dragging,
  // text while typing (short pause). A small "Saved" tick confirms each change.
  const timers = new Map();
  function flash(el) {
    let tick = el.parentElement.querySelector('.saved-tick');
    if (!tick) { tick = document.createElement('span'); tick.className = 'saved-tick'; tick.textContent = '✓ saved'; el.after(tick); }
    tick.classList.remove('show'); void tick.offsetWidth; tick.classList.add('show');
  }
  function commit(el) {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.dataset.type === 'number') v = Number(v);
    if (el.dataset.type === 'bool') v = Boolean(v);
    if (String(getPath(settings, el.dataset.path)) === String(v)) return;
    save(el.dataset.path, v).then(() => flash(el));
    if (el.dataset.path === 'ai.mode' || el.dataset.path === 'ai.local.baseUrl') loadOllama();
  }
  function later(el, ms) {
    clearTimeout(timers.get(el));
    timers.set(el, setTimeout(() => commit(el), ms));
  }
  $$('[data-path]').forEach((el) => {
    if (el.type === 'range') {
      const out = document.createElement('span'); out.className = 'range-val'; el.after(out);
      const show = () => { out.textContent = Number(el.value).toFixed(2).replace(/\.?0+$/, ''); };
      el.addEventListener('input', () => { show(); later(el, 250); });
      el._show = show;
    } else if (el.tagName === 'SELECT' || el.type === 'checkbox') {
      el.addEventListener('change', () => commit(el));
    } else {
      el.addEventListener('input', () => later(el, 600));
      el.addEventListener('change', () => { clearTimeout(timers.get(el)); commit(el); });
    }
  });
  $$('[data-save-secret]').forEach((btn) => btn.addEventListener('click', async () => {
    const name = btn.dataset.saveSecret;
    const input = $(`[data-secret="${name}"]`);
    const r = await J.setSecret(name, input.value.trim());
    if (r.error) return toast(r.error, 'error');
    secrets = r.secrets;
    input.value = '';
    fillFields();
    toast('Key saved (encrypted).');
  }));

  $('#ai-test').onclick = async () => {
    $('#ai-test-result').textContent = 'Testing...';
    const r = await J.testAI();
    $('#ai-test-result').className = r.ok ? 'ok-text' : 'err-text';
    $('#ai-test-result').textContent = r.ok ? `✓ ${r.provider} / ${r.model} replied "${r.reply}" in ${r.ms} ms` : `✕ ${r.error}`;
  };
  $('#hosted-register').onclick = async () => {
    $('#hosted-status').textContent = 'Registering (the server may take ~50 s to wake)...';
    const r = await J.registerHosted();
    $('#hosted-status').className = r.ok ? 'ok-text' : 'err-text';
    $('#hosted-status').textContent = r.ok ? `✓ Registered. Limits: ${JSON.stringify(r.limits || {})}` : `✕ ${r.error}`;
  };

  // ---- Ollama ----
  async function loadOllama() {
    if (!settings || settings.ai.mode !== 'local') return;
    const st = await J.ollama.status();
    const el = $('#ollama-status');
    if (st.running) {
      el.className = 'ok-text';
      el.textContent = `✓ running v${st.version} · ${st.models.length} model(s) installed`;
      $('#ollama-start').classList.add('hidden');
    } else {
      el.className = 'err-text';
      el.textContent = st.installed ? '✕ installed but not running' : '✕ not installed - get it from ollama.com/download';
      $('#ollama-start').classList.toggle('hidden', !st.installed);
    }
    $('#ollama-models').innerHTML = (st.models || []).map((m) => `<option value="${esc(m.name)}">${esc(m.params || '')} ${m.sizeGB} GB</option>`).join('');
    const rec = await J.ollama.recommend();
    const installed = new Set((st.models || []).map((m) => m.name));
    const modelBtn = (name, role) => {
      const has = installed.has(name) || installed.has(`${name}:latest`);
      return `<div class="row" style="margin:4px 0"><span style="width:90px" class="muted">${role}</span><span class="mono" style="flex:1">${esc(name)}</span>
        ${has ? '<span class="ok-text">installed</span>' : `<button class="btn small" data-pull="${esc(name)}" ${st.running ? '' : 'disabled'}>Download</button>`}
        <button class="btn small" data-use="${esc(name)}" data-role="${role}">Use</button></div>`;
    };
    $('#ollama-rec').innerHTML = `
      <div><strong>Recommended for your hardware</strong> <span class="muted">${esc(rec.gpu ? `${rec.gpu.model} · ${rec.vramGB} GB VRAM` : 'no dedicated GPU detected')} · ${rec.ramGB} GB RAM · tier: ${esc(rec.label)}</span></div>
      ${modelBtn(rec.chat, 'agent')}${modelBtn(rec.vision, 'vision')}
      <div class="muted" style="margin-top:6px">Alternatives: ${rec.alt.map(esc).join(', ')}</div>
      ${rec.notes.map((n) => `<div class="muted" style="margin-top:4px">• ${esc(n)}</div>`).join('')}`;
  }
  $('#ollama-rec').addEventListener('click', async (e) => {
    const pull = e.target.closest('[data-pull]');
    const use = e.target.closest('[data-use]');
    if (pull) {
      pull.disabled = true;
      $('#pull-progress').classList.remove('hidden');
      const r = await J.ollama.pull(pull.dataset.pull);
      if (r.error) toast(r.error, 'error');
      loadOllama();
    }
    if (use) {
      await save(use.dataset.role === 'vision' ? 'ai.local.visionModel' : 'ai.local.model', use.dataset.use);
      fillFields();
      toast(`Using ${use.dataset.use} as ${use.dataset.role} model.`);
    }
  });
  J.on('ollama-pull', (p) => {
    $('#pull-status').textContent = `${p.model}: ${p.status}${p.percent != null ? ` ${p.percent}%` : ''}`;
    $('#pull-progress > div').style.width = `${p.percent || 0}%`;
    if (p.status === 'success') setTimeout(() => $('#pull-progress').classList.add('hidden'), 1500);
  });
  $('#ollama-start').onclick = async () => {
    $('#ollama-status').textContent = 'starting...';
    const r = await J.ollama.start();
    if (r.error) toast(r.error, 'error');
    loadOllama();
  };
  $('#ollama-refresh').onclick = loadOllama;

  // ---- Voice ----
  async function loadDevices() {
    const d = await J.voice.devices();
    if (d.error) { $('#voice-status').textContent = d.error; return; }
    // A saved device that is unplugged stays visible (marked) instead of silently showing "System default".
    const opts = (list, current) => ['<option value="">System default</option>']
      .concat(list.map((x) => `<option value="${esc(x.name)}" ${current === x.name ? 'selected' : ''}>${esc(x.name)}${x.default ? ' (default)' : ''}</option>`))
      .concat(current && !list.some((x) => x.name === current) ? [`<option value="${esc(current)}" selected>${esc(current)} (not connected - using default)</option>`] : []).join('');
    $('#input-device').innerHTML = opts(d.inputs, settings.voice.inputDevice);
    $('#output-device').innerHTML = opts(d.outputs, settings.voice.outputDevice);
    const st = await J.voice.status();
    $('#voice-status').textContent = st.ready ? `online · ${JSON.stringify(st.info)}` : `offline (${st.status})`;
  }
  $('#input-device').onchange = async (e) => { await save('voice.inputDevice', e.target.value || null); toast('Microphone switched. Say "Hey Jarvis" to try it, or press Test mic.'); };
  $('#input-device').addEventListener('pointerenter', loadDevices); // picks up newly plugged-in mics before the list opens
  $('#output-device').onchange = (e) => save('voice.outputDevice', e.target.value || null);
  $('#mic-test').onclick = async () => {
    $('#mic-result').textContent = 'Speak now for 3 seconds...';
    const off = J.on('level', ({ level }) => { $('#mic-meter').style.width = `${Math.min(100, level * 140)}%`; });
    const r = await J.voice.testMic(3);
    off();
    $('#mic-meter').style.width = '0';
    if (r.error) { $('#mic-result').className = 'err-text'; $('#mic-result').textContent = r.error; return; }
    $('#mic-result').className = r.ok ? 'ok-text' : 'err-text';
    $('#mic-result').textContent = r.ok ? `✓ ${r.device} is picking you up (peak ${r.peak})` : `✕ Very quiet on ${r.device} (peak ${r.peak}). Check the device or Windows microphone privacy settings.`;
  };
  $('#tts-test').onclick = async () => {
    const r = await J.voice.testTts(`Good day, ${settings.user.address}. All systems are online and at your disposal.`);
    if (r.error) toast(r.error, 'error');
  };
  const phoneTest = async (fn, okText) => {
    $('#phone-result').className = 'muted';
    $('#phone-result').textContent = 'Sending...';
    const r = await fn();
    $('#phone-result').className = r.error ? 'err-text' : 'ok-text';
    $('#phone-result').textContent = r.error ? '✕ ' + r.error : '✓ ' + okText;
  };
  $('#phone-test-msg').onclick = () => phoneTest(J.phone.testMessage, 'Sent - check WhatsApp');
  $('#phone-test-call').onclick = () => phoneTest(J.phone.testCall, 'Calling your phone now');
  const tgShow = (text, cls) => { $('#tg-result').className = cls || 'muted'; $('#tg-result').textContent = text; };
  $('#tg-pair').onclick = async () => {
    tgShow('Contacting Telegram...');
    const r = await J.telegram.pair();
    if (r.error) return tgShow('✕ ' + r.error, 'err-text');
    tgShow(`Send ${r.code} to @${r.bot} in Telegram (valid 10 minutes)`, 'ok-text');
  };
  J.on('telegram-paired', () => tgShow('✓ Paired with your phone', 'ok-text'));
  $('#tg-test').onclick = async () => {
    tgShow('Sending...');
    const r = await J.telegram.test();
    tgShow(r.error ? '✕ ' + r.error : '✓ Sent a message and a voice note - check Telegram', r.error ? 'err-text' : 'ok-text');
  };
  $('#cloud-check').onclick = async () => {
    $('#cloud-result').className = 'muted'; $('#cloud-result').textContent = 'Checking...';
    const r = await J.telegram.cloudCheck();
    $('#cloud-result').className = r.error ? 'err-text' : 'ok-text';
    $('#cloud-result').textContent = r.error ? '✕ ' + r.error : '✓ Linked. Cloud JARVIS takes over Telegram when this PC is off.';
  };
  $('#tg-unpair').onclick = async () => { await J.telegram.unpair(); tgShow('Unpaired. Press Pair my phone to link again.'); };
  window.Panels = window.Panels || {};
  window.Panels.voiceStatus = (d) => {
    const el = $('#voice-status');
    if (el) el.textContent = Object.entries(d).map(([k, v]) => `${k}: ${v}`).join(' · ');
  };

  // ---- System / tools ----
  $('#check-updates').onclick = async () => {
    $('#sys-result').textContent = 'Checking for updates...';
    const r = await J.app.checkUpdates();
    $('#sys-result').textContent = r.ok ? (r.version ? `Newest version: v${r.version}` : 'Checked.') : r.message || r.error;
  };
  $('#open-settings-file').onclick = () => J.openSettingsFile();
  async function loadTools() {
    const r = await J.tools.list();
    $('#tools-errors').textContent = (r.errors || []).join('\n');
    $('#tools-body').innerHTML = r.tools.map((t) => `<tr><td class="mono">${esc(t.name)}</td><td>${esc(t.source)}</td><td>${t.guarded ? '⚠ yes' : ''}</td><td class="detail">${esc(t.description)}</td></tr>`).join('');
  }
  $('#tools-reload').onclick = async () => { await J.tools.reload(); loadTools(); toast('Tools reloaded.'); };
  $('#tools-folder').onclick = () => J.tools.openFolder();

  // =============== view switching ===============
  window.Panels.onShow = (view) => {
    if (view === 'activity') loadActivity();
    if (view === 'memory') loadFacts();
    if (view === 'settings') loadSettings().then(loadOllama);
  };
  J.on('settings-changed', (s) => { settings = s; });
  loadSettings();
})();
