'use strict';
// Claudezilla background page. Holds the native-messaging port to the host, runs
// commands from Claude Code sessions, and keeps per-tab state (screenshot scale,
// network log). Page work happens in content.js.

const HOST = 'fox_bridge';
const VERSION = browser.runtime.getManifest().version;
const MAX_EDGE = 1456; // longest screenshot edge sent to the model
const MAX_PIXELS = 1150000;

const state = { port: null, conn: 'disconnected', detail: '', clients: 0, paused: false };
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
  port.postMessage({ type: 'hello', version: VERSION, userAgent: navigator.userAgent });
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
    return;
  }
  if (msg.id != null && msg.method) runCommand(msg);
}

async function runCommand(msg) {
  let reply;
  try {
    if (state.paused) {
      throw new Error('Claudezilla is paused in Firefox. Ask the user to resume it from the Claudezilla toolbar button.');
    }
    const fn = COMMANDS[msg.method];
    if (!fn) throw new Error(`Unknown command: ${msg.method}`);
    const result = await fn(msg.params || {}, msg.client);
    reply = { id: msg.id, result: typeof result === 'string' ? text(result) : result };
  } catch (e) {
    reply = { id: msg.id, error: String((e && e.message) || e) };
  }
  if (state.port) state.port.postMessage(reply);
}

