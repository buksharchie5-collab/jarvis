# J.A.R.V.I.S. — desktop AI assistant

A voice-driven assistant for Windows (macOS optional) that can see your screen and control your computer.
It has a holographic HUD, offline wake word and speech, a local or cloud LLM agent with tool calling,
long-term memory, and safety controls that stay on no matter what the model decides.

---

## Download

Get the latest version from the **Releases** page (right-hand side of this repo):

| System | File | Notes |
|---|---|---|
| Windows 10/11 | `JARVIS-Setup-x.y.z.exe` | Updates itself. |
| macOS (Apple Silicon) | `JARVIS-x.y.z-mac-arm64.dmg` | Not code-signed: the first time, right-click the app > **Open**. Allow Microphone, Accessibility and Screen Recording when asked. |
| Fedora / RHEL | `JARVIS-x.y.z.x86_64.rpm` | `sudo dnf install ./JARVIS-*.rpm` |
| Other Linux | `JARVIS-x.y.z.AppImage` | `chmod +x` then run. |

Installed copies check for updates every hour and show **Updating to the newest version...** with **Update now / Later**. You can also use Settings > System > **Check for updates**.

## 1. Architecture

### Why Electron + a Python sidecar?

| Concern | Best ecosystem | Where it lives |
|---|---|---|
| HUD, tray, global hotkeys, installer, auto-update | Electron / Node | `src/main`, `src/renderer` |
| Agent loop, LLM providers, tools, memory (SQLite) | Node | `src/main` |
| Wake word (openWakeWord), STT (faster-whisper), TTS (Piper/Kokoro) | **Python only** | `python/sidecar` |
| Mouse/keyboard (pyautogui + failsafe), screenshots (mss), UI Automation (pywinauto) | **Python** (much more mature than Node equivalents) | `python/sidecar` |

The voice and computer-control libraries only exist in Python, or are far better there. Everything
user-facing and all decisions stay in Node. The two halves talk over **newline-delimited JSON-RPC on
stdin/stdout**. No network port is opened, so nothing else on the machine can drive the sidecar.

The sidecar is frozen with PyInstaller and shipped inside the installer, so **end users do not need Python**.

### How the pieces talk

```
 ┌──────────── Renderer (sandboxed, contextIsolation) ─────────────┐
 │  hud.html · mini.html · onboarding.html   (no Node access)      │
 └───────────────▲──────────────────────────────┬──────────────────┘
                 │ events (state, transcript,   │ invoke (chat:send, agent:stop,
                 │ plan, activity, stats...)    │ confirm:reply, settings...)
 ┌───────────────┴──────── preload.js (whitelisted bridge) ────────▼┐
 │                        MAIN PROCESS (Node)                       │
 │  assistant.js ── conductor: voice/text → agent → speech          │
 │  agent/agent.js ── plan → tool calls → observe → repeat          │
 │  tools/*.js ── auto-loaded, drop-in tools                        │
 │  safety.js ── kill switch, confirmation gate, typing guards      │
 │  llm/ ── one OpenAI-compatible client: Ollama/Groq/Gemini/       │
 │          OpenRouter/hosted, plus prompted tool-call fallback     │
 │  db.js ── SQLite: facts, conversations (FTS5), activity, notes   │
 │  services/ ── app index, Steam library, stats, scheduler, clip   │
 └──────────────▲───────────────────────────────┬───────────────────┘
                │ events: wake, transcript,     │ requests: input.click, screen.capture,
                │ level, tts_start/end, failsafe│ uia.find, tts.speak, stop_all ...
 ┌──────────────┴───── Python sidecar (stdio JSON-RPC) ─▼────────────┐
 │  voice.py: mic → openWakeWord → webrtcvad → faster-whisper        │
 │  tts.py: Piper / Kokoro / ElevenLabs, interruptible playback      │
 │  control.py: pyautogui (FAILSAFE) + corner watcher + abort        │
 │  screen.py: mss screenshots + labelled grid overlay               │
 │  uia.py: Windows UI Automation (find buttons by name)             │
 │  windows_ctl.py, system_ctl.py: windows, volume, brightness       │
 └───────────────────────────────────────────────────────────────────┘
                 Hosted mode only:  main ──HTTPS──▶ backend/ (Render) ──▶ Groq/Gemini/OpenRouter
```

