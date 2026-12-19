'use strict';
// Phone tools: JARVIS can message or ring the USER - never anyone else. Who "you" are is fixed
// in Settings > Phone (your paired Telegram chat / your number), so nothing can be aimed at
// another person.

module.exports = [
  {
    name: 'message_me',
    description: 'Send the USER (and only the user) a message on their phone (Telegram, or WhatsApp if set up). Use ONLY when the user asks to be messaged/texted, e.g. "text me the weather" or "message me when it is done". Set voice=true for a spoken voice note. Never message anyone else.',
    parameters: { type: 'object', properties: { text: { type: 'string' }, voice: { type: 'boolean', description: 'Send as a spoken voice note' } }, required: ['text'] },
    async run({ text, voice }, ctx) {
      if (ctx.telegram?.ready()) return voice ? ctx.telegram.voiceNote(text) : ctx.telegram.message(text);
      if (ctx.phone && !ctx.phone.missing().length) return ctx.phone.message(text);
      return { error: 'Phone link not set up. Pair Telegram in Settings > Phone.' };
    },
  },
  {
    name: 'call_me',
    description: 'Get the USER\'s attention on their phone with a spoken message: a real phone call if paid calls are set up, otherwise a Telegram voice note. Use ONLY when the user asks to be called or rung, e.g. "call me in 10 minutes" (pair with a calendar event).',
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'What to say' } }, required: ['text'] },
    async run({ text }, ctx) {
      if (ctx.phone && !ctx.phone.missing('call').length) return ctx.phone.call(text);
      if (ctx.telegram?.ready()) {
        const r = await ctx.telegram.voiceNote(text);
        return { ...r, note: 'Real calls are not set up, so a Telegram voice note was sent instead.' };
      }
      return { error: 'Phone link not set up. Pair Telegram in Settings > Phone.' };
    },
  },
];
