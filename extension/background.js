'use strict';
// Fox Bridge background page. Holds the native-messaging port to the host, runs
// commands from Claude Code sessions, and keeps per-tab state (screenshot scale,
// network log). Page work happens in content.js.

const HOST = 'fox_bridge';
const VERSION = browser.runtime.getManifest().version;
const MAX_EDGE = 1456; // longest screenshot edge sent to the model
const MAX_PIXELS = 1150000;

const state = { port: null, conn: 'disconnected', detail: '', clients: 0, paused: false, pauseReason: '' };
const sessionTab = new Map(); // client id -> tab id
const agentTabs = new Set(); // tabs any session has used (console capture runs there)
const shots = new Map(); // tab id -> { scale }
const network = new Map(); // tab id -> request records
const requests = new Map(); // webRequest id -> record
const bodies = new Map(); // webRequest id -> kept response body
const BODY_CAP = 256 * 1024; // bytes kept per response
const MAX_BODIES = 200;
const REQ_BODY_CAP = 16 * 1024;
const chunks = new Map();
let retryMs = 2000;

// Sessions (one per Claude Code MCP connection): name and colour of its tab group.
const sessions = new Map(); // client id -> { label, color, groups: Map<windowId, groupId> }
const GROUP_COLORS = ['orange', 'blue', 'purple', 'cyan', 'green', 'pink', 'yellow', 'red', 'grey'];
const images = new Map(); // screenshot imageId -> { dataUrl, t }
let nextImage = 1;
const IMAGE_TTL = 10 * 60 * 1000;
const recordings = new Map(); // client id -> { on, frames }
const MAX_FRAMES = 150;
const banners = new Map(); // tab id -> pending request shown in the page
let nextBanner = 1;
const pairing = { pending: null }; // a switch_browser request waiting for the user
// Site permissions, set from the toolbar popup: act everywhere (default), or ask
// before acting on a site not yet allowed. Blocked sites are never acted on.
const sites = { mode: 'act', blocked: [], allowed: [] };
let browserName = '';
// javascript_tool runs code the add-on doesn't contain, so it is opt-in (toolbar
// Settings). Installs from before 0.3.0 and temporary (developer) installs keep it on.
let allowJs = false;

// ---- connection --------------------------------------------------------------

function connect() {
  let port;
  try {
    port = browser.runtime.connectNative(HOST);
  } catch (e) {
    disconnected(String(e.message || e));
    return;
  }
  state.port = port;
  state.conn = 'connecting';
  badge();
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener((p) => {
    if (state.port === p) disconnected(p.error ? p.error.message : 'The native host exited.');
  });
  port.postMessage({ type: 'hello', version: VERSION, userAgent: navigator.userAgent, name: displayName() });
}

function disconnected(why) {
  state.port = null;
  state.conn = 'disconnected';
  state.detail = why || '';
  state.clients = 0;
  badge();
  setTimeout(connect, retryMs);
  retryMs = Math.min(retryMs * 2, 60000);
}

function onHostMessage(msg) {
  if (msg.__chunk) {
    const { id, i, n, data } = msg.__chunk;
    let c = chunks.get(id);
    if (!c) chunks.set(id, (c = { parts: new Array(n), got: 0 }));
    if (c.parts[i] === undefined) {
      c.parts[i] = data;
      c.got++;
    }
    if (c.got < n) return;
    chunks.delete(id);
    try {
      msg = JSON.parse(c.parts.join(''));
    } catch {
      return;
    }
  }
  if (msg.type === 'status') {
    const ok = msg.state === 'listening';
    state.conn = ok ? 'connected' : 'busy';
    state.detail = ok ? '' : 'Another Firefox instance or profile is already serving Claude Code. This one takes over when that one closes.';
    state.clients = msg.clients || 0;
    retryMs = 2000;
    badge();
    return;
  }
  if (msg.type === 'client_gone') {
    sessionTab.delete(msg.client);
    sessions.delete(msg.client);
    stopWorking(msg.client);
    recordings.delete(msg.client);
    for (const [tabId, b] of banners) if (b.client === msg.client) finishBanner(tabId, 'gone');
    if (pairing.pending && pairing.pending.client === msg.client) finishPair('gone');
    return;
  }
  if (msg.id != null && msg.method) runCommand(msg);
}

async function runCommand(msg) {
  let reply;
  running.set(msg.client, (running.get(msg.client) || 0) + 1);
  try {
    if (state.paused && msg.method !== 'session_hello') {
      throw new Error(
        state.pauseReason === 'stop'
          ? 'The user pressed "Stop Claude" in Firefox. Stop working in the browser and ask the user how to continue; they resume Fox Bridge from its toolbar button.'
          : 'Fox Bridge is paused in Firefox. Ask the user to resume it from the Fox Bridge toolbar button.',
      );
    }
    const fn = COMMANDS[msg.method];
    if (!fn) throw new Error(`Unknown command: ${msg.method}`);
    const params = msg.params || {};
    const result = await fn(params, msg.client);
    const rec = recordings.get(msg.client);
    if (rec && rec.on && recordable(msg.method, params)) await recordFrame(msg.client, msg.method, params, result);
    reply = { id: msg.id, result: typeof result === 'string' ? text(result) : result };
  } catch (e) {
    reply = { id: msg.id, error: String((e && e.message) || e) };
  } finally {
    if (running.has(msg.client)) running.set(msg.client, running.get(msg.client) - 1);
    for (const [id, d] of dots) if (d.clients.has(msg.client)) armDot(id, d);
  }
  if (state.port) state.port.postMessage(reply);
}

function badge() {
  let label = '';
  let color = '#6b7280';
  let title = 'Fox Bridge: ';
  if (pairing.pending) {
    label = '?';
    color = '#d97757';
    title += 'a Claude Code session asks to use this Firefox. Click to answer.';
  } else if (state.paused) {
    label = 'II';
    color = '#b45309';
    title += state.pauseReason === 'stop' ? 'stopped from a page' : 'paused';
  } else if (state.conn === 'connected') {
    label = state.clients ? String(state.clients) : '';
    color = '#15803d';
    title += state.clients ? `${state.clients} Claude Code session(s) connected` : 'ready';
  } else if (state.conn === 'busy') {
    label = '!';
    color = '#b45309';
    title += state.detail;
  } else {
    label = 'off';
    color = '#b91c1c';
    title += `not connected. ${state.detail}`;
  }
  browser.browserAction.setBadgeText({ text: label });
  browser.browserAction.setBadgeBackgroundColor({ color });
  browser.browserAction.setTitle({ title });
}

// ---- helpers ------------------------------------------------------------------

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeUrl(u) {
  u = String(u).trim();
  if (/^(https?|file|about|data|view-source|moz-extension):/i.test(u)) return u;
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|[\w.-]+\.(localhost|test))(:\d+)?(\/|$|\?|#)/i.test(u)) return 'http://' + u;
  return 'https://' + u;
}

async function containerList() {
  try {
    return await browser.contextualIdentities.query({});
  } catch (e) {
    throw new Error(`Containers are turned off in this Firefox (privacy.userContext.enabled): ${e.message}`);
  }
}

async function containerLabel(tab) {
  if (!tab.cookieStoreId || tab.cookieStoreId === 'firefox-default') return 'no container';
  if (tab.cookieStoreId === 'firefox-private') return 'private window';
  try {
    const c = await browser.contextualIdentities.get(tab.cookieStoreId);
    return `container "${c.name}"`;
  } catch {
    return tab.cookieStoreId;
  }
}

async function resolveContainer(value) {
  if (value == null || value === '') return undefined;
  const v = String(value).trim();
  if (/^(none|default|no container|firefox-default)$/i.test(v)) return 'firefox-default';
  const list = await containerList();
  const hit = list.find((c) => c.cookieStoreId === v) || list.find((c) => c.name.toLowerCase() === v.toLowerCase());
  if (!hit) {
    throw new Error(
      `No container named "${v}". Containers: ${list.map((c) => c.name).join(', ') || '(none)'}. Use containers_create to add one.`,
    );
  }
  return hit.cookieStoreId;
}

function adopt(tab, client) {
  sessionTab.set(client, tab.id);
  if (!agentTabs.has(tab.id)) {
    agentTabs.add(tab.id);
    browser.tabs.sendMessage(tab.id, { op: 'capture' }).catch(() => {});
  }
}

// The tab a tool acts on: its tabId, else this session's current tab. Never the
// user's active tab by default: a session works in tabs it opened or was given.
async function getTab(params, client, { check = true } = {}) {
  const id = params.tabId ?? sessionTab.get(client);
  if (id == null) {
    throw new Error(
      'This session has no tab yet. Open one with tabs_create (or navigate with newTab: true), or pass a tabId from tabs_context.',
    );
  }
  let t;
  try {
    t = await browser.tabs.get(id);
  } catch {
    if (params.tabId != null) throw new Error(`No tab with id ${params.tabId}. Call tabs_context for current ids.`);
    sessionTab.delete(client);
    throw new Error("This session's current tab was closed. Open another with tabs_create, or pass a tabId from tabs_context.");
  }
  if (check) await checkSite(t, client);
  adopt(t, client);
  touch(t, client, params.action_summary);
  return t;
}