### Direct first, vision last

Every computer-control task goes down this ladder and stops at the first step that works:

1. **Direct APIs.** Start Menu/Store app index, `steam://rungameid/…` from Steam's own library files,
   `spotify:collection:tracks` deep links, media keys, Windows audio APIs, `ms-settings:` URIs.
2. **UI Automation.** Read the accessibility tree of the active window and click the element whose name
   matches ("Play", "Library"). This is exact and needs no model.
3. **Vision, coarse to fine.** Take a screenshot with a labelled grid, ask the vision model which cell
   holds the target, zoom into that 3×3 area with a finer grid, ask again, then click. This two-pass
   approach works well even with small local vision models. Models that output coordinates directly
   (Qwen-VL, Gemini) can use "Direct coordinates" mode instead.

### Folder structure

```
JARVIS/
├─ package.json · electron-builder.yml · render.yaml · README.md
├─ config/default-settings.json        defaults (user copy: %APPDATA%\JARVIS\settings.json)
├─ build/                              icon.png, icon.ico, mac entitlements
├─ scripts/  make-icon.js · check.js   icon generator, offline self-test
├─ src/main/
│  ├─ main.js            boots and wires everything
│  ├─ preload.js         the only renderer↔main bridge
│  ├─ ipc.js · windows.js · updater.js · paths.js
│  ├─ settings.js        JSON settings + safeStorage-encrypted secrets
│  ├─ db.js · activity.js
│  ├─ safety.js          kill switch, confirmations, guards
│  ├─ sidecar.js         Python process bridge
│  ├─ assistant.js       voice/text → agent → speech state machine
│  ├─ agent/  agent.js · prompt.js
│  ├─ llm/    client.js · providers.js · ollama.js
│  ├─ services/ appIndex.js · steam.js · stats.js · scheduler.js · clipboard.js
│  └─ tools/  index.js (loader) · _TEMPLATE.js · README.md
│             apps · input · vision · media · files · system · web · terminal
│             productivity · memory · planning
├─ src/renderer/  hud.html/js · panels.js · mini.html/js · onboarding.html/js
│                 reactor.js (arc reactor canvas) · common.js · styles.css
├─ python/
│  ├─ jarvis_sidecar.py  entry + RPC dispatcher
│  ├─ sidecar/  rpc · voice · wake · stt · tts · models · control · screen · uia · windows_ctl · system_ctl
│  ├─ requirements*.txt · setup-venv.ps1 · build-sidecar.ps1 · build-sidecar.sh
├─ backend/  server.js · package.json · .env.example
└─ .github/workflows/release.yml       tag → installer → GitHub Release → auto-update
```

---

## 2. Dev setup from a clean Windows PC

1. **Install the tools** (accept the defaults unless noted):
   - **Node.js 22 LTS**: https://nodejs.org
   - **Python 3.11 (64-bit)**: https://www.python.org/downloads/. Tick **"Add python.exe to PATH"**.
     Avoid the Microsoft Store version.
   - **Git**: https://git-scm.com
   - *(Local AI)* **Ollama**: https://ollama.com/download
   - *(Only if `npm install` fails building better-sqlite3)* **Visual Studio Build Tools** with
     "Desktop development with C++".
2. **Install the app dependencies.** From the `JARVIS` folder:
   ```powershell
   npm install
   ```
3. **Set up the Python sidecar.** CPU is fine. Add `:cuda` if you have an NVIDIA GPU for faster speech recognition:
   ```powershell
   npm run sidecar:setup
   ```
   ```powershell
   npm run sidecar:setup:cuda
   ```
   Optional higher-quality Kokoro voice (about 2 GB, pulls in PyTorch):
   ```powershell
   powershell -ExecutionPolicy Bypass -File python/setup-venv.ps1 -Kokoro
   ```
