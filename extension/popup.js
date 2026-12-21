'use strict';

const $ = (id) => document.getElementById(id);

function render(s) {
  let color = '#b91c1c';
  let status = 'Not connected';
  let detail = s.detail || '';
  if (s.conn === 'connected') {
    color = '#15803d';
    status = s.clients ? `${s.clients} Claude Code session${s.clients === 1 ? '' : 's'} connected` : 'Ready, no Claude Code session connected';
    detail = '';
  } else if (s.conn === 'busy') {
    color = '#b45309';
    status = 'Waiting';
  } else if (s.conn === 'connecting') {
    color = '#b45309';
    status = 'Connecting…';
  } else if (/No such native application/i.test(detail)) {
    detail = 'The native host is not registered. Run node scripts/install.mjs in the firefox-bridge folder, then restart Firefox.';
  }
  if (s.paused) {
    color = '#b45309';
    status = 'Paused: Claude Code requests are refused';
  }
  $('dot').style.background = color;
  $('status').textContent = status;
  $('detail').textContent = detail;
  const btn = $('pause');
  btn.textContent = s.paused ? "Resume Claude's control" : "Pause Claude's control";
  btn.classList.toggle('paused', !!s.paused);
  btn.dataset.paused = s.paused ? '1' : '';
  $('foot').textContent = `v${s.version}`;
}

$('pause').addEventListener('click', async () => {
  const paused = !$('pause').dataset.paused;
  render(await browser.runtime.sendMessage({ type: 'popup:pause', paused }));
});

const refresh = async () => render(await browser.runtime.sendMessage({ type: 'popup:get' }));
refresh();
setInterval(refresh, 1500);