// ---- presence, sessions and tab groups -------------------------------------------

function touch(tab, client, summary) {
  markWorking(tab.id, client);
  browser.tabs.sendMessage(tab.id, { op: 'presence', label: sessionLabel(client), summary }, { frameId: 0 }).catch(() => {});
}

// The flashing dot on the tab a session works in: one tab per session. It stays for a
// while after the last action, because Claude often thinks between steps, and as long as
// a command is running (a wait, or a request to the user).
const DOT_MS = 30000;
const dots = new Map(); // tab id -> { clients, timer, restore, frames, seen, inTitle }
const running = new Map(); // client id -> commands in progress
const ourIcons = new Map(); // icon we made -> the site's icon it stands for
// Shown when the dot goes away on a page that has no icon of its own.
const NO_ICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" stroke="#8a8a8a" stroke-width="1.2"><circle cx="8" cy="8" r="6.4"/><path d="M1.6 8h12.8M8 1.6c-4 4-4 8.8 0 12.8M8 1.6c4 4 4 8.8 0 12.8"/></svg>',
  );

function markWorking(tabId, client) {
  for (const [id, d] of dots) {
    if (id !== tabId && d.clients.delete(client) && !d.clients.size) dotOff(id);
  }
  let d = dots.get(tabId);
  if (!d) {
    dots.set(tabId, (d = { clients: new Set(), timer: 0, restore: '', frames: null, seen: false, inTitle: false }));
    dotShow(tabId);
  }
  d.clients.add(client);
  armDot(tabId, d);
}

function armDot(tabId, d) {
  clearTimeout(d.timer);
  d.timer = setTimeout(() => {
    if ([...d.clients].some((c) => running.get(c))) armDot(tabId, d);
    else dotOff(tabId);
  }, DOT_MS);
}

function dotOff(tabId) {
  const d = dots.get(tabId);
  if (!d) return;
  dots.delete(tabId);
  clearTimeout(d.timer);
  browser.tabs.sendMessage(tabId, { op: 'dot_off' }, { frameId: 0 }).catch(() => {});
}

function stopWorking(client) {
  running.delete(client);
  for (const [id, d] of dots) if (d.clients.delete(client) && !d.clients.size) dotOff(id);
}

async function dotShow(tabId) {
  const d = dots.get(tabId);
  let tab = d && (await browser.tabs.get(tabId).catch(() => null));
  // A site's icon arrives a moment after the page: wait for it before deciding there is none.
  for (let i = 0; i < 8 && tab && tab.status === 'complete' && !tab.favIconUrl && !d.frames; i++) {
    await sleep(200);
    tab = await browser.tabs.get(tabId).catch(() => null);
  }
  if (!tab || dots.get(tabId) !== d || tab.status === 'loading') return; // shown when the page has loaded
  // The tab may still show one of our icons, from a moment ago: use the site's own.
  const shown = tab.favIconUrl || '';
  const icon = ourIcons.has(shown) ? ourIcons.get(shown) : shown;
  if (!d.frames || icon !== d.restore) {
    d.restore = icon;
    d.frames = await dotFrames(icon);
    for (const f of d.frames) ourIcons.set(f, icon);
    while (ourIcons.size > 200) ourIcons.delete(ourIcons.keys().next().value);
  }
  if (dots.get(tabId) !== d) return;
  const send = () =>
    browser.tabs
      .sendMessage(tabId, { op: 'dot_on', frames: d.frames, restore: d.restore || NO_ICON, inTitle: d.inTitle }, { frameId: 0 })
      .catch(() => {});
  await send();
  if (d.inTitle) return;
  await sleep(1500);
  const after = dots.get(tabId) === d && !d.seen && (await browser.tabs.get(tabId).catch(() => null));
  if (after && after.status === 'complete') {
    d.inTitle = true; // our icon never showed: the site's policy refused it
    await send();
  }
}

// The tab's icon at 32px with the dot, and without it.
async function dotFrames(icon) {
  const canvas = new OffscreenCanvas(32, 32);
  const ctx = canvas.getContext('2d');
  const frame = async () => blobToDataUrl(await canvas.convertToBlob({ type: 'image/png' }));
  try {
    const img = new Image();
    img.src = /^data:/i.test(icon) ? icon : NO_ICON;
    await img.decode();
    ctx.drawImage(img, 0, 0, 32, 32);
  } catch {
    // An icon we can't draw: the dot alone.
  }
  const plain = await frame();
  ctx.beginPath();
  ctx.arc(21, 21, 11, 0, Math.PI * 2);
  ctx.fillStyle = '#fff';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(21, 21, 9, 0, Math.PI * 2);
  ctx.fillStyle = '#f0561d';
  ctx.fill();
  return [await frame(), plain];
}

browser.tabs.onUpdated.addListener(
  (tabId, info) => {
    const d = dots.get(tabId);
    if (!d) return;
    if (d.frames && info.favIconUrl === d.frames[0]) d.seen = true;
    if (info.status === 'loading') d.inTitle = d.seen = false;
    else if (info.status === 'complete') setTimeout(() => dotShow(tabId), 500);
  },
  { properties: ['status', 'favIconUrl'] },
);

// Titles without the dot a strict page shows in front of them.
const titleOf = (tab) => (dots.has(tab.id) ? String(tab.title || '').replace(/^[●○] /, '') : tab.title);

// Screenshots and GIF frames are taken without Fox Bridge's own overlay.
async function withoutOverlay(tabId, fn) {
  await Promise.race([browser.tabs.sendMessage(tabId, { op: 'presence_hide' }).catch(() => {}), sleep(500)]);
  await sleep(30);
  try {
    return await fn();
  } finally {
    browser.tabs.sendMessage(tabId, { op: 'presence_show' }).catch(() => {});
  }
}

function session(client) {
  let s = sessions.get(client);
  if (!s) {
    const used = new Set([...sessions.values()].map((x) => x.color));
    s = { label: '', color: GROUP_COLORS.find((c) => !used.has(c)) || 'orange', groups: new Map() };
    sessions.set(client, s);
  }
  return s;
}

const sessionLabel = (client) => (sessions.get(client) || {}).label || '';
const groupTitle = (client) => (sessionLabel(client) ? `Claude · ${sessionLabel(client)}` : 'Claude');

function uniqueLabel(label, client) {
  const base = String(label || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!base) return '';
  const taken = new Set([...sessions].filter(([c]) => c !== client).map(([, x]) => x.label));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
}

// Put a tab this session opened into the session's named tab group in its window.
async function joinGroup(tab, client) {
  if (!browser.tabs.group || !browser.tabGroups) return;
  const s = session(client);
  try {
    let gid = s.groups.get(tab.windowId);
    if (gid != null && !(await browser.tabGroups.get(gid).catch(() => null))) gid = null;
    if (gid != null) {
      await browser.tabs.group({ groupId: gid, tabIds: [tab.id] });
      return;
    }
    // After an update or reload of the add-on, carry on in the group the session had.
    const same = (await browser.tabGroups.query({ windowId: tab.windowId })).find((g) => g.title === groupTitle(client));
    gid = await browser.tabs.group(same ? { groupId: same.id, tabIds: [tab.id] } : { tabIds: [tab.id] });
    s.groups.set(tab.windowId, gid);
    await browser.tabGroups.update(gid, { title: groupTitle(client), color: s.color });
  } catch {
    // Grouping is a convenience; the tab works without it.
  }
}

async function retitleGroups(client) {
  for (const gid of session(client).groups.values()) {
    await browser.tabGroups.update(gid, { title: groupTitle(client) }).catch(() => {});
  }
}

// Opens a tab for a session (tabs_create, navigate newTab, tabs_context createIfEmpty).
async function openTab({ url, container, active = true }, client) {
  const cookieStoreId = await resolveContainer(container);
  const opts = { active: active !== false };
  if (cookieStoreId) opts.cookieStoreId = cookieStoreId;
  if (url) {
    opts.url = normalizeUrl(url);
    blockCheck(opts.url);
  }
  // The first load starts before the tab id is known, so register its early
  // console capture now and hand it to the tab once created.
  const preKey = `new:${Date.now()}:${Math.random()}`;
  if (opts.url) await registerEarly(preKey, opts.url, cookieStoreId || 'firefox-default', false);
  const tab = await browser.tabs.create(opts);
  const pre = earlyCapture.get(preKey);
  if (pre) {
    earlyCapture.delete(preKey);
    clearTimeout(pre.timer);
    const key = `${tab.id}:0`;
    if (earlyCapture.has(key)) {
      if (pre.reg) pre.reg.unregister().catch(() => {});
    } else {
      pre.timer = setTimeout(() => dropEarly(key), 30000);
      earlyCapture.set(key, pre);
    }
  }
  adopt(tab, client);
  await joinGroup(tab, client);
  if (url) await waitForLoad(tab.id, 30000);
  const t = await browser.tabs.get(tab.id).catch(() => tab);
  touch(t, client);
  const note = url ? await reachNote(t.id) : '';
  return { tab: t, text: `Opened tab ${t.id} in ${await containerLabel(t)}: ${t.url}\nTitle: ${titleOf(t)}\nIt is now this session's current tab.${note}` };
}