4. **Run it**:
   ```powershell
   npm run dev
   ```
   The onboarding window opens: pick an AI mode, test your mic, pick a voice. On first start the sidecar
   downloads the wake-word models (~5 MB), the Piper voice (~60 MB) and the Whisper model (~480 MB for
   `small.en`). Text chat works while those download.
5. **Self-test** (no GPU or mic needed):
   ```powershell
   npm run check
   ```
   ```powershell
   npm run smoke
   ```
   `check` syntax-checks everything, loads every tool and unit-tests the safety guards. `smoke` launches
   the real app with throwaway data, screenshots each window and quits.

Tip: set `JARVIS_USER_DATA` to a folder to run a dev copy with separate settings and memory.

### Local AI with Ollama
Settings › AI › Local shows your GPU and VRAM and recommends a model pair. Click **Download**, then **Use**.

| VRAM | Agent model | Vision model |
|---|---|---|
| 24 GB+ | qwen2.5:32b | qwen2.5vl:32b |
| 10–23 GB | qwen2.5:14b | qwen2.5vl:7b |
| 6–9 GB | qwen2.5:7b | qwen2.5vl:7b |
| < 6 GB / CPU | qwen2.5:3b | qwen2.5vl:3b (slow, so consider Groq) |

Models without native tool support still work: JARVIS switches to prompted `<tool_call>` mode on its own.

---

## 3. Build the installer

```powershell
npm run dist
```
This generates the icons, freezes the sidecar to `python/dist/jarvis-sidecar/`, then runs electron-builder.
The installer is written to **`release/JARVIS-Setup-<version>.exe`**. It installs per-user without admin
rights and adds Start Menu and desktop shortcuts.

- To try the UI without voice/control, build with `npm run dist:nosidecar`.
- Expect an installer of about 250 MB (CPU) or 1 GB+ with the CUDA libraries.

### Auto-updates via GitHub Releases
1. In `package.json` and `electron-builder.yml`, replace `YOUR_GITHUB_USER` / `jarvis` with your repo.
2. Bump `version` in `package.json`, commit, then tag and push:
   ```powershell
   git tag v1.0.1
   ```
   ```powershell
   git push --tags
   ```
3. `.github/workflows/release.yml` builds on `windows-latest` and publishes the release. Installed copies
   check on launch and every 6 hours. Updates download in the background and install when the app quits.

To publish from your own machine instead, set `$env:GH_TOKEN` (a token with `repo` scope), then run `npm run release`.

### macOS (optional)
Run `npm run dist:mac` on a Mac. It builds the sidecar with `build-sidecar.sh`, then a DMG. JARVIS needs three
permissions in **System Settings › Privacy & Security**, for both *JARVIS* and *jarvis-sidecar*:
- **Accessibility**: mouse and keyboard control (pyautogui). Without it clicks silently do nothing.
- **Screen Recording**: screenshots for vision. Without it you get black or wallpaper-only images.
- **Microphone**: the wake word and speech.

Restart JARVIS after granting them. The onboarding has buttons that open each pane. To distribute outside
your own Mac you need an Apple Developer ID to sign and notarise (`CSC_LINK`, `APPLE_ID`, etc. for
electron-builder). macOS has no UI Automation equivalent here, so clicking falls back to vision; media keys
control Spotify through AppleScript.

---

## 4. Deploy the hosted backend to Render

The backend is an OpenAI-compatible proxy. Your provider keys stay in Render environment variables. Each
installed copy registers once and gets a signed token. Limits apply **per token** (requests per minute and
per day), with a per-IP registration cap and a global daily cap, so random users can't drain your quota.
Clients can't choose models, and `max_tokens` is capped.

1. Push this folder to GitHub.
2. In Render: **New › Blueprint**, pick the repo. Render reads `render.yaml`.
3. When prompted, fill in at least one of `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`.
   `JWT_SECRET` is generated for you. **Set `ACCESS_CODE`** if you don't want strangers registering.
4. Deploy, then open `https://<your-app>.onrender.com/health`. It should show `{"ok":true,...}`.
5. In JARVIS: Settings › AI › **JARVIS Cloud**, paste the URL (and access code), then **Register this device**.

