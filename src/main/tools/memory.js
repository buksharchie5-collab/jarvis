'use strict';
// Long-term memory tools (facts about the user + searchable conversation history).

module.exports = [
  {
    name: 'remember_fact',
    description: 'Save a durable fact about the user for future conversations, e.g. "Prefers Spotify over YouTube Music", "Sister is called Emma", "Works night shifts". Write it as a short third-person statement.',
    parameters: {
      type: 'object',
      properties: {
        fact: { type: 'string' },
        category: { type: 'string', enum: ['preference', 'person', 'routine', 'work', 'device', 'general'] },
      },
      required: ['fact'],
    },
    async run({ fact, category = 'general' }, ctx) {
      const id = ctx.store.addFact(fact, category);
      ctx.notifyMemoryChanged?.();
      return { saved: true, id };
    },
  },
  {
    name: 'forget_fact',
    description: 'Delete a remembered fact by id (ids are shown as [#id] in your context). Asks the user to confirm.',
    parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    confirm: ({ id }, ctx) => {
      const f = ctx.store.listFacts().find((x) => x.id === id);
      return { title: 'Forget this?', detail: f ? `"${f.content}"` : `Fact #${id}` };
    },
    async run({ id }, ctx) {
      const n = ctx.store.deleteFact(id);
      ctx.notifyMemoryChanged?.();
      return { forgotten: n > 0 };
    },
  },
  {
    name: 'recall',
    description: 'Search remembered facts and past conversations for something the user mentioned before.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    async run({ query }, ctx) {
      const facts = ctx.store.searchFacts(query).slice(0, 10).map((f) => ({ id: f.id, fact: f.content }));
      const messages = ctx.store.searchMessages(query, 8).map((m) => ({
        when: new Date(m.created_at).toLocaleString('en-GB'),
        role: m.role,
        text: m.content.slice(0, 300),
      }));
      return { facts, messages };
    },
  },
];