// ---- site permissions -----------------------------------------------------------------

function hostOf(url) {
  try {
    const u = new URL(url);
    return /^(https?|wss?|ftp):$/.test(u.protocol) ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function siteMatch(host, pattern) {
  let p = String(pattern || '').trim().toLowerCase();
  if (!p || !host) return false;
  p = p.replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '');
  if (p.startsWith('*.')) p = p.slice(2);
  return host === p || host.endsWith('.' + p);
}

const isBlocked = (host) => !!host && sites.blocked.some((p) => siteMatch(host, p));
const isAllowed = (host) => !!host && sites.allowed.some((p) => siteMatch(host, p));

function blockCheck(url) {
  const host = hostOf(url);
  if (isBlocked(host)) {
    throw new Error(`The user blocked Fox Bridge on ${host}. Don't work on this site: ask the user to do this step themselves.`);
  }
}

async function checkSite(tab, client) {
  const host = hostOf(tab.url);
  if (!host) return;
  blockCheck(tab.url);
  if (sites.mode !== 'ask' || isAllowed(host)) return;
  const answer = await askUser(
    tab,
    {
      kind: 'permission',
      title: 'Allow Claude on this site?',
      message: `A Claude Code session (${groupTitle(client)}) wants to read and act on ${host}.`,
      buttons: [
        { id: 'allow', label: `Allow on ${host}`, primary: true },
        { id: 'deny', label: 'Decline' },
      ],
    },
    120000,
    client,
    `permission:${host}`,
  );
  if (answer === 'allow') {
    if (!isAllowed(host)) sites.allowed.push(host);
    await browser.storage.local.set({ sites });
    return;
  }
  if (answer === 'deny') throw new Error(`The user declined to let Claude act on ${host}.`);
  throw new Error(
    `The user didn't answer the request to act on ${host} (${answer}). Ask them in chat; they can also allow sites from the Fox Bridge toolbar button.`,
  );
}

// ---- requests to the user (banners in the page) ------------------------------------

function askUser(tab, spec, timeoutMs, client, key) {
  const existing = banners.get(tab.id);
  if (existing && existing.key === key) return existing.promise;
  if (existing) finishBanner(tab.id, 'replaced');
  const id = `b${nextBanner++}`;
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const entry = { id, key, client, spec: { ...spec, id }, resolve, promise, timer: 0 };
  entry.timer = setTimeout(() => finishBanner(tab.id, 'timeout'), timeoutMs);
  banners.set(tab.id, entry);
  sendBanner(tab.id, entry);
  return promise;
}

function sendBanner(tabId, entry) {
  browser.tabs.sendMessage(tabId, { op: 'banner_show', spec: entry.spec }, { frameId: 0 }).catch(() => {});
}

function finishBanner(tabId, answer) {
  const b = banners.get(tabId);
  if (!b) return;
  banners.delete(tabId);
  clearTimeout(b.timer);
  browser.tabs.sendMessage(tabId, { op: 'banner_hide', id: b.id }, { frameId: 0 }).catch(() => {});
  b.resolve(answer);
}

function notify(title, message, tabId) {
  if (!browser.notifications) return;
  browser.notifications
    .create(`foxbridge-${tabId ?? 'x'}-${Date.now()}`, { type: 'basic', title, message: String(message).slice(0, 300), iconUrl: 'icons/icon-96.png' })
    .catch(() => {});
}

// ---- switch_browser pairing ------------------------------------------------------------

function finishPair(answer) {
  const p = pairing.pending;
  if (!p) return;
  pairing.pending = null;
  clearTimeout(p.timer);
  p.resolve(answer);
  badge();
}

const displayName = () => browserName || `Firefox ${(/Firefox\/([\d.]+)/.exec(navigator.userAgent) || [])[1] || ''}`.trim();

function waitForLoad(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let sawLoading = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      browser.tabs.onUpdated.removeListener(onUpdated);
      clearInterval(timer);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      else if (info.status === 'complete' && sawLoading) finish();
    };
    browser.tabs.onUpdated.addListener(onUpdated, { tabId, properties: ['status'] });
    const timer = setInterval(async () => {
      const t = await browser.tabs.get(tabId).catch(() => null);
      if (!t) return finish();
      if (t.status === 'loading') sawLoading = true;
      const age = Date.now() - start;
      if (age > timeout) return finish();
      if (t.status === 'complete' && (sawLoading || age > 1500)) finish();
    }, 200);
  });
}

// After an action, wait for a navigation it started.
async function settle(tabId) {
  await sleep(150);
  const t = await browser.tabs.get(tabId).catch(() => null);
  if (t && t.status === 'loading') await waitForLoad(tabId, 15000);
}

function keepBody(id, entry) {
  bodies.set(id, entry);
  while (bodies.size > MAX_BODIES) bodies.delete(bodies.keys().next().value);
}

function decodeBody(parts, size) {
  const all = new Uint8Array(size);
  let o = 0;
  for (const p of parts) {
    all.set(new Uint8Array(p), o);
    o += p.byteLength;
  }
  if (all.includes(0)) return { binary: true, size };
  return { text: new TextDecoder('utf-8').decode(all), size };
}

function requestBodyText(rb) {
  if (rb.error) return `[${rb.error}]`;
  if (rb.formData) return JSON.stringify(rb.formData).slice(0, REQ_BODY_CAP);
  if (!rb.raw) return undefined;
  const out = [];
  let size = 0;
  for (const part of rb.raw) {
    if (part.file) out.push(`[file ${part.file}]`);
    else if (part.bytes && size < REQ_BODY_CAP) {
      const bytes = new Uint8Array(part.bytes).slice(0, REQ_BODY_CAP - size);
      size += bytes.length;
      out.push(bytes.includes(0) ? `[${part.bytes.byteLength} binary bytes]` : new TextDecoder('utf-8').decode(bytes));
    }
  }
  return out.join('');
}

const frameOfRef = (ref) => {
  const m = /^f(\d+)_/.exec(ref || '');
  return m ? Number(m[1]) : 0;
};
const prefixFor = (frameId) => (frameId ? `f${frameId}_` : '');

async function frameCall(tabId, frameId, msg) {
  const payload = { ...msg, prefix: prefixFor(frameId) };
  try {
    return await browser.tabs.sendMessage(tabId, payload, { frameId });
  } catch (e) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(String(e.message))) throw e;
    // Tabs opened before the extension loaded have no content script yet.
    try {
      await browser.tabs.executeScript(tabId, { file: '/content.js', allFrames: true, matchAboutBlank: true });
    } catch (err) {
      throw new Error(`Can't reach this page (${err.message}). ${await unreachableHint(tabId)}`);
    }
    return browser.tabs.sendMessage(tabId, payload, { frameId });
  }
}

// Firefox shows some http(s) responses in its own privileged viewers (JSON, PDF, plain
// images and media) where no extension can run, though the tab keeps the site's URL.
const MOZILLA_SITES = /(^|\.)(addons\.mozilla\.org|addons\.cdn\.mozilla\.net|accounts\.firefox\.com|accounts-static\.cdn\.mozilla\.net|content\.cdn\.mozilla\.net|support\.mozilla\.org|sync\.services\.mozilla\.com)$/;

async function unreachableHint(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (tab && MOZILLA_SITES.test(hostOf(tab.url) || '')) {
    return `Firefox keeps extensions off ${hostOf(tab.url)}, one of Mozilla's protected sites. computer screenshot still works there; ask the user to do anything else on it.`;
  }
  if (tab && /^https?:/i.test(tab.url || '')) {
    return (
      `The tab is at ${tab.url}, so Firefox is most likely showing it in one of its built-in viewers ` +
      '(the JSON viewer for a JSON response, the PDF viewer, or a bare image or media document), which extensions ' +
      "can't read or script. To read a JSON API, open an ordinary page of the same site in the same container and " +
      "fetch it there with javascript_tool, for example: await (await fetch('/path')).json(). computer screenshot may still work."
    );
  }
  return 'Firefox keeps extensions off about: pages, addons.mozilla.org and some other built-in pages.';
}

// After a load: a note for the tool's result if the page is one extensions can't reach.
async function reachNote(tabId) {
  try {
    await frameCall(tabId, 0, { op: 'viewport' });
    return '';
  } catch (e) {
    return `\nNote: ${e.message}`;
  }
}

