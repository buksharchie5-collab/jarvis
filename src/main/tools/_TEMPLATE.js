'use strict';
// TEMPLATE - copy this file, rename it (without the leading underscore) and edit.
// Files starting with "_" are ignored by the loader.
//
// Drop the finished file into src/main/tools/ (built in) or, after installing,
// into %APPDATA%\JARVIS\tools\ and click "Reload tools" in Settings.

module.exports = {
  // snake_case, unique. This is what the model calls.
  name: 'tell_time_in',

  // Tell the model WHEN to use it. Good descriptions matter more than anything else.
  description: 'Get the current local time in a given IANA time zone, e.g. "America/New_York".',

  // JSON Schema for arguments.
  parameters: {
    type: 'object',
    properties: {
      timezone: { type: 'string', description: 'IANA time zone name' },
    },
    required: ['timezone'],
  },

  // Optional: limit to platforms.
  // platforms: ['win32', 'darwin'],

  // Optional: return a string/{title, detail} to REQUIRE user confirmation, or null to skip.
  // confirm: (args, ctx) => `Do the risky thing with ${args.x}?`,

  // ctx gives you: py(method, params) for the Python sidecar, settings, store (SQLite),
  // safety, llm() (chat client), appIndex, stats, scheduler, signal (AbortSignal),
  // confirm(title, detail), speak(text), shell (Electron), agent (plan panel).
  async run({ timezone }) {
    const time = new Date().toLocaleTimeString('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
    return { timezone, time };
  },
};
