'use strict';
// The only bridge between the sandboxed UI and the main process. Whitelisted channels only.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

const EVENTS = [
  'calendar', 'telegram-paired', 'state', 'transcript', 'step', 'plan', 'thought', 'agent-status', 'activity', 'stats', 'confirm', 'confirm-clear',
  'level', 'toast', 'sidecar', 'voice-status', 'killed', 'update', 'ollama-pull', 'memory-changed', 'settings-changed',
];

contextBridge.exposeInMainWorld('jarvis', {
  // conversation
  send: (text) => invoke('chat:send', text),
  stop: () => invoke('agent:stop'),
  overlayInteractive: (on) => invoke('overlay:interactive', !!on),
  pushToTalk: () => invoke('voice:ptt'),
  confirmReply: (id, approved) => invoke('confirm:reply', id, approved),

  // settings
  getSettings: () => invoke('settings:get'),
  setSettings: (patch) => invoke('settings:set', patch),
  setSecret: (name, value) => invoke('secrets:set', name, value),
  openSettingsFile: () => invoke('settings:open-file'),
  testAI: () => invoke('ai:test'),
  registerHosted: () => invoke('hosted:register'),

  // memory
  memory: {
    list: () => invoke('memory:list'),
    add: (content, category) => invoke('memory:add', content, category),
    update: (id, content, category) => invoke('memory:update', id, content, category),
    remove: (id) => invoke('memory:remove', id),
    conversations: () => invoke('memory:conversations'),
    conversation: (id) => invoke('memory:conversation', id),
    removeConversation: (id) => invoke('memory:remove-conversation', id),
    exportToFile: () => invoke('memory:export'),
    wipe: () => invoke('memory:wipe'),
  },

  activity: { list: (limit) => invoke('activity:list', limit) },
  tools: { list: () => invoke('tools:list'), reload: () => invoke('tools:reload'), openFolder: () => invoke('tools:open-folder') },

  ollama: {
    status: () => invoke('ollama:status'),
    start: () => invoke('ollama:start'),
    recommend: () => invoke('ollama:recommend'),
    pull: (model) => invoke('ollama:pull', model),
  },

  voice: {
    devices: () => invoke('voice:devices'),
    testMic: (seconds) => invoke('voice:test-mic', seconds),
    testTts: (text) => invoke('voice:test-tts', text),
    status: () => invoke('voice:status'),
  },

  win: {
    mini: () => invoke('win:mini'),
    full: () => invoke('win:full'),
    minimize: () => invoke('win:minimize'),
    hide: () => invoke('win:hide'),
    maximize: () => invoke('win:maximize'),
  },

  telegram: {
    pair: () => invoke('telegram:pair'),
    unpair: () => invoke('telegram:unpair'),
    test: () => invoke('telegram:test'),
    cloudCheck: () => invoke('telegram:cloud-check'),
  },

  phone: {
    testMessage: () => invoke('phone:test-message'),
    testCall: () => invoke('phone:test-call'),
  },

  calendar: {
    range: (from, to) => invoke('calendar:range', from, to),
    all: () => invoke('calendar:all'),
    save: (ev) => invoke('calendar:save', ev),
    remove: (id) => invoke('calendar:delete', id),
  },

  app: {
    info: () => invoke('app:info'),
    finishOnboarding: (patch) => invoke('app:finish-onboarding', patch),
    checkUpdates: () => invoke('app:check-updates'),
    installUpdate: () => invoke('app:install-update'),
    openPrivacySettings: (which) => invoke('app:open-privacy', which),
    stats: () => invoke('stats:get'),
  },

  on: (channel, cb) => {
    if (!EVENTS.includes(channel)) throw new Error(`Unknown event ${channel}`);
    const listener = (_e, data) => cb(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
