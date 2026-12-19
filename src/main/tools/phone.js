'use strict';
// Phone tools: JARVIS can WhatsApp or ring the USER - never anyone else. The number is
// fixed in Settings > Phone, so a message can never be aimed at another person.

module.exports = [
  {
    name: 'message_me',
    description: 'Send the USER (and only the user) a WhatsApp message on their phone. Use ONLY when the user asks to be messaged/texted, e.g. "text me the weather" or "WhatsApp me when it is done". Never message anyone else.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run({ text }, ctx) {
      if (!ctx.phone) return { error: 'Phone link unavailable.' };
      return ctx.phone.message(text);
    },
  },
  {
    name: 'call_me',
    description: 'Ring the USER\'s phone (only the user) and speak a short message. Use ONLY when the user asks to be called, e.g. "call me in 10 minutes" (pair with a calendar event) or "ring me when it is done".',
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'What to say on the call' } }, required: ['text'] },
    async run({ text }, ctx) {
      if (!ctx.phone) return { error: 'Phone link unavailable.' };
      return ctx.phone.call(text);
    },
  },
];
