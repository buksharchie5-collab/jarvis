'use strict';
// Compact always-on-top mini mode.
(function () {
  const J = window.jarvis;
  const reactor = new window.ArcReactor($('#mini-reactor'), { compact: true });

  $('#mini-stop').onclick = () => J.stop();
  $('#mini-talk').onclick = () => J.pushToTalk();
  $('#mini-full').onclick = () => J.win.full();

  J.on('state', ({ state }) => {
    reactor.setState(state);
    $('#mini-state').textContent = STATE_LABELS[state] || state;
  });
  J.on('level', ({ level }) => reactor.setLevel(level));
  J.on('transcript', (m) => {
    $('#mini-text').textContent = (m.role === 'user' ? '› ' : '') + m.text;
  });
  J.on('step', (t) => {
    if (t.phase === 'start' && t.name !== 'plan_task' && t.name !== 'mark_step') $('#mini-text').textContent = `⟳ ${t.name.replace(/_/g, ' ')}...`;
  });
  J.on('killed', ({ reason }) => {
    reactor.flashAlert();
    $('#mini-text').textContent = `HALTED · ${reason}`;
  });
  J.on('confirm', () => J.win.full());
})();
