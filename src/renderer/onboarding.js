'use strict';
// First-run onboarding: AI mode, mic test, voice, permissions.
(function () {
  const J = window.jarvis;
  const reactor = new window.ArcReactor($('#ob-reactor'));
  const pages = $$('.ob-page');
  const LAST = pages.length - 1;
  let step = 0;
  let platform = 'win32';
  const patch = { ai: {}, voice: { tts: {} }, user: {}, system: {} };

  $('#ob-steps').innerHTML = pages.map(() => '<div></div>').join('');

  function show(n) {
    step = Math.max(0, Math.min(LAST, n));
    pages.forEach((p) => p.classList.toggle('hidden', Number(p.dataset.step) !== step));
    $$('#ob-steps div').forEach((d, i) => d.classList.toggle('on', i <= step));
    $('#ob-back').style.visibility = step === 0 ? 'hidden' : 'visible';
    $('#ob-next').textContent = step === 0 ? 'Begin' : step === LAST ? 'Engage' : 'Next';
    reactor.setState(step === 2 ? 'listening' : 'idle');
    if (step === 1) selectMode(patch.ai.mode || 'local');
    if (step === 2) loadMics();
  }

  $('#ob-back').onclick = () => show(step - 1);
  $('#ob-next').onclick = async () => {
    if (step === 3) collectVoice();
    if (step < LAST) return show(step + 1);
    patch.system.launchOnStartup = $('#ob-startup').checked;
    await J.app.finishOnboarding(patch);
  };
  $('#ob-close').onclick = () => J.app.finishOnboarding(patch);

  // ---------- AI ----------
  async function selectMode(mode) {
    patch.ai.mode = mode;
    await J.setSettings({ ai: { mode } });
    $$('#mode-choices .choice').forEach((c) => c.classList.toggle('selected', c.dataset.mode === mode));
    $('#ob-local').classList.toggle('hidden', mode !== 'local');
    $('#ob-byok').classList.toggle('hidden', mode !== 'byok');
    $('#ob-hosted').classList.toggle('hidden', mode !== 'hosted');
    if (mode === 'local') loadOllama();
  }
  $$('#mode-choices .choice').forEach((c) => c.addEventListener('click', () => selectMode(c.dataset.mode)));

  async function loadOllama() {
    const st = await J.ollama.status();
    const rec = await J.ollama.recommend();
    const el = $('#ob-ollama-status');
    if (st.running) { el.className = 'ok-text'; el.textContent = `✓ Ollama is running (${st.models.length} models installed).`; }
    else if (st.installed) {
      el.className = 'err-text';
      el.innerHTML = 'Ollama is installed but not running. <button class="btn small" id="ob-ollama-start">Start it</button>';
      $('#ob-ollama-start').onclick = async () => { el.textContent = 'Starting...'; await J.ollama.start(); loadOllama(); };
    } else {
      el.className = 'err-text';
      el.textContent = 'Ollama is not installed. Download it from https://ollama.com/download, install, then come back - or choose "Your own key" for now.';
    }
    const installed = new Set(st.models.map((m) => m.name));
    const line = (name, role) => `<div class="row" style="margin:4px 0"><span class="muted" style="width:70px">${role}</span><span class="mono" style="flex:1">${esc(name)}</span>
      ${installed.has(name) ? '<span class="ok-text">installed</span>' : `<button class="btn small" data-pull="${esc(name)}" data-role="${role}" ${st.running ? '' : 'disabled'}>Download</button>`}</div>`;
    $('#ob-ollama-rec').innerHTML = `<div><b>Recommended for ${esc(rec.gpu ? `${rec.gpu.model} (${rec.vramGB} GB VRAM)` : 'CPU only')}</b></div>
      ${line(rec.chat, 'agent')}${line(rec.vision, 'vision')}${rec.notes.map((n) => `<div class="muted">• ${esc(n)}</div>`).join('')}`;
    await J.setSettings({ ai: { local: { model: rec.chat, visionModel: rec.vision } } });
  }
  $('#ob-ollama-rec').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-pull]');
    if (!b) return;
    b.disabled = true;
    $('#ob-pull-progress').classList.remove('hidden');
    const r = await J.ollama.pull(b.dataset.pull);
    if (r.error) toast(r.error, 'error');
    loadOllama();
  });
  J.on('ollama-pull', (p) => {
    $('#ob-pull-status').textContent = `${p.model}: ${p.status}${p.percent != null ? ` ${p.percent}%` : ''}`;
    $('#ob-pull-progress > div').style.width = `${p.percent || 0}%`;
  });

  $('#ob-key-save').onclick = async () => {
    const provider = $('#ob-provider').value;
    const name = { groq: 'groqKey', gemini: 'geminiKey', openrouter: 'openrouterKey' }[provider];
    await J.setSettings({ ai: { byokProvider: provider } });
    const r = await J.setSecret(name, $('#ob-key').value.trim());
    $('#ob-key').value = '';
    $('#ob-key-status').className = r.error ? 'err-text' : 'ok-text';
    $('#ob-key-status').textContent = r.error || '✓ Key saved and encrypted on this computer.';
  };
  $('#ob-hosted-save').onclick = async () => {
    await J.setSettings({ ai: { hosted: { baseUrl: $('#ob-hosted-url').value.trim(), accessCode: $('#ob-hosted-code').value.trim() } } });
    $('#ob-hosted-status').textContent = 'Connecting (a sleeping server can take ~50 s)...';
    const r = await J.registerHosted();
    $('#ob-hosted-status').className = r.ok ? 'ok-text' : 'err-text';
    $('#ob-hosted-status').textContent = r.ok ? '✓ Connected.' : `✕ ${r.error}`;
  };
  $('#ob-test').onclick = async () => {
    $('#ob-test-result').textContent = 'Testing...';
    reactor.setState('thinking');
    const r = await J.testAI();
    reactor.setState('idle');
    $('#ob-test-result').className = r.ok ? 'ok-text' : 'err-text';
    $('#ob-test-result').textContent = r.ok ? `✓ ${r.provider} answered in ${r.ms} ms` : `✕ ${r.error}`;
  };

  // ---------- mic ----------
  async function loadMics() {
    const d = await J.voice.devices();
    if (d.error) {
      $('#ob-mic').innerHTML = '<option value="">Voice engine not ready</option>';
      return;
    }
    $('#ob-mic').innerHTML = ['<option value="">System default</option>'].concat(d.inputs.map((x) => `<option value="${esc(x.name)}">${esc(x.name)}${x.default ? ' (default)' : ''}</option>`)).join('');
  }
  $('#ob-mic').onchange = (e) => J.setSettings({ voice: { inputDevice: e.target.value || null } });
  J.on('level', ({ level }) => {
    reactor.setLevel(level);
    if (step === 2) $('#ob-meter').style.width = `${Math.min(100, level * 140)}%`;
  });
  $('#ob-mic-test').onclick = async () => {
    $('#ob-mic-result').textContent = 'Listening for 3 seconds - say "Hello Jarvis"...';
    const r = await J.voice.testMic(3);
    if (r.error) { $('#ob-mic-result').className = 'err-text'; $('#ob-mic-result').textContent = r.error; return; }
    $('#ob-mic-result').className = r.ok ? 'ok-text' : 'err-text';
    $('#ob-mic-result').textContent = r.ok ? `✓ Loud and clear on ${r.device}.` : `✕ I can barely hear you on ${r.device}. Check the device, its volume, and Windows microphone privacy settings (next step).`;
  };

  // ---------- voice ----------
  $('#ob-voice').onchange = () => $('#ob-eleven').classList.toggle('hidden', !$('#ob-voice').value.startsWith('elevenlabs'));
  $('#ob-eleven-save').onclick = async () => { await J.setSecret('elevenlabsKey', $('#ob-eleven-key').value.trim()); $('#ob-eleven-key').value = ''; toast('Key saved.'); };
  function collectVoice() {
    const [engine, voice] = $('#ob-voice').value.split(':');
    patch.voice.tts.engine = engine;
    if (engine === 'piper') patch.voice.tts.piperVoice = voice;
    if (engine === 'kokoro') patch.voice.tts.kokoroVoice = voice;
    patch.user.address = $('#ob-address').value;
    patch.user.name = $('#ob-name').value.trim();
  }
  $('#ob-tts-test').onclick = async () => {
    collectVoice();
    await J.setSettings({ voice: patch.voice, user: patch.user });
    setTimeout(async () => {
      const r = await J.voice.testTts(`Good day, ${patch.user.address}. It is a pleasure to make your acquaintance.`);
      if (r.error) toast(r.error, 'error');
    }, 600);
  };

  // ---------- permissions ----------
  $$('[data-privacy]').forEach((b) => b.addEventListener('click', () => J.app.openPrivacySettings(b.dataset.privacy)));

  (async () => {
    const info = await J.app.info();
    platform = info.platform;
    $('#ob-perm-mac').classList.toggle('hidden', platform !== 'darwin');
    $('#ob-perm-win').classList.toggle('hidden', platform === 'darwin');
    show(0);
  })();
})();