Tune `RPM_PER_USER`, `DAILY_REQUESTS_PER_USER`, `GLOBAL_DAILY_CAP` and `MAX_TOKENS_CAP` in the Render
dashboard. To revoke someone, add their token subject (shown in logs) to `BANNED_USERS`. The free plan
sleeps when idle, so the first request after a nap takes ~50 s. Limits are in memory: they reset on
redeploy and apply per instance. Use Redis if you scale past one instance.

Local test:
```powershell
cd backend; copy .env.example .env; npm install; npm run dev
```

---

## 5. Things to try

| Say / type | What happens |
|---|---|
| "Open Spotify and play my liked songs" | `spotify:` deep link → focus → UIA "Play" button → vision fallback |
| "Launch Rocket League" | Reads Steam's library files → `steam://rungameid/252950` |
| "Open Steam and launch Rocket League" | Same as above, skipping the Steam UI entirely |
| "Switch to Chrome" / "Minimise Discord" | Window control |
| "Turn the volume down to 30" / "Mute" | Windows Core Audio |
| "Dim the screen to 40 percent" | Brightness (laptops / DDC monitors) |
| "Next track" | Media key |
| "How's my GPU doing?" | Live CPU/GPU/VRAM/temps |
| "Find my CV in Documents" | File search |
| "Tidy my Downloads folder" | Shows a plan, **asks**, then sorts into Images/Documents/… |
| "Delete old-report.pdf from the Desktop" | **Asks**, then sends it to the Recycle Bin |
| "What's on my screen?" | Screenshot → vision model |
| "Click the Settings cog" | UIA → two-pass vision grid → click |
| "Search the web for the best pizza near me" | Opens the browser |
| "Summarise https://example.com/article" | Fetches and summarises |
| "Run ipconfig" | Shows the exact command, **asks**, runs it, reads the result |
| "Set a 10 minute timer for the pasta" | Timer + spoken alert |
| "Remind me at 5pm to call Mum" | Persistent reminder |
| "Remember that I support Arsenal" | Saved to memory, used in future chats |
| "What did we talk about yesterday?" | Full-text search over past conversations |
| "Show my clipboard history" | Clipboard history (passwords never stored) |
| "Shut down the computer" | **Asks**, 10-second countdown ("cancel shutdown" aborts) |
| "Stop" / Ctrl+Alt+J / STOP button | Everything halts instantly |

---

## 6. Safety model

These rules live in code (`safety.js`, `tools/index.js`, `python/sidecar/control.py`), not in the prompt,
so the model can't talk its way around them.

- **Kill switch.** **Ctrl+Alt+J** (fixed), the STOP button, the tray STOP item, or saying "stop" all trip one
  `AbortController`. That cancels in-flight LLM requests, tool calls, terminal processes and pending
  confirmations, stops speech, and releases held keys and mouse buttons in the sidecar.
- **Failsafe.** pyautogui `FAILSAFE` is on, and a watcher thread also aborts if you push the mouse into a
  corner *between* actions while JARVIS is driving.
- **Confirmation gate.** Tools declare `confirm`. Deleting, power actions, terminal commands, force-quit,
  bulk file moves, deleting memories and notes are always gated, and so is clicking anything that looks
  like buy/send/post/delete/submit or pressing Enter in a chat or checkout. Only an explicit button press
  or a **clear** spoken yes ("yes", "go ahead", "do it"…) approves. Silence, mumbling, "yes but…",
  any negative word, or the timeout all count as **no**.
- **No secrets.** Typing is refused for password fields (checked through UI Automation), card numbers
  (Luhn check) and password-like strings. Clipboard history skips them too. API keys are encrypted with
  DPAPI/Keychain and never reach the renderer.
- **Prompt-injection hygiene.** Screen text and web pages are labelled as untrusted data.
- **Audit trail.** Every request, tool call, confirmation and kill is written to SQLite and shown live in the
  **Activity** tab.

---

## 7. Adding tools

