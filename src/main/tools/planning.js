'use strict';
// Task planning tools: drive the "Task steps" panel in the HUD.
module.exports = [
  {
    name: 'plan_task',
    description: 'Declare the plan for a multi-step task as a short list of concrete steps. Call this FIRST for any task needing more than one action. Replaces any previous plan.',
    parameters: {
      type: 'object',
      properties: {
        steps: { type: 'array', items: { type: 'string' }, description: 'Ordered steps, each under 10 words.' },
      },
      required: ['steps'],
    },
    async run({ steps }, ctx) {
      const list = (Array.isArray(steps) ? steps : [steps]).map(String).filter(Boolean).slice(0, 15);
      ctx.agent.setPlan(list);
      return { ok: true, steps: list.length };
    },
  },
  {
    name: 'mark_step',
    description: 'Update the status of a step in the current plan (0-based index).',
    parameters: {
      type: 'object',
      properties: {
        index: { type: 'integer' },
        status: { type: 'string', enum: ['done', 'failed', 'active', 'skipped'] },
        note: { type: 'string', description: 'Optional short note, e.g. why it failed.' },
      },
      required: ['index', 'status'],
    },
    async run({ index, status, note }, ctx) {
      return { ok: ctx.agent.markStep(index, status, note) };
    },
  },
  {
    name: 'wait',
    description: 'Wait for a number of seconds (max 15), e.g. to let an app finish loading before interacting with it.',
    parameters: {
      type: 'object',
      properties: { seconds: { type: 'number' } },
      required: ['seconds'],
    },
    async run({ seconds }, ctx) {
      const ms = Math.min(15, Math.max(0.1, Number(seconds) || 1)) * 1000;
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        ctx.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Aborted')); }, { once: true });
      });
      return { waited: ms / 1000 };
    },
  },
];