// Sends a page command, following hand-offs into iframes.
async function pageCall(tab, msg, frameId = 0) {
  let r = await frameCall(tab.id, frameId, msg);
  for (let hops = 0; r && r.delegate && hops < 8; hops++) {
    frameId = r.delegate.frameId;
    r = await frameCall(tab.id, frameId, { ...msg, ...r.delegate.patch });
  }
  if (!r) throw new Error('The page did not answer.');
  if (r.error) throw new Error(r.error);
  return r;
}

async function allFrames(tabId) {
  const frames = await browser.webNavigation.getAllFrames({ tabId }).catch(() => null);
  return (frames && frames.length ? frames : [{ frameId: 0 }]).sort((a, b) => a.frameId - b.frameId);
}

function toCss(tabId, coord) {
  if (!Array.isArray(coord) || coord.length < 2) return null;
  const s = (shots.get(tabId) || {}).scale || 1;
  return { x: coord[0] / s, y: coord[1] / s };
}

// captureTab can fail on a tab Firefox hasn't painted or is busy re-laying out
// ("An unexpected error occurred"): retry, then bring the tab to the front once.
async function capture(tab, opts) {
  try {
    return await browser.tabs.captureTab(tab.id, opts);
  } catch (first) {
    let err = first;
    await sleep(250);
    try {
      return await browser.tabs.captureTab(tab.id, opts);
    } catch (e) {
      err = e;
    }
    const t = await browser.tabs.get(tab.id).catch(() => tab);
    if (!t.active) {
      await browser.tabs.update(tab.id, { active: true }).catch(() => {});
      await sleep(400);
      try {
        return await browser.tabs.captureTab(tab.id, opts);
      } catch (e) {
        err = e;
      }
    }
    throw new Error(
      `Firefox could not capture tab ${tab.id} (${err && err.message}). read_page, find and get_page_text still work; ` +
        'if this repeats, reload the tab (navigate "reload") and try again.',
    );
  }
}

async function imageSize(dataUrl) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const size = { width: bmp.width, height: bmp.height };
  bmp.close();
  return size;
}

// CSS size of the tab's viewport. A background tab can report 0x0 until Firefox
// paints it; a scale-1 capture is in CSS pixels, so its size is the viewport's.
async function viewportSize(tab) {
  const vp = await Promise.race([frameCall(tab.id, 0, { op: 'viewport' }).catch(() => null), sleep(3000).then(() => null)]);
  let w = (vp && vp.width) || tab.width;
  let h = (vp && vp.height) || tab.height;
  if (!w || !h) ({ width: w, height: h } = await imageSize(await capture(tab, { format: 'jpeg', quality: 10, scale: 1 })));
  return { w, h, vp };
}

function keepImage(dataUrl) {
  const id = `screenshot_${nextImage++}`;
  images.set(id, { dataUrl, t: Date.now() });
  while (images.size > 30) images.delete(images.keys().next().value);
  return id;
}

async function screenshot(tab, { scale: shown = 1 } = {}) {
  return withoutOverlay(tab.id, async () => {
    const { w, h } = await viewportSize(tab);
    const scale = Math.min(1, MAX_EDGE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
    const view = Math.min(1, Math.max(0.1, Number(shown) || 1));
    const dataUrl = await capture(tab, { format: 'jpeg', quality: 85, scale: scale * view });
    // Report the image's real size, and map clicks by the full-size frame.
    const img = await imageSize(dataUrl);
    const outW = view === 1 ? img.width : Math.round(w * scale);
    const outH = view === 1 ? img.height : Math.round(h * scale);
    shots.set(tab.id, { scale: outW / w });
    const imageId = keepImage(dataUrl);
    const sized = view === 1 ? '' : ` Shown at ${img.width}x${img.height}; coordinates are in the full ${outW}x${outH} frame.`;
    return {
      content: [
        { type: 'image', data: dataUrl.slice(dataUrl.indexOf(',') + 1), mimeType: 'image/jpeg' },
        {
          type: 'text',
          text: `Screenshot of tab ${tab.id} (${await containerLabel(tab)}), ${outW}x${outH}. Coordinates for clicks are this image's pixels.${sized} imageId: ${imageId}`,
        },
      ],
    };
  });
}

async function zoom(tab, region, shown = 1) {
  if (!Array.isArray(region) || region.length !== 4) throw new Error('region must be [x0, y0, x1, y1] in screenshot pixels.');
  const s = (shots.get(tab.id) || {}).scale || 1;
  const vp = (await frameCall(tab.id, 0, { op: 'viewport' }).catch(() => null)) || { scrollX: 0, scrollY: 0 };
  const [x0, y0, x1, y1] = region.map((v) => Number(v) / s);
  const rw = Math.max(1, x1 - x0);
  const rh = Math.max(1, y1 - y0);
  const outScale = Math.min(4, MAX_EDGE / Math.max(rw, rh)) * Math.min(1, Math.max(0.1, Number(shown) || 1));
  const dataUrl = await withoutOverlay(tab.id, () =>
    capture(tab, {
      format: 'png',
      scale: outScale,
      rect: { x: x0 + vp.scrollX, y: y0 + vp.scrollY, width: rw, height: rh },
    }),
  );
  return {
    content: [
      { type: 'image', data: dataUrl.slice(dataUrl.indexOf(',') + 1), mimeType: 'image/png' },
      {
        type: 'text',
        text: `Zoomed region [${region.join(', ')}] at ${outScale.toFixed(2)}x. Keep using the full screenshot's pixels for clicks.`,
      },
    ],
  };
}

function safeRegex(p) {
  try {
    return new RegExp(p, 'i');
  } catch {
    const esc = String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(esc, 'i');
  }
}

const SERIALIZER = `function (v) {
  let budget = 3000;
  const seen = new WeakSet();
  const fmt = (x, d) => {
    if (--budget < 0) return '[…]';
    if (x === undefined) return '[undefined]';
    if (x === null || typeof x === 'number' || typeof x === 'boolean' || typeof x === 'string') return x;
    if (typeof x === 'bigint') return x.toString() + 'n';
    if (typeof x === 'function') return '[function ' + (x.name || 'anonymous') + ']';
    if (typeof x === 'symbol') return x.toString();
    try { if (typeof Node !== 'undefined' && x instanceof Node) return x.nodeType === 1 ? x.outerHTML.slice(0, 2000) : String(x.textContent).slice(0, 2000); } catch (e) {}
    if (seen.has(x)) return '[circular]';
    seen.add(x);
    if (d > 6) return '[…]';
    if (x instanceof Error) return x.name + ': ' + x.message;
    if (Array.isArray(x) || (typeof NodeList !== 'undefined' && x instanceof NodeList) || (typeof HTMLCollection !== 'undefined' && x instanceof HTMLCollection)) return Array.from(x).slice(0, 300).map((y) => fmt(y, d + 1));
    if (x instanceof Map) return { '[Map]': Array.from(x.entries()).slice(0, 200).map(([k, y]) => [fmt(k, d + 1), fmt(y, d + 1)]) };
    if (x instanceof Set) return { '[Set]': Array.from(x).slice(0, 200).map((y) => fmt(y, d + 1)) };
    const o = {};
    let n = 0;
    for (const k in x) {
      if (n++ >= 200) { o['…'] = 'more keys'; break; }
      try { o[k] = fmt(x[k], d + 1); } catch (e) { o[k] = '[unreadable]'; }
    }
    return o;
  };
  const out = fmt(v, 0);
  return typeof out === 'string' ? out : JSON.stringify(out, null, 2);
}`;

// REPL semantics for javascript_tool, shared by the page world and the isolated world:
// the value of the last expression comes back, with or without top-level await.
// Parse checks (Function constructors) never run the code, so it runs exactly once.
const RUNNER = `async (__src, __ev) => {
  const AF = Object.getPrototypeOf(async function () {}).constructor;
  const ok = (body, isAsync) => {
    try { isAsync ? new AF(body) : new Function(body); return true; }
    catch (e) { if (e instanceof SyntaxError) return false; throw e; }
  };
  if (ok(__src, false)) {
    try { return await __ev(__src); }
    catch (e) { if (!(e instanceof SyntaxError && /return/i.test(e.message))) throw e; }
    return await __ev('(function () {\\n' + __src + '\\n})()');
  }
  if (ok('return (\\n' + __src + '\\n);', true)) return await __ev('(async () => (\\n' + __src + '\\n))()');
  const t = __src.replace(/[\\s;]+$/, '');
  const cut = Math.max(t.lastIndexOf('\\n'), t.lastIndexOf(';'));
  const head = t.slice(0, cut + 1);
  const last = t.slice(cut + 1).trim();
  const body = head + '\\nreturn (\\n' + last + '\\n);';
  if (last && !/^(?:const|let|var|if|for|while|do|switch|try|return|throw|class|function|async\\s+function|import|export|break|continue)\\b|^[}]|^\\/[\\/*]/.test(last) && ok(body, true)) {
    return await __ev('(async () => {\\n' + body + '\\n})()');
  }
  return await __ev('(async () => {\\n' + __src + '\\n})()');
}`;

// Runs code in the content script's isolated world (used when the page's CSP blocks
// eval). A content script's fetch, XMLHttpRequest and Request have no base URL, so a
// relative URL such as fetch('/api/x') throws "not a valid URL"; the shadows below
// resolve it against the page first. Direct eval keeps them in scope for the code.
function isolatedWrapper(code) {
  return `(async () => {
    const __src = ${JSON.stringify(code)};
    const __ser = ${SERIALIZER};
    const __abs = (u) => (typeof u === 'string' || u instanceof URL ? new URL(String(u), location.href).href : u);
    const fetch = (input, init) => globalThis.fetch(__abs(input), init);
    const Request = class extends globalThis.Request { constructor(input, init) { super(__abs(input), init); } };
    const XMLHttpRequest = class extends globalThis.XMLHttpRequest {
      open(method, url, ...rest) { return super.open(method, __abs(url), ...rest); }
    };
    const __run = ${RUNNER};
    try {
      let v = await __run(__src, (s) => eval(s));
      if (v && typeof v.then === 'function') v = await v;
      return { ok: true, value: __ser(v) };
    } catch (e) { return { ok: false, error: String(e && e.message ? e.name + ': ' + e.message : e) }; }
  })()`;
}

function evalResult(r) {
  if (!r) throw new Error('The script returned nothing readable.');
  if (!r.ok) throw new Error(r.error);
  const v = String(r.value);
  return v.length > 50000 ? v.slice(0, 50000) + '\n… (truncated)' : v;
}

async function openLinkTab(tab, url, client) {
  const t = await browser.tabs.create({ url, cookieStoreId: tab.cookieStoreId, openerTabId: tab.id, index: tab.index + 1 });
  adopt(t, client);
  await joinGroup(t, client);
  await waitForLoad(t.id, 20000);
  touch(t, client);
  return t.id;
}

// ---- GIF recording ------------------------------------------------------------------

function recordable(method, p) {
  if (method === 'navigate') return true;
  return method === 'computer' && p.action !== 'screenshot' && p.action !== 'zoom';
}

function actionLabel(method, p, resultText) {
  const short = (v, n = 32) => {
    const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };
  if (method === 'navigate') {
    if (/^(back|forward|reload)$/i.test(p.url)) return `Navigate ${p.url.toLowerCase()}`;
    try {
      const u = new URL(normalizeUrl(p.url));
      return `Go to ${short(u.hostname + u.pathname, 50)}`;
    } catch {
      return 'Navigate';
    }
  }
  if (p.action_summary) return short(p.action_summary, 60);
  const named = (/^(?:Clicked|Double-clicked|Triple-clicked|Right-clicked|Hovered) <[^>]*> "([^"]*)"/.exec(resultText || '') || [])[1];
  switch (p.action) {
    case 'left_click':
      return named ? `Click "${short(named)}"` : 'Click';
    case 'double_click':
      return named ? `Double-click "${short(named)}"` : 'Double-click';
    case 'triple_click':
      return 'Triple-click';
    case 'right_click':
      return 'Right-click';
    case 'hover':
      return named ? `Hover "${short(named)}"` : 'Hover';
    case 'type':
      return `Type "${short(p.text, 28)}"`;
    case 'key':
      return `Press ${short(p.text, 30)}`;
    case 'scroll':
      return `Scroll ${p.scroll_direction || 'down'}`;
    case 'scroll_to':
      return 'Scroll to element';
    case 'left_click_drag':
      return 'Drag';
    case 'wait':
      return '';
    default:
      return p.action || '';
  }
}

