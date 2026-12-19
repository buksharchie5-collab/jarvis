'use strict';
// System info and volume. JARVIS deliberately has NO power actions (shutdown,
// restart, sleep, lock, sign out) and changes no system settings.
module.exports = [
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