function badge() {
  let label = '';
  let color = '#6b7280';
  let title = 'Claudezilla: ';
  if (state.paused) {
    label = 'II';
    color = '#b45309';
    title += 'paused';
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

async function getTab(params, client) {
  const id = params.tabId ?? sessionTab.get(client);
  if (id != null) {
    try {
      const t = await browser.tabs.get(id);
      adopt(t, client);
      return t;
    } catch {
      if (params.tabId != null) throw new Error(`No tab with id ${params.tabId}. Call tabs_context for current ids.`);
      sessionTab.delete(client);
    }
  }
  const [t] = await browser.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' });
  if (!t) throw new Error('No open tab. Use tabs_create.');
  adopt(t, client);
  return t;
}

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
async function unreachableHint(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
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

async function capture(tab, opts) {
  try {
    return await browser.tabs.captureTab(tab.id, opts);
  } catch (e) {
    if (tab.active) throw e;
    await browser.tabs.update(tab.id, { active: true });
    await sleep(300);
    return browser.tabs.captureTab(tab.id, opts);
  }
}

async function imageSize(dataUrl) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const size = { width: bmp.width, height: bmp.height };
  bmp.close();
  return size;
}

async function screenshot(tab) {
  const vp = await frameCall(tab.id, 0, { op: 'viewport', hideOverlay: true }).catch(() => null);
  let w = (vp && vp.width) || tab.width;
  let h = (vp && vp.height) || tab.height;
  if (!w || !h) {
    // A background tab can report a 0x0 viewport until Firefox paints it. A scale-1
    // capture is in CSS pixels, so its size is the viewport's.
    ({ width: w, height: h } = await imageSize(await capture(tab, { format: 'jpeg', quality: 10, scale: 1 })));
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
  const dataUrl = await capture(tab, { format: 'jpeg', quality: 85, scale });
  // Report the image's real size, and map clicks by it.
  const { width: outW, height: outH } = await imageSize(dataUrl);
  shots.set(tab.id, { scale: outW / w });
  return {
    content: [
      { type: 'image', data: dataUrl.slice(dataUrl.indexOf(',') + 1), mimeType: 'image/jpeg' },
      {
        type: 'text',
        text: `Screenshot of tab ${tab.id} (${await containerLabel(tab)}), ${outW}x${outH}. Coordinates for clicks are this image's pixels.`,
      },
    ],
  };
}

async function zoom(tab, region) {
  if (!Array.isArray(region) || region.length !== 4) throw new Error('region must be [x0, y0, x1, y1] in screenshot pixels.');
  const s = (shots.get(tab.id) || {}).scale || 1;
  const vp = (await frameCall(tab.id, 0, { op: 'viewport', hideOverlay: true }).catch(() => null)) || { scrollX: 0, scrollY: 0 };
  const [x0, y0, x1, y1] = region.map((v) => Number(v) / s);
  const rw = Math.max(1, x1 - x0);
  const rh = Math.max(1, y1 - y0);
  const outScale = Math.min(4, MAX_EDGE / Math.max(rw, rh));
  const dataUrl = await capture(tab, {
    format: 'png',
    scale: outScale,
    rect: { x: x0 + vp.scrollX, y: y0 + vp.scrollY, width: rw, height: rh },
  });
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
    try {
      let v;
      try { v = eval(__src); }
      catch (e) { if (!(e instanceof SyntaxError)) throw e; v = eval('(async () => {\\n' + __src + '\\n})()'); }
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
  await waitForLoad(t.id, 20000);
  return t.id;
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

  async tabs_context({ container }, client) {
    const filter = await resolveContainer(container);
    const names = new Map((await containerList()).map((c) => [c.cookieStoreId, c.name]));
    const tabs = (await browser.tabs.query({})).filter((t) => !filter || t.cookieStoreId === filter);
    const mine = sessionTab.get(client);
    const lines = tabs.map((t) => {
      const c = names.get(t.cookieStoreId) || (t.cookieStoreId === 'firefox-default' ? 'none' : t.cookieStoreId);
      const flags = [t.active && 'active', t.id === mine && 'your current tab', t.incognito && 'private'].filter(Boolean);
      return `tabId=${t.id} window=${t.windowId} container="${c}"${flags.length ? ` [${flags.join(', ')}]` : ''}\n  title: ${t.title}\n  url: ${t.url}`;
    });
    let out = lines.join('\n') || 'No tabs.';
    if (mine == null) out += '\n(This session has no current tab yet: tools without tabId use the active tab of the last focused window.)';
    return out;
  },

  async tabs_create({ url, container, active = true }, client) {
    const cookieStoreId = await resolveContainer(container);
    const opts = { active: active !== false };
    if (cookieStoreId) opts.cookieStoreId = cookieStoreId;
    if (url) opts.url = normalizeUrl(url);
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
    if (url) await waitForLoad(tab.id, 30000);
    const t = await browser.tabs.get(tab.id).catch(() => tab);
    const note = url ? await reachNote(t.id) : '';
    return `Opened tab ${t.id} in ${await containerLabel(t)}: ${t.url}\nTitle: ${t.title}\nIt is now this session's current tab.${note}`;
  },

  async tabs_select({ tabId }, client) {
    if (tabId == null) throw new Error('tabId is required.');
    const t = await browser.tabs.update(tabId, { active: true });
    adopt(t, client);
    return `Tab ${t.id} (${await containerLabel(t)}) is now this session's current tab: ${t.title}\n${t.url}`;
  },

  async tabs_close({ tabId }) {
    if (tabId == null) throw new Error('tabId is required.');
    await browser.tabs.remove(tabId);
    for (const [c, id] of sessionTab) if (id === tabId) sessionTab.delete(c);
    return `Closed tab ${tabId}.`;
  },

  async navigate({ url, tabId }, client) {
    if (!url) throw new Error('url is required.');
    const tab = await getTab({ tabId }, client);
    const loaded = waitForLoad(tab.id, 30000);
    const u = String(url).trim();
    if (/^back$/i.test(u)) await browser.tabs.goBack(tab.id);
    else if (/^forward$/i.test(u)) await browser.tabs.goForward(tab.id);
    else if (/^reload$/i.test(u)) await browser.tabs.reload(tab.id);
    else await browser.tabs.update(tab.id, { url: normalizeUrl(u) });
    await loaded;
    const t = await browser.tabs.get(tab.id);
    return `Tab ${t.id} (${await containerLabel(t)}) is at ${t.url}\nTitle: ${t.title}${await reachNote(t.id)}`;
  },

  async computer(p, client) {
    const tab = await getTab(p, client);
    const a = p.action;
    let r;
    switch (a) {
      case 'screenshot':
        return screenshot(tab);
      case 'zoom':
        return zoom(tab, p.region);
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
    let out = `Tab ${tab.id} (${await containerLabel(tab)}): ${tab.title}\n${tab.url}\n`;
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
    for (const f of await allFrames(tab.id)) {
      if (lines.length >= 20) break;
      const r = await frameCall(tab.id, f.frameId, { op: 'find', query, limit: 20 - lines.length }).catch(() => null);
      if (r && r.matches) lines.push(...r.matches.map((m) => (f.frameId ? `${m}  (frame ${f.frameId})` : m)));
    }
    return lines.length ? lines.join('\n') : `Nothing matches "${query}".`;
  },

  async form_input({ ref, value, tabId }, client) {
    if (!ref) throw new Error('ref is required.');
    const tab = await getTab({ tabId }, client);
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
    const tab = await getTab({ tabId }, client);
    let note = '';
    if (world !== 'isolated') {
      const r = await frameCall(tab.id, 0, { op: 'eval_page', code, serializer: SERIALIZER });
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

  async read_console_messages({ limit = 50, onlyErrors, pattern, clear, tabId }, client) {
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

  async read_network_requests({ limit = 50, urlPattern, requestId, max_chars = 50000, tabId }, client) {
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
    return list.map(line).join('\n') || 'No requests recorded for this tab since Claudezilla started.';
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
};

// ---- events -------------------------------------------------------------------

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== 'string') return undefined;
  if (msg.type === 'content:hello') {
    return Promise.resolve({ capture: !!(sender.tab && agentTabs.has(sender.tab.id)) });
  }
  if (msg.type === 'popup:get') {
    return Promise.resolve({ ...state, port: undefined, sessions: sessionTab.size, version: VERSION });
  }
  if (msg.type === 'popup:pause') {
    state.paused = !!msg.paused;
    browser.storage.local.set({ paused: state.paused });
    badge();
    return Promise.resolve({ ...state, port: undefined, sessions: sessionTab.size, version: VERSION });
  }
  return undefined;
});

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

browser.storage.local.get('paused').then((v) => {
  state.paused = !!v.paused;
  badge();
});
connect();