async function recordFrame(client, method, p, result) {
  const rec = recordings.get(client);
  if (!rec || !rec.on || rec.frames.length >= MAX_FRAMES) return;
  const tabId = p.tabId ?? sessionTab.get(client);
  const tab = tabId == null ? null : await browser.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  const resultText = typeof result === 'string' ? result : '';
  try {
    const frame = await withoutOverlay(tab.id, async () => {
      const { w } = await viewportSize(tab);
      const cssScale = Math.min(1, 960 / w);
      return { dataUrl: await capture(tab, { format: 'jpeg', quality: 80, scale: cssScale }), cssScale };
    });
    frame.t = Date.now();
    frame.label = actionLabel(method, p, resultText);
    if (method === 'computer') {
      const at = /at \((-?\d+), (-?\d+)\)/.exec(resultText);
      const pt = p.coordinate ? toCss(tab.id, p.coordinate) : at ? { x: Number(at[1]), y: Number(at[2]) } : null;
      if (pt && /click/.test(p.action) && p.action !== 'left_click_drag') frame.click = pt;
      if (p.action === 'left_click_drag') {
        const a = toCss(tab.id, p.start_coordinate);
        const b = toCss(tab.id, p.coordinate);
        if (a && b) frame.drag = [a, b];
      }
    }
    rec.frames.push(frame);
  } catch {
    // A frame we can't capture (a privileged page) is skipped.
  }
}

function base64Of(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

async function toPng(dataUrl) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close();
  return blobToDataUrl(await c.convertToBlob({ type: 'image/png' }));
}

// ---- commands ---------------------------------------------------------------

