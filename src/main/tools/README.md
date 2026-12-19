# JARVIS tools

Every `.js` file in this folder is loaded automatically at startup (files starting
with `_` and `index.js` are skipped). After installation you can also drop tools into:

- Windows: `%APPDATA%\JARVIS\tools\`
- macOS: `~/Library/Application Support/JARVIS/tools/`

then click **Settings > Tools > Reload tools** (no rebuild needed).

## Shape

A file exports one tool object or an array of them:

```js
module.exports = {
  name: 'snake_case_name',          // what the model calls
  description: 'When to use it.',   // the model reads this - make it good
  parameters: { type: 'object', properties: { ... }, required: [ ... ] },
  platforms: ['win32', 'darwin'],   // optional
  confirm: (args, ctx) => null | 'Question?' | { title, detail },  // optional safety gate
  async run(args, ctx) { return { anything: 'JSON-serialisable' }; },
};
```

Copy `_TEMPLATE.js` to start.

## The `ctx` object

| Field | What it is |
|---|---|
| `py(method, params, opts)` | Call the Python sidecar (input, screen, windows, audio, UIA) |
| `llm()` | Promise of the active chat client (`chat`, `vision`) |
| `confirm(title, detail)` | Ask the user mid-run; resolves `true` only on a clear yes |
| `safety` | Guards: `checkTypedText`, `isRiskyClick` |
| `store` | SQLite store (facts, notes, reminders, clipboard) |
| `settings` | `settings.get('ai.mode')` etc. |
| `appIndex`, `stats`, `scheduler` | Services |
| `shell` | Electron `shell` (`openExternal`, `openPath`, `trashItem`) |
| `tools` | Registry - call other tools with `ctx.tools.execute(name, args, ctx)` |
| `agent` | Plan panel (`setPlan`, `markStep`) |
| `signal` | `AbortSignal` tripped by STOP / Ctrl+Alt+J. Long work must honour it. |
| `speak(text)` | Say something out loud now |

## Rules for new tools

1. Anything destructive or irreversible **must** declare `confirm` (or call `ctx.confirm`).
2. Return errors as `{ error: '...' }` or throw - the agent sees the message and adapts.
3. Honour `ctx.signal` in anything that loops or waits.
4. Never type, store or transmit passwords or payment details.
