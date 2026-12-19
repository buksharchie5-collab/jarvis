'use strict';
// Media: hardware media keys (work with Spotify, browsers, most players) and
// Spotify deep links. Vision is only used as a last resort to press Play.

const KEYMAP = {
  play_pause: 'playpause', play: 'playpause', pause: 'playpause',
  next: 'nexttrack', previous: 'prevtrack', stop: 'stop',
  mute: 'volumemute', volume_up: 'volumeup', volume_down: 'volumedown',
};

async function sleep(ms, signal) {
  await new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Aborted')); }, { once: true });
  });
}

module.exports = [
  {
    name: 'media_control',
    description: 'Send a system media key: play_pause, next, previous, stop, mute, volume_up, volume_down. Works for whatever is playing (Spotify, YouTube, etc.).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: Object.keys(KEYMAP) },
        times: { type: 'integer', description: 'Repeat count (for volume steps)' },
      },
      required: ['action'],
    },
    async run({ action, times = 1 }, ctx) {
      const key = KEYMAP[action];
      for (let i = 0; i < Math.min(25, Math.max(1, times)); i++) await ctx.py('media.key', { key });
      return { ok: true, action };
    },
  },
  {
    name: 'spotify_play',
    description: 'Play music in Spotify. what="liked" plays Liked Songs; what="search" with query searches and plays the top result; what="uri" plays a spotify: URI; what="resume" resumes playback.',
    parameters: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: ['liked', 'search', 'uri', 'resume'] },
        query: { type: 'string', description: 'Search text or spotify: URI' },
      },
      required: ['what'],
    },
    async run({ what, query }, ctx) {
      const steps = [];
      if (what === 'resume') {
        await ctx.py('media.key', { key: 'playpause' });
        return { ok: true, steps: ['Sent play/pause media key'] };
      }
      let uri = 'spotify:collection:tracks';
      if (what === 'search') uri = `spotify:search:${encodeURIComponent(query || '')}`;
      if (what === 'uri') uri = query;
      await ctx.shell.openExternal(uri);
      steps.push(`Opened ${uri}`);
      await sleep(3500, ctx.signal);

      // Bring Spotify forward so keyboard/clicks land there.
      try {
        const windows = await ctx.py('window.list', {});
        const sp = windows.find((w) => /spotify/i.test(w.app || '') || /spotify/i.test(w.title));
        if (sp) { await ctx.py('window.action', { id: sp.id, action: 'focus' }); steps.push('Focused Spotify'); }
      } catch { /* continue */ }
      await sleep(600, ctx.signal);

      // Direct method: Spotify exposes accessible names for its play buttons on Windows.
      const names = what === 'liked' ? ['Play Liked Songs', 'Play'] : ['Play', 'Play top result'];
      if (process.platform === 'win32') {
        for (const n of names) {
          try {
            const r = await ctx.py('uia.find', { query: n, control_types: ['Button'] }, { timeout: 8000 });
            if (r.found && r.score >= 0.8) {
              await ctx.py('input.click', { x: r.x, y: r.y, button: 'left', clicks: 1 });
              steps.push(`Clicked "${r.name}" via accessibility`);
              return { ok: true, steps };
            }
          } catch { /* next */ }
        }
      }
      // Fallback: vision click on the big green play button.
      const click = await ctx.tools.execute('click_element', {
        target: what === 'liked' ? 'the large green circular Play button at the top of the Liked Songs list' : 'the green Play button for the top search result',
        method: 'vision',
      }, ctx);
      steps.push(click.clicked ? `Clicked play via ${click.via}` : `Vision click failed: ${click.reason || click.error}`);
      return { ok: Boolean(click.clicked), steps, hint: 'Use look_at_screen to confirm music is playing if unsure.' };
    },
  },
];
