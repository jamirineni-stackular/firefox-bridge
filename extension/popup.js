'use strict';

const $ = (id) => document.getElementById(id);
let filled = false;

function render(s) {
  let color = '#b91c1c';
  let status = 'Not connected';
  let detail = s.detail || '';
  if (s.conn === 'connected') {
    color = '#15803d';
    status = s.clients ? `${s.clients} Claude Code session${s.clients === 1 ? '' : 's'} connected` : 'Ready, no Claude Code session connected';
    detail = s.sessions && s.sessions.length ? `Tab groups: ${s.sessions.map((l) => (l === 'Claude' ? 'Claude' : `Claude · ${l}`)).join(', ')}` : '';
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
    status = s.pauseReason === 'stop' ? 'Stopped from a page: Claude Code requests are refused' : 'Paused: Claude Code requests are refused';
  }
  $('dot').style.background = color;
  $('status').textContent = status;
  $('detail').textContent = detail;
  const btn = $('pause');
  btn.textContent = s.paused ? "Resume Claude's control" : "Pause Claude's control";
  btn.classList.toggle('paused', !!s.paused);
  btn.dataset.paused = s.paused ? '1' : '';
  $('pair').classList.toggle('hidden', !s.pairing);
  if (s.pairing) {
    $('pairText').textContent = `${s.pairing.label ? `"${s.pairing.label}"` : 'A Claude Code session'} asks to use this Firefox (${s.name}).`;
  }
  $('foot').textContent = `v${s.version} · ${s.name}`;
  if (!filled) {
    filled = true;
    $('name').value = s.customName || '';
    $('name').placeholder = s.name;
    (s.sites.mode === 'ask' ? $('modeAsk') : $('modeAct')).checked = true;
    $('blocked').value = (s.sites.blocked || []).join('\n');
    $('allowed').value = (s.sites.allowed || []).join('\n');
    $('allowJs').checked = !!s.allowJs;
  }
}

$('pause').addEventListener('click', async () => {
  const paused = !$('pause').dataset.paused;
  render(await browser.runtime.sendMessage({ type: 'popup:pause', paused }));
});

$('pairYes').addEventListener('click', async () => render(await browser.runtime.sendMessage({ type: 'popup:pair', accept: true })));
$('pairNo').addEventListener('click', async () => render(await browser.runtime.sendMessage({ type: 'popup:pair', accept: false })));

$('save').addEventListener('click', async () => {
  await browser.runtime.sendMessage({
    type: 'popup:sites',
    mode: $('modeAsk').checked ? 'ask' : 'act',
    blocked: $('blocked').value,
    allowed: $('allowed').value,
    allowJs: $('allowJs').checked,
  });
  render(await browser.runtime.sendMessage({ type: 'popup:name', name: $('name').value }));
  $('saved').classList.remove('hidden');
  setTimeout(() => $('saved').classList.add('hidden'), 1500);
});

const refresh = async () => render(await browser.runtime.sendMessage({ type: 'popup:get' }));
refresh();
setInterval(refresh, 1500);
