'use strict';
// Ollama integration: detection, model listing, VRAM-based recommendations and model pulls.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

function ollamaExecutable() {
  const candidates = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'), 'C:\\Program Files\\Ollama\\ollama.exe']
    : ['/usr/local/bin/ollama', '/opt/homebrew/bin/ollama', '/usr/bin/ollama', '/Applications/Ollama.app/Contents/Resources/ollama'];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function getJson(url, timeoutMs = 2500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** { running, installed, version, models[], exe } */
async function status(baseUrl) {
  const exe = ollamaExecutable();
  try {
    const v = await getJson(`${baseUrl}/api/version`);
    const tags = await getJson(`${baseUrl}/api/tags`);
    return {
      running: true,
      installed: true,
      version: v.version,
      exe,
      models: (tags.models || []).map((m) => ({ name: m.name, sizeGB: +(m.size / 1024 ** 3).toFixed(1), family: m.details?.family, params: m.details?.parameter_size })),
    };
  } catch {
    return { running: false, installed: Boolean(exe), exe, models: [] };
  }
}

/** Start `ollama serve` if installed but not running. */
async function start(baseUrl) {
  const exe = ollamaExecutable();
  if (!exe) throw new Error('Ollama is not installed. Get it from https://ollama.com/download');
  spawn(exe, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const s = await status(baseUrl);
    if (s.running) return s;
  }
  throw new Error('Ollama did not start within 10 seconds.');
}

/**
 * Recommend models by available VRAM. Agent models need reliable tool calling;
 * vision models need image input. Ollama swaps models in and out of VRAM as needed.
 */
function recommend(vramMB, ramGB = os.totalmem() / 1024 ** 3) {
  const vram = (vramMB || 0) / 1024;
  const tiers = [
    { min: 24, label: '24 GB+ VRAM', chat: 'qwen2.5:32b', vision: 'qwen2.5vl:32b', alt: ['qwen3:32b', 'mistral-small3.2:24b'] },
    { min: 16, label: '16-23 GB VRAM', chat: 'qwen2.5:14b', vision: 'qwen2.5vl:7b', alt: ['qwen3:14b', 'mistral-small3.2:24b'] },
    { min: 10, label: '10-15 GB VRAM', chat: 'qwen2.5:14b', vision: 'qwen2.5vl:7b', alt: ['qwen3:14b', 'llama3.1:8b'] },
    { min: 6, label: '6-9 GB VRAM', chat: 'qwen2.5:7b', vision: 'qwen2.5vl:7b', alt: ['qwen3:8b', 'llama3.1:8b'] },
    { min: 3.5, label: '4-5 GB VRAM', chat: 'qwen2.5:3b', vision: 'qwen2.5vl:3b', alt: ['llama3.2:3b', 'qwen3:4b'] },
    { min: 0, label: 'No dedicated GPU (CPU only)', chat: 'qwen2.5:3b', vision: 'qwen2.5vl:3b', alt: ['llama3.2:3b'] },
  ];
  const tier = tiers.find((t) => vram >= t.min);
  const notes = [];
  if (vram < 6) notes.push('Local models will be slow on this machine. For snappy responses consider "Bring your own key" with Groq (free tier).');
  if (ramGB < 12) notes.push(`Only ${ramGB.toFixed(0)} GB system RAM detected - stick to the smallest models.`);
  return { vramGB: +vram.toFixed(1), ramGB: +ramGB.toFixed(1), ...tier, notes };
}

/** Pull a model, streaming progress to onProgress({status, percent}). */
async function pull(baseUrl, model, onProgress = () => {}, signal) {
  const res = await fetch(`${baseUrl}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Pull failed: HTTP ${res.status}`);
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const j = JSON.parse(line);
        if (j.error) throw new Error(j.error);
        const percent = j.total ? Math.round((j.completed / j.total) * 100) : null;
        onProgress({ model, status: j.status, percent });
      } catch (err) {
        if (err.message && !/Unexpected/.test(err.message)) throw err;
      }
    }
  }
  onProgress({ model, status: 'success', percent: 100 });
}

module.exports = { status, start, recommend, pull, ollamaExecutable };