const COMMANDS = {
  async containers_list() {
    const list = await containerList();
    const tabs = await browser.tabs.query({});
    const count = (id) => tabs.filter((t) => t.cookieStoreId === id).length;
    const lines = [`(no container)  cookieStoreId=firefox-default  tabs=${count('firefox-default')}`];
    for (const c of list) lines.push(`${c.name}  cookieStoreId=${c.cookieStoreId}  color=${c.color}  icon=${c.icon}  tabs=${count(c.cookieStoreId)}`);
    return lines.join('\n');
  },

  async containers_create({ name, color = 'blue', icon = 'circle' }) {
    if (!name) throw new Error('name is required.');
    const existing = (await containerList()).find((c) => c.name.toLowerCase() === String(name).toLowerCase());
    if (existing) return `Container "${existing.name}" already exists (${existing.cookieStoreId}).`;
    const c = await browser.contextualIdentities.create({ name: String(name), color, icon });
    return `Created container "${c.name}" (${c.cookieStoreId}).`;
  },

  async session_hello({ label }, client) {
    session(client).label = uniqueLabel(label, client);
    return `Session "${groupTitle(client)}".`;
  },

  async session_name({ name }, client) {
    if (!name || !String(name).trim()) throw new Error('name is required.');
    session(client).label = uniqueLabel(name, client);
    await retitleGroups(client);
    const tab = sessionTab.get(client);
    if (tab != null) browser.tabs.sendMessage(tab, { op: 'presence', label: sessionLabel(client) }, { frameId: 0 }).catch(() => {});
    return `This session's tab group is now named "${groupTitle(client)}".`;
  },

  async tabs_context({ container, createIfEmpty }, client) {
    const filter = await resolveContainer(container);
    const names = new Map((await containerList()).map((c) => [c.cookieStoreId, c.name]));
    const groupNames = new Map();
    if (browser.tabGroups) for (const g of await browser.tabGroups.query({}).catch(() => [])) groupNames.set(g.id, g.title || '(unnamed group)');
    const mineGroups = new Set(session(client).groups.values());
    let created = '';
    const cur = sessionTab.get(client);
    const curTab = cur == null ? null : await browser.tabs.get(cur).catch(() => null);
    if (createIfEmpty && !curTab) created = (await openTab({}, client)).text + '\n\n';
    let tabs = (await browser.tabs.query({})).filter((t) => !filter || t.cookieStoreId === filter);
    tabs = [...tabs.filter((t) => mineGroups.has(t.groupId)), ...tabs.filter((t) => !mineGroups.has(t.groupId))];
    const mine = sessionTab.get(client);
    const lines = tabs.map((t) => {
      const c = names.get(t.cookieStoreId) || (t.cookieStoreId === 'firefox-default' ? 'none' : t.cookieStoreId);
      const g = t.groupId != null && t.groupId !== -1 ? ` group="${groupNames.get(t.groupId) || t.groupId}"` : '';
      const flags = [
        t.active && 'active',
        t.id === mine && 'your current tab',
        mineGroups.has(t.groupId) && "in this session's group",
        t.incognito && 'private',
      ].filter(Boolean);
      return `tabId=${t.id} window=${t.windowId} container="${c}"${g}${flags.length ? ` [${flags.join(', ')}]` : ''}\n  title: ${titleOf(t)}\n  url: ${t.url}`;
    });
    let out = `${created}This session's tab group: "${groupTitle(client)}".\n${lines.join('\n') || 'No tabs.'}`;
    if (mine == null) out += '\n(This session has no current tab yet: open one with tabs_create or navigate {newTab: true}, or pass a tabId.)';
    return out;
  },

  async tabs_create({ url, container, active = true }, client) {
    return (await openTab({ url, container, active }, client)).text;
  },

  async tabs_select({ tabId }, client) {
    if (tabId == null) throw new Error('tabId is required.');
    const t = await browser.tabs.update(tabId, { active: true });
    adopt(t, client);
    touch(t, client);
    return `Tab ${t.id} (${await containerLabel(t)}) is now this session's current tab: ${titleOf(t)}\n${t.url}`;
  },

  async tabs_close({ tabId }) {
    if (tabId == null) throw new Error('tabId is required.');
    await browser.tabs.remove(tabId);
    for (const [c, id] of sessionTab) if (id === tabId) sessionTab.delete(c);
    return `Closed tab ${tabId}.`;
  },

  async navigate({ url, tabId, newTab, container }, client) {
    if (!url) throw new Error('url is required.');
    const u = String(url).trim();
    const historyMove = /^(back|forward|reload)$/i.test(u);
    if (!historyMove && (newTab || (tabId == null && sessionTab.get(client) == null))) {
      return (await openTab({ url: u, container }, client)).text;
    }
    const tab = await getTab({ tabId }, client, { check: false });
    if (!historyMove) blockCheck(normalizeUrl(u));
    const loaded = waitForLoad(tab.id, 30000);
    if (/^back$/i.test(u)) await browser.tabs.goBack(tab.id);
    else if (/^forward$/i.test(u)) await browser.tabs.goForward(tab.id);
    else if (/^reload$/i.test(u)) await browser.tabs.reload(tab.id);
    else await browser.tabs.update(tab.id, { url: normalizeUrl(u) });
    await loaded;
    const t = await browser.tabs.get(tab.id);
    return `Tab ${t.id} (${await containerLabel(t)}) is at ${t.url}\nTitle: ${titleOf(t)}${await reachNote(t.id)}`;
  },

  async computer(p, client) {
    const tab = await getTab(p, client);
    const a = p.action;
    let r;
    switch (a) {
      case 'screenshot':
        return screenshot(tab, { scale: p.scale });
      case 'zoom':
        return zoom(tab, p.region, p.scale);
      case 'wait': {
        const s = Math.min(Math.max(Number(p.duration ?? 1), 0), 30);
        await sleep(s * 1000);
        return `Waited ${s}s.`;
      }
      case 'left_click':
      case 'right_click':
      case 'double_click':
      case 'triple_click':
      case 'hover': {
        const pt = toCss(tab.id, p.coordinate);
        if (!pt && !p.ref) throw new Error(`${a} needs coordinate or ref.`);
        r = await pageCall(tab, { op: 'pointer', action: a, x: pt && pt.x, y: pt && pt.y, ref: p.ref, modifiers: p.modifiers }, p.ref ? frameOfRef(p.ref) : 0);
        if (r.openTab) {
          const id = await openLinkTab(tab, r.openTab, client);
          return `${r.text}\nThe link opened in new tab ${id} (same container), now this session's current tab.`;
        }
        if (a !== 'hover') await settle(tab.id);
        return r.text;
      }
      case 'left_click_drag': {
        const s = toCss(tab.id, p.start_coordinate);
        const e = toCss(tab.id, p.coordinate);
        if (!s || !e) throw new Error('left_click_drag needs start_coordinate and coordinate.');
        r = await pageCall(tab, { op: 'drag', x1: s.x, y1: s.y, x2: e.x, y2: e.y });
        return r.text;
      }
      case 'type':
        if (p.text == null) throw new Error('type needs text.');
        r = await pageCall(tab, { op: 'type', text: String(p.text) });
        await settle(tab.id);
        return r.text;
      case 'key':
        if (!p.text) throw new Error('key needs text, e.g. "Enter" or "ctrl+a".');
        r = await pageCall(tab, { op: 'key', keys: String(p.text), repeat: p.repeat || 1 });
        await settle(tab.id);
        return r.text;
      case 'scroll': {
        const pt = toCss(tab.id, p.coordinate);
        let msg = { op: 'scroll', x: pt && pt.x, y: pt && pt.y, ref: p.ref, direction: p.scroll_direction || 'down', amount: p.scroll_amount || 3 };
        let frameId = p.ref ? frameOfRef(p.ref) : 0;
        const chain = [];
        r = await frameCall(tab.id, frameId, msg);
        while (r && r.delegate && chain.length < 8) {
          chain.push({ frameId, msg });
          frameId = r.delegate.frameId;
          msg = { ...msg, ...r.delegate.patch };
          r = await frameCall(tab.id, frameId, msg);
        }
        // Like a real wheel: when the frame under the pointer can't scroll, its parent does.
        while (r && r.cantScroll && chain.length) {
          const up = chain.pop();
          r = await frameCall(tab.id, up.frameId, { ...up.msg, noDelegate: true });
        }
        if (!r) throw new Error('The page did not answer.');
        if (r.error) throw new Error(r.error);
        return r.text;
      }
      case 'scroll_to':
        if (!p.ref) throw new Error('scroll_to needs ref.');
        r = await pageCall(tab, { op: 'scroll_to', ref: p.ref }, frameOfRef(p.ref));
        return r.text;
      default:
        throw new Error(`Unknown action: ${a}`);
    }
  },

  async read_page(p, client) {
    const tab = await getTab(p, client);
    const filter = p.filter === 'interactive' ? 'interactive' : 'all';
    const max = p.max_chars || 50000;
    const opts = { op: 'tree', filter, depth: p.depth };
    if (p.ref_id) {
      const r = await pageCall(tab, { ...opts, refId: p.ref_id, maxChars: max }, frameOfRef(p.ref_id));
      return r.text;
    }
    let out = `Tab ${tab.id} (${await containerLabel(tab)}): ${titleOf(tab)}\n${tab.url}\n`;
    for (const f of await allFrames(tab.id)) {
      if (out.length >= max) break;
      const r = await frameCall(tab.id, f.frameId, { ...opts, maxChars: max - out.length }).catch(() => null);
      if (!r || r.error || !r.text || !r.text.trim()) continue;
      out += f.frameId === 0 ? r.text : `\n--- iframe (frame ${f.frameId}) ${f.url}\n${r.text}`;
    }
    return out;
  },

  async find({ query, tabId }, client) {
    if (!query) throw new Error('query is required.');
    const tab = await getTab({ tabId }, client);
    const lines = [];
    let more = 0;
    for (const f of await allFrames(tab.id)) {
      if (lines.length >= 20) break;
      const r = await frameCall(tab.id, f.frameId, { op: 'find', query, limit: 20 - lines.length }).catch(() => null);
      if (r && r.matches) lines.push(...r.matches.map((m) => (f.frameId ? `${m}  (frame ${f.frameId})` : m)));
      if (r && r.total > r.matches.length) more += r.total - r.matches.length;
    }
    if (!lines.length) return `Nothing matches "${query}".`;
    return lines.join('\n') + (more ? `\n(${more} more matches: use a more specific query, or read_page with ref_id.)` : '');
  },

  async form_input({ ref, value, tabId, action_summary }, client) {
    if (!ref) throw new Error('ref is required.');
    const tab = await getTab({ tabId, action_summary }, client);
    const r = await pageCall(tab, { op: 'form_input', ref, value }, frameOfRef(ref));
    return r.text;
  },

  async get_page_text({ max_chars, tabId }, client) {
    const tab = await getTab({ tabId }, client);
    const r = await pageCall(tab, { op: 'text', maxChars: max_chars || 50000 });
    return r.text;
  },

  async javascript_tool({ text: code, world = 'page', tabId }, client) {
    if (!code) throw new Error('text (the code) is required.');
    if (!allowJs) {
      throw new Error(
        'Running JavaScript is turned off in Fox Bridge. Ask the user to tick "Let Claude run JavaScript in pages" in Settings under the Fox Bridge toolbar button, or use read_page, find, get_page_text and read_network_requests instead.',
      );
    }
    const tab = await getTab({ tabId }, client);
    let note = '';
    if (world !== 'isolated') {
      const r = await frameCall(tab.id, 0, { op: 'eval_page', code, serializer: SERIALIZER, runner: RUNNER });
      if (r && !r.blocked) return evalResult(r);
      note = "\n(The page's Content-Security-Policy blocks eval, so this ran in the extension's isolated world: the DOM is visible, page JavaScript variables are not.)";
    }
    const [r] = await browser.tabs.executeScript(tab.id, { code: isolatedWrapper(code), frameId: 0 });
    try {
      return evalResult(r) + note;
    } catch (e) {
      throw new Error(e.message + note);
    }
  },

  async read_console_messages({ limit = 100, onlyErrors, pattern, clear, tabId }, client) {
    const tab = await getTab({ tabId }, client);
    let entries = [];
    let capturing = true;
    for (const f of await allFrames(tab.id)) {
      const r = await frameCall(tab.id, f.frameId, { op: 'console', clear: !!clear }).catch(() => null);
      if (!r || !r.entries) continue;
      if (f.frameId === 0) capturing = r.wasCapturing;
      entries.push(...r.entries.map((e) => ({ ...e, frame: f.frameId })));
    }
    entries.sort((a, b) => a.t - b.t);
    if (onlyErrors) entries = entries.filter((e) => e.level === 'error' || e.level === 'exception');
    if (pattern) {
      const re = safeRegex(pattern);
      entries = entries.filter((e) => re.test(e.text));
    }
    entries = entries.slice(-limit);
    const lines = entries.map(
      (e) => `[${new Date(e.t).toISOString().slice(11, 23)}] ${e.level}${e.frame ? ` (frame ${e.frame})` : ''}: ${e.text}`,
    );
    let out = lines.join('\n') || 'No console messages captured.';
    if (!capturing) out += '\nConsole capture was off in this tab and is on now: reload or repeat the action to capture messages.';
    return out;
  },

  async read_network_requests({ limit = 100, urlPattern, requestId, max_chars = 50000, clear, tabId }, client) {
    const tab = await getTab({ tabId }, client);
    const line = (r) => {
      const status = r.status != null ? r.status : r.error ? `ERR ${r.error}` : 'pending';
      const marks = [r.fromCache && 'cache', bodies.has(r.id) && 'body', r.reqBody && 'request body'].filter(Boolean);
      return `[id ${r.id}] ${r.method} ${status} ${r.type} ${r.url}${r.ms != null ? ` (${r.ms} ms)` : ''}${marks.length ? ` [${marks.join(', ')}]` : ''}`;
    };
    if (requestId != null) {
      const id = String(requestId);
      const r = [...network.values()].flat().find((x) => x.id === id);
      if (!r) throw new Error(`No request with id ${id}. Call read_network_requests without requestId for the ids.`);
      const out = [line(r)];
      if (r.reqBody) out.push(`Request body:\n${r.reqBody}`);
      const b = bodies.get(id);
      if (!b) {
        out.push(
          'No response body was kept. Bodies are kept for fetch and XMLHttpRequest calls only, in tabs a session has used, ' +
            `from the first time it used the tab, up to the last ${MAX_BODIES} responses.`,
        );
      } else if (b.error) out.push(`Response body: not readable (${b.error}).`);
      else if (b.binary) out.push(`Response body: ${b.size} bytes of binary data (not shown).`);
      else {
        let text = b.text;
        const cutNote = text.length > max_chars ? `\n… (cut at ${max_chars} characters)` : '';
        if (cutNote) text = text.slice(0, max_chars);
        out.push(`Response body${b.truncated ? ` (first ${BODY_CAP / 1024} KB only)` : ''}:\n${text}${cutNote}`);
      }
      return out.join('\n');
    }
    let list = network.get(tab.id) || [];
    if (urlPattern) list = list.filter((r) => r.url.includes(urlPattern));
    list = list.slice(-limit);
    const out = list.map(line).join('\n') || 'No requests recorded for this tab since Fox Bridge started.';
    if (clear) network.set(tab.id, []);
    return out;
  },

  async resize_window({ width, height, tabId }, client) {
    const tab = await getTab({ tabId }, client);
    const win = await browser.windows.get(tab.windowId);
    if (win.state !== 'normal') await browser.windows.update(win.id, { state: 'normal' });
    const w = await browser.windows.update(win.id, { width: Math.round(width), height: Math.round(height) });
    return `Window ${w.id} is now ${w.width}x${w.height}.`;
  },

  async file_upload({ ref, files, tabId }, client) {
    if (!ref) throw new Error('ref is required.');
    const tab = await getTab({ tabId }, client);
    const r = await pageCall(tab, { op: 'upload', ref, files }, frameOfRef(ref));
    return r.text;
  },

  async upload_image({ imageId, ref, coordinate, filename = 'image.png', tabId }, client) {
    const img = images.get(String(imageId || ''));
    if (!img || Date.now() - img.t > IMAGE_TTL) {
      throw new Error(`No screenshot "${imageId}" (ids last ${IMAGE_TTL / 60000} minutes). Take a new screenshot and use its imageId.`);
    }
    if (!ref === !coordinate) throw new Error('Give either ref (a file input or drop target) or coordinate (a drop point), not both.');
    const tab = await getTab({ tabId }, client);
    const png = !/\.jpe?g$/i.test(filename);
    const dataUrl = png ? await toPng(img.dataUrl) : img.dataUrl;
    const file = { name: String(filename), type: png ? 'image/png' : 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
    if (ref) return (await pageCall(tab, { op: 'upload', ref, files: [file] }, frameOfRef(ref))).text;
    const pt = toCss(tab.id, coordinate);
    if (!pt) throw new Error('coordinate must be [x, y] in the latest screenshot of this tab.');
    return (await pageCall(tab, { op: 'drop_files', x: pt.x, y: pt.y, files: [file] })).text;
  },

  async gif_creator({ action, filename, options }, client) {
    let rec = recordings.get(client);
    if (!rec) recordings.set(client, (rec = { on: false, frames: [] }));
    switch (action) {
      case 'start_recording':
        rec.on = true;
        return `Recording (${rec.frames.length} frame(s) kept so far). Every computer action except screenshot and zoom, and every navigate, adds a frame; use computer wait for a frame of the page as it is (for example first and last).`;
      case 'stop_recording':
        rec.on = false;
        return `Stopped recording with ${rec.frames.length} frame(s). export makes the GIF; clear discards the frames.`;
      case 'clear':
        rec.frames = [];
        return `Discarded the frames${rec.on ? '; still recording' : ''}.`;
      case 'export': {
        if (!rec.frames.length) throw new Error('No frames recorded. start_recording, act, then export.');
        const { bytes, width, height } = await FoxBridgeGif.encode(rec.frames, options || {});
        const name = filename || `recording-${new Date().toISOString().replace(/[:.]/g, '-')}.gif`;
        return {
          content: [{ type: 'text', text: `GIF of ${rec.frames.length} frame(s), ${width}x${height}, ${Math.round(bytes.length / 1024)} KB.` }],
          file: { name, data: base64Of(bytes), mimeType: 'image/gif' },
        };
      }
      default:
        throw new Error('action must be start_recording, stop_recording, export or clear.');
    }
  },

  async request_user_action({ message, ref, timeout_seconds = 300, bring_to_front = true, tabId }, client) {
    if (!message || !String(message).trim()) throw new Error('message is required: tell the user what to do.');
    const tab = await getTab({ tabId }, client, { check: false });
    const secs = Math.min(1800, Math.max(2, Math.round(Number(timeout_seconds) || 300)));
    if (bring_to_front !== false) {
      await browser.tabs.update(tab.id, { active: true }).catch(() => {});
      await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    notify('Claude needs your help in Firefox', message, tab.id);
    const answer = await askUser(
      tab,
      {
        kind: 'handoff',
        title: `Claude needs your help · ${groupTitle(client)}`,
        message: String(message),
        ref,
        buttons: [
          { id: 'done', label: 'Done', primary: true },
          { id: 'cant', label: "I can't do this" },
        ],
      },
      secs * 1000,
      client,
      `handoff:${nextBanner}`,
    );
    const said =
      {
        done: 'The user clicked Done.',
        cant: 'The user clicked "I can\'t do this".',
        timeout: `No answer within ${secs} s; the request was withdrawn.`,
        closed: 'The tab was closed before the user answered.',
        replaced: 'Another request in this tab replaced this one.',
        gone: 'The session ended.',
        stopped: 'The user pressed Stop.',
      }[answer] || `Answer: ${answer}`;
    const t = await browser.tabs.get(tab.id).catch(() => null);
    return said + (t ? `\nThe tab is at ${t.url}\nTitle: ${titleOf(t)}` : '');
  },

  // switch_browser: wait for the user to pick this Firefox from the toolbar popup.
  async pair_request({ label }, client) {
    if (pairing.pending) finishPair('replaced');
    const answer = await new Promise((resolve) => {
      pairing.pending = { client, label: String(label || ''), resolve, timer: setTimeout(() => finishPair('timeout'), 115000) };
      badge();
      notify(
        'Claude Code wants to use this Firefox',
        `${label ? `"${label}"` : 'A Claude Code session'} asks to use this Firefox. Click the Fox Bridge toolbar button to answer.`,
      );
    });
    if (answer !== 'accept') throw new Error(`Not chosen (${answer}).`);
    return `The user chose this Firefox (${displayName()}).`;
  },
};

// ---- events -------------------------------------------------------------------

function popupState() {
  return {
    ...state,
    port: undefined,
    version: VERSION,
    name: displayName(),
    customName: browserName,
    sites,
    allowJs,
    pairing: pairing.pending ? { label: pairing.pending.label } : null,
    sessions: [...sessions.values()].map((x) => x.label || 'Claude'),
  };
}

function setPaused(paused, reason) {
  state.paused = !!paused;
  state.pauseReason = paused ? reason || 'toolbar' : '';
  if (paused) for (const id of [...dots.keys()]) dotOff(id);
  browser.storage.local.set({ paused: state.paused, pauseReason: state.pauseReason });
  badge();
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== 'string') return undefined;
  const fromPage = !!sender.tab;
  if (msg.type === 'content:hello') {
    if (fromPage && sender.frameId === 0) {
      const b = banners.get(sender.tab.id);
      if (b) setTimeout(() => sendBanner(sender.tab.id, b), 50);
    }
    return Promise.resolve({ capture: !!(sender.tab && agentTabs.has(sender.tab.id)) });
  }
  if (msg.type === 'presence:stop' && fromPage) {
    setPaused(true, 'stop');
    for (const tabId of [...banners.keys()]) finishBanner(tabId, 'stopped');
    return Promise.resolve({ ok: true });
  }
  if (msg.type === 'banner:answer' && fromPage) {
    const b = banners.get(sender.tab.id);
    if (b && b.id === msg.id) finishBanner(sender.tab.id, String(msg.button));
    return Promise.resolve({ ok: true });
  }
  // The rest come from the toolbar popup only.
  if (fromPage || !msg.type.startsWith('popup:')) return undefined;
  if (msg.type === 'popup:get') return Promise.resolve(popupState());
  if (msg.type === 'popup:pause') {
    setPaused(msg.paused, 'toolbar');
    return Promise.resolve(popupState());
  }
  if (msg.type === 'popup:pair') {
    finishPair(msg.accept ? 'accept' : 'declined');
    return Promise.resolve(popupState());
  }
  if (msg.type === 'popup:sites') {
    const list = (v) => [...new Set(String(v || '').split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
    sites.mode = msg.mode === 'ask' ? 'ask' : 'act';
    sites.blocked = list(msg.blocked);
    sites.allowed = list(msg.allowed);
    if (typeof msg.allowJs === 'boolean') allowJs = msg.allowJs;
    browser.storage.local.set({ sites, allowJs });
    return Promise.resolve(popupState());
  }
  if (msg.type === 'popup:name') {
    browserName = String(msg.name || '').trim().slice(0, 60);
    browser.storage.local.set({ browserName });
    if (state.port) state.port.postMessage({ type: 'rename', name: displayName() });
    return Promise.resolve(popupState());
  }
  return undefined;
});

if (browser.notifications) {
  browser.notifications.onClicked.addListener(async (id) => {
    const m = /^foxbridge-(\d+)-/.exec(id);
    if (!m) return;
    const tab = await browser.tabs.get(Number(m[1])).catch(() => null);
    if (!tab) return;
    await browser.tabs.update(tab.id, { active: true }).catch(() => {});
    await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
  });
}

// Console capture from the first script on, in tabs a session uses. A content
// script can't ask the background page anything synchronously, so while such a tab
// loads a page, a one-off content script registered for that site and container
// sets the flag at document_start. It is removed when the load ends.
const CAPTURE_CODE =
  'globalThis.__foxBridgeCaptureWanted = true; if (globalThis.__foxBridgeStartCapture) globalThis.__foxBridgeStartCapture();';
const earlyCapture = new Map(); // "tab:frame" -> { reg, timer }

function dropEarly(key) {
  const e = earlyCapture.get(key);
  if (!e) return;
  earlyCapture.delete(key);
  clearTimeout(e.timer);
  if (e.reg) e.reg.unregister().catch(() => {});
}

async function registerEarly(key, url, cookieStoreId, allFrames) {
  let pattern;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    pattern = `${u.protocol}//${u.hostname}/*`;
  } catch {
    return;
  }
  const existing = earlyCapture.get(key);
  if (existing && existing.pattern === pattern && existing.cookieStoreId === cookieStoreId) return;
  dropEarly(key);
  const entry = { reg: null, pattern, cookieStoreId, timer: setTimeout(() => dropEarly(key), 30000) };
  earlyCapture.set(key, entry);
  try {
    const reg = await browser.contentScripts.register({
      matches: [pattern],
      allFrames,
      runAt: 'document_start',
      cookieStoreId,
      js: [{ code: CAPTURE_CODE }],
    });
    if (earlyCapture.get(key) === entry) entry.reg = reg;
    else reg.unregister().catch(() => {});
  } catch {
    // Capture still starts when the content script says hello.
  }
}

browser.webNavigation.onBeforeNavigate.addListener(async (d) => {
  if (!agentTabs.has(d.tabId)) return;
  const tab = await browser.tabs.get(d.tabId).catch(() => null);
  if (tab) await registerEarly(`${d.tabId}:${d.frameId}`, d.url, tab.cookieStoreId, d.frameId !== 0);
});
browser.webNavigation.onCompleted.addListener((d) => dropEarly(`${d.tabId}:${d.frameId}`));
browser.webNavigation.onErrorOccurred.addListener((d) => dropEarly(`${d.tabId}:${d.frameId}`));

// Fallback for documents the registration missed.
browser.webNavigation.onCommitted.addListener((d) => {
  if (!agentTabs.has(d.tabId)) return;
  browser.tabs
    .executeScript(d.tabId, { frameId: d.frameId, runAt: 'document_start', matchAboutBlank: true, code: CAPTURE_CODE })
    .catch(() => {});
});

browser.tabs.onRemoved.addListener((id) => {
  network.delete(id);
  shots.delete(id);
  agentTabs.delete(id);
  finishBanner(id, 'closed');
  dotOff(id);
  for (const [c, t] of sessionTab) if (t === id) sessionTab.delete(c);
});

const ALL = { urls: ['<all_urls>'] };
browser.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0) return;
    const rec = { id: d.requestId, url: d.url, method: d.method, type: d.type, start: d.timeStamp };
    if (d.requestBody && agentTabs.has(d.tabId)) rec.reqBody = requestBodyText(d.requestBody);
    if (requests.size > 5000) requests.clear();
    requests.set(d.requestId, rec);
    let list = network.get(d.tabId);
    if (!list) network.set(d.tabId, (list = []));
    list.push(rec);
    if (list.length > 300) list.splice(0, list.length - 300);
  },
  ALL,
  ['requestBody'],
);