Drop a `.js` file in `src/main/tools/`, or after installing in `%APPDATA%\JARVIS\tools\`, then click
**Settings › Tools › Reload tools**. Start from `src/main/tools/_TEMPLATE.js`. `src/main/tools/README.md`
documents the `ctx` object. Anything destructive must declare `confirm`.

---

## 8. Troubleshooting

**Mic not detected / JARVIS never hears me**
- Windows Settings › Privacy & security › Microphone: turn on *Microphone access* and *Let desktop apps access your microphone*.
- Settings › Voice: pick the device explicitly and press **Test mic**. The bar should move when you talk.
- Check that the "CONTROL" chip in the title bar is green. If it's red, the sidecar isn't running (see below).
- If the wake word triggers too rarely or too often, adjust the threshold. Push-to-talk (Ctrl+Alt+Space) always works.
- Bluetooth headsets in "hands-free" mode give 8 kHz audio. Prefer a wired or USB mic.

**"CONTROL OFFLINE" / sidecar keeps restarting**
- Dev: run `npm run sidecar:setup` again and read the import check at the end. Run
  `python\.venv\Scripts\python.exe python\jarvis_sidecar.py` by hand to see the traceback.
- Installed: check that antivirus hasn't quarantined `resources\sidecar\jarvis-sidecar.exe`.

**CUDA not working (speech recognition on CPU)**
- Settings › Voice status shows `stt: ... on cpu`. Install the GPU wheels with `npm run sidecar:setup:cuda`.
- faster-whisper (CTranslate2 4.x) needs CUDA 12 + cuDNN 9. The pip wheels ship those DLLs, but your NVIDIA
  driver must be **≥ 525**. Update it from nvidia.com.
- `cublas64_12.dll not found`: the wheels didn't install. Re-run the CUDA setup.
- AMD/Intel GPUs: use CPU (`small.en` or `base.en` is plenty), or switch STT to Groq in Settings › Voice.

**Ollama not running**
- Settings › AI › Local shows the status and a **Start Ollama** button. Or launch Ollama from the Start Menu
  (it sits in the tray).
- Check http://127.0.0.1:11434 in a browser. It should say "Ollama is running".
- "model not found": click **Download** next to the recommended model, or run `ollama pull qwen2.5:7b`.
- Very slow replies: the model doesn't fit in VRAM. Pick a smaller tier or use Groq.
- "does not support tools": harmless. JARVIS switches to prompted tool calling automatically.

**Windows SmartScreen: "Windows protected your PC"**
- The installer isn't code-signed, so SmartScreen warns. Click **More info › Run anyway**.
- To remove the warning for everyone, sign the installer with a code-signing certificate (set `CSC_LINK`
  and `CSC_KEY_PASSWORD` before `npm run dist`). EV certificates get immediate SmartScreen reputation;
  standard ones build it up over time.

**Kill switch hotkey does nothing**
- Another app has registered Ctrl+Alt+J. The Activity log will say so. Close that app or use the STOP button or tray.

**Clicks land in the wrong place**
- Display scaling is handled (the sidecar is per-monitor DPI aware). Vision clicking only targets the
  **primary** monitor, so move the app there. Try switching Settings › AI › Vision click strategy.

**`npm install` fails on better-sqlite3**
- Install Visual Studio Build Tools (C++ workload) and Python, then run `npm install` again.

**"Electron failed to install correctly" / `npm run dev` does nothing**
- Newer npm versions skip dependency install scripts until you approve them (`npm warn install-scripts …`).
  Approve them with `npm install-scripts approve electron better-sqlite3`, then run `npm install` again.
- If `node_modules\electron\dist` contains only a `locales` folder, Electron's unzip step failed (seen
  with Node 26). Extract `%LOCALAPPDATA%\electron\Cache\…\electron-v*-win32-x64.zip` into
  `node_modules\electron\dist`, create `node_modules\electron\path.txt` containing `electron.exe`, then
  run `npx electron-builder install-app-deps`. Node 22 LTS avoids this.

---

## 9. Privacy

In Local mode nothing leaves your PC, apart from the one-off model downloads from Hugging Face, GitHub and
Ollama. In BYOK or hosted mode, your prompts and (for vision) screenshots go to the chosen provider. Memory,
settings and logs live in `%APPDATA%\JARVIS\`. Export or wipe memory from the Memory tab.
