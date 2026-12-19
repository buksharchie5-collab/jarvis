'use strict';
// Control overlay: the window is click-through except while the pointer is over the
// STOP bar, so it never gets in the way of what JARVIS (or you) are clicking.
(function () {
  const J = window.jarvis;
  if (new URLSearchParams(location.search).get('primary') === '1') document.body.classList.add('primary');
  const bar = document.getElementById('bar');
  bar.addEventListener('mouseenter', () => J.overlayInteractive(true));
  bar.addEventListener('mouseleave', () => J.overlayInteractive(false));
  document.getElementById('stop').addEventListener('click', () => J.stop());
  J.on('step', (s) => {
    if (s && s.phase === 'start' && s.name) document.getElementById('what').textContent = '· ' + s.name.replace(/_/g, ' ');
  });
})();