// Response bodies of fetch/XMLHttpRequest calls in tabs a session has used. The stream
// filter passes every chunk straight through and keeps a copy of the first BODY_CAP bytes.
browser.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0 || state.paused || !agentTabs.has(d.tabId)) return;
    let f;
    try {
      f = browser.webRequest.filterResponseData(d.requestId);
    } catch (e) {
      return;
    }
    const parts = [];
    let size = 0;
    let done = false;
    const finish = (extra) => {
      if (done) return;
      done = true;
      keepBody(d.requestId, { ...decodeBody(parts, size), ...extra });
    };
    f.ondata = (e) => {
      f.write(e.data);
      if (done) return;
      const room = BODY_CAP - size;
      if (e.data.byteLength <= room) {
        parts.push(e.data);
        size += e.data.byteLength;
      } else {
        if (room > 0) {
          parts.push(e.data.slice(0, room));
          size += room;
        }
        finish({ truncated: true });
        f.disconnect();
      }
    };
    f.onstop = () => {
      finish({});
      try {
        f.close();
      } catch (e) {}
    };
    f.onerror = () => finish({ error: f.error });
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest'] },
  ['blocking'],
);
browser.webRequest.onCompleted.addListener((d) => {
  const r = requests.get(d.requestId);
  if (!r) return;
  r.status = d.statusCode;
  r.ms = Math.round(d.timeStamp - r.start);
  r.fromCache = d.fromCache;
  requests.delete(d.requestId);
}, ALL);
browser.webRequest.onErrorOccurred.addListener((d) => {
  const r = requests.get(d.requestId);
  if (!r) return;
  r.error = d.error;
  r.ms = Math.round(d.timeStamp - r.start);
  requests.delete(d.requestId);
}, ALL);

browser.runtime.onInstalled.addListener(({ reason, previousVersion, temporary }) => {
  const older = (v) => {
    const [a = 0, b = 0] = String(v || '0').split('.').map(Number);
    return a === 0 && b < 3;
  };
  if (temporary || (reason === 'update' && older(previousVersion))) {
    allowJs = true;
    browser.storage.local.set({ allowJs: true });
  }
});

browser.storage.local.get(['paused', 'pauseReason', 'sites', 'browserName', 'allowJs']).then((v) => {
  if (typeof v.allowJs === 'boolean') allowJs = allowJs || v.allowJs;
  state.paused = !!v.paused;
  state.pauseReason = v.pauseReason || (v.paused ? 'toolbar' : '');
  if (v.sites) {
    sites.mode = v.sites.mode === 'ask' ? 'ask' : 'act';
    sites.blocked = Array.isArray(v.sites.blocked) ? v.sites.blocked : [];
    sites.allowed = Array.isArray(v.sites.allowed) ? v.sites.allowed : [];
  }
  browserName = v.browserName || '';
  if (state.port && browserName) state.port.postMessage({ type: 'rename', name: displayName() });
  badge();
});
connect();
