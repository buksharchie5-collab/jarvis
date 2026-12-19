'use strict';
// System info, volume, and ONE power action: shutting down on request (with a YES and a
// 60-second countdown that STOP cancels). No restart, sleep, lock or sign-out, and no
// system settings changes.
const power = require('../services/power');

module.exports = [
  {
    name: 'shutdown_pc',
    description: 'Shut down (turn off) this PC, ONLY when the user explicitly asks to shut down / turn off the computer. Asks them to confirm, then gives a 60-second countdown they can cancel with STOP. There is no restart, sleep, lock or sign-out - never offer those.',
    parameters: { type: 'object', properties: {} },
    intent: /\b(shut ?(it |the pc |my pc |the computer |my computer )?down|turn (it |the pc |my pc |the computer |my computer )?off|power (off|down)|switch (it |the pc |my pc )?off)\b/i,
    confirm: () => ({ title: 'Shut down the PC?', detail: `It will turn off after a ${power.DELAY_SEC}-second countdown. Press STOP or say "stop" to cancel.` }),
    async run() { return power.scheduleShutdown(); },
  },
  {
    name: 'system_stats',
    description: 'Get current CPU, RAM, GPU/VRAM usage, temperatures and battery.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) { return ctx.stats.snapshot(true); },
  },
  {
    name: 'set_volume',
    description: 'Set or change the system master volume, or mute/unmute. level is 0-100; change is relative (e.g. -10).',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'integer', description: 'Absolute 0-100' },
        change: { type: 'integer', description: 'Relative change, e.g. +10 or -20' },
        mute: { type: 'boolean' },
      },
    },
    async run(args, ctx) { return ctx.py('system.volume', args); },
  },
  {
    name: 'get_volume',
    description: 'Get the current system volume and mute state.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) { return ctx.py('system.volume', {}); },
  },
  {
    name: 'battery_status',
    description: 'Get battery percentage, charging state and estimated time remaining.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) {
      const s = await ctx.stats.snapshot(true);
      return s.battery || { message: 'No battery detected (desktop PC).' };
    },
  },
];
