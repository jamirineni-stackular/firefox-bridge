#!/usr/bin/env node
// End-to-end check: drives the MCP server (mcp/server.mjs) over stdio against a
// running Firefox with the extension loaded, using local fixture pages. Opens tabs
// in two containers and checks that their cookies stay apart.
//
//   node scripts/smoke.mjs [--out DIR]     (screenshots are written to DIR)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testPipePath } from '../shared/framing.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outIdx = process.argv.indexOf('--out');
const outDir = outIdx > 0 ? process.argv[outIdx + 1] : fs.mkdtempSync(path.join(os.tmpdir(), 'fox-smoke-'));
fs.mkdirSync(outDir, { recursive: true });

// ---- fixture servers (two ports = two origins) --------------------------------

function page(crossPort) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Fox Bridge fixture</title>
<style>body{font:16px sans-serif;margin:20px} #tall{height:2200px;background:linear-gradient(#fff,#ddd)} iframe{width:320px;height:90px;border:2px solid #888;display:block;margin:8px 0}</style></head>
<body>
<h1>Fixture</h1>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted:' + document.getElementById('email').value; console.log('form submitted');">
  <label for="email">Email</label> <input id="email" name="email" type="email" placeholder="you@example.com">
  <label><input type="checkbox" id="agree" name="agree"> I agree</label>
  <select id="color" name="color"><option value="r">Red</option><option value="g">Green</option></select>
  <textarea id="notes" aria-label="Notes"></textarea>
  <span id="upload-box"><button type="button" id="pick">Upload file</button><input type="file" id="file" style="display:none"></span>
  <button type="submit" id="go">Send</button>
</form>
<button id="counter" onclick="this.dataset.n=(+this.dataset.n||0)+1; this.textContent='Clicked '+this.dataset.n; console.warn('counter', this.dataset.n)">Click me</button>
<div id="hoverme" onmouseover="this.textContent='hovered'" style="display:inline-block;padding:6px;border:1px solid #999">Hover target</div>
<div id="dbl" ondblclick="this.textContent='double clicked'" style="display:inline-block;padding:6px;border:1px solid #999">Double target</div>
<a id="newtab" href="/page2.html" target="_blank">Open page 2 in a new tab</a>
<div id="out"></div>
<iframe id="same" src="/frame.html" title="same-origin frame"></iframe>
<iframe id="cross" src="http://127.0.0.1:${crossPort}/cross.html" title="cross-origin frame"></iframe>
<div id="tall">tall</div>
<a href="/page2.html" id="bottom-link">Go to page 2</a>
<button id="off" disabled>Disabled button</button> <button id="lookoff" class="bolt-button disabled">Looks disabled</button>
<div id="drop" style="width:220px;height:80px;border:2px dashed #888" ondragover="event.preventDefault()" ondrop="event.preventDefault(); this.textContent = 'dropped:' + event.dataTransfer.files[0].name">Drop here</div>
<script>fetch('/api/ping').then(r => r.text()).then(t => console.log('ping', t)); console.error('fixture error line');</script>
</body></html>`;
}

const FRAME = `<!doctype html><html><body style="margin:0"><button id="fb" onclick="this.textContent='Frame clicked '+(this.dataset.n=(+this.dataset.n||0)+1)">Frame button</button></body></html>`;
const CROSS = `<!doctype html><html><body style="margin:0"><button id="cb" style="width:100%;height:80px" onclick="this.textContent='Cross clicked '+(this.dataset.n=(+this.dataset.n||0)+1)">Cross button</button></body></html>`;
const PAGE2 = `<!doctype html><html><head><title>Page two</title></head><body><h1>Page two</h1></body></html>`;
const CSP = `<!doctype html><html><head><title>Strict CSP page</title></head><body><p id="p">csp body</p></body></html>`;

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

const cross = await listen((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(CROSS);
});
const crossPort = cross.address().port;
const main = await listen((req, res) => {
  const send = (body, headers = {}) => {
    res.writeHead(200, { 'content-type': 'text/html', ...headers });
    res.end(body);
  };
  if (req.url === '/api/ping') return send('pong', { 'content-type': 'text/plain' });
  if (req.url === '/api/echo') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => send(`echo:${body}`, { 'content-type': 'text/plain' }));
    return;
  }
  if (req.url === '/data.json') return send(JSON.stringify({ hello: 'json' }), { 'content-type': 'application/json' });
  if (req.url === '/frame.html') return send(FRAME);
  if (req.url === '/page2.html') return send(PAGE2);
  if (req.url === '/strict.html') return send('<!doctype html><html><head><title>Strict icons</title></head><body>strict</body></html>', { 'content-security-policy': "default-src 'self'" });
  if (req.url === '/csp.html') return send(CSP, { 'content-security-policy': "script-src 'self'" });
  return send(page(crossPort));
});
const BASE = `http://127.0.0.1:${main.address().port}`;

// ---- MCP client ------------------------------------------------------------------

// Only ever talk to the test Firefox from scripts/dev-firefox.mjs, never the everyday one.
const server = spawn(process.execPath, [path.join(root, 'mcp', 'server.mjs')], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, FOX_BRIDGE_PIPE: testPipePath(), FOX_BRIDGE_SESSION_NAME: 'smoke' },
});
let buf = '';
let nextId = 1;
const waiting = new Map();
server.stdout.setEncoding('utf8');
server.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const w = waiting.get(msg.id);
    if (w) {
      waiting.delete(msg.id);
      w(msg);
    }
  }
});
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

let shotN = 0;
async function call(name, args = {}) {
  const msg = await rpc('tools/call', { name, arguments: args });
  if (msg.error) return { text: `RPC error ${msg.error.message}`, isError: true, images: [] };
  const content = msg.result.content || [];
  const images = content.filter((c) => c.type === 'image');
  for (const img of images) {
    const file = path.join(outDir, `shot-${++shotN}-${name}.${img.mimeType === 'image/png' ? 'png' : 'jpg'}`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
    img.file = file;
  }
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { text, isError: !!msg.result.isError, images };
}
const js = async (code, tabId) => (await call('javascript_tool', { text: code, ...(tabId ? { tabId } : {}) })).text;

// One call from a second, fresh session (its own MCP server), which has no tab yet.
async function secondSession(name, args) {
  const p = spawn(process.execPath, [path.join(root, 'mcp', 'server.mjs')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, FOX_BRIDGE_PIPE: testPipePath(), FOX_BRIDGE_SESSION_NAME: 'smoke 2' },
  });
  let out = '';
  const replies = new Map();
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    out += d;
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      const m = JSON.parse(out.slice(0, i));
      out = out.slice(i + 1);
      replies.get(m.id)?.(m);
    }
  });
  const ask = (id, method, params) =>
    new Promise((resolve) => {
      replies.set(id, resolve);
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  await ask(1, 'initialize', { protocolVersion: '2025-06-18' });
  const m = await ask(2, 'tools/call', { name, arguments: args });
  p.stdin.end();
  const content = m.result.content || [];
  return { text: content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), isError: !!m.result.isError };
}

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n      ${String(detail).split('\n').join('\n      ')}`}`);
}
const refIn = (text, pattern) => {
  const line = text.split('\n').find((l) => pattern.test(l));
  const m = line && /\[((?:f\d+_)?ref_\d+)\]/.exec(line);
  return m ? m[1] : null;
};

// ---- the run ----------------------------------------------------------------------

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
check('initialize', init.result && init.result.serverInfo.name === 'fox-bridge', JSON.stringify(init));
server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const list = await rpc('tools/list', {});
check('tools/list has 25 tools', list.result.tools.length === 25, list.result.tools.map((t) => t.name).join(', '));

let r = await call('containers_create', { name: 'Fox Test A', color: 'orange', icon: 'fingerprint' });
check('containers_create A', !r.isError, r.text);
r = await call('containers_create', { name: 'Fox Test B', color: 'blue', icon: 'briefcase' });
check('containers_create B', !r.isError, r.text);
r = await call('containers_list');
check('containers_list shows both', /Fox Test A/.test(r.text) && /Fox Test B/.test(r.text), r.text);

r = await call('tabs_create', { url: `${BASE}/`, container: 'Fox Test A' });
const tabA = Number((/Opened tab (\d+)/.exec(r.text) || [])[1]);
check('tabs_create in container A', tabA && /container "Fox Test A"/.test(r.text), r.text);
r = await call('javascript_tool', { text: 'document.cookie = "who=A; path=/"; document.cookie' });
check('cookie set in A', /who=A/.test(r.text), r.text);

r = await call('tabs_create', { url: `${BASE}/`, container: 'Fox Test B' });
const tabB = Number((/Opened tab (\d+)/.exec(r.text) || [])[1]);
check('tabs_create in container B', tabB && /container "Fox Test B"/.test(r.text), r.text);
let cookie = await js('document.cookie');
check("B does not see A's cookie", !/who=A/.test(cookie), cookie);
await js('document.cookie = "who=B; path=/"');
cookie = await js('document.cookie', tabA);
check('A still has only its own cookie', /who=A/.test(cookie) && !/who=B/.test(cookie), cookie);

r = await call('tabs_context');
check('tabs_context lists both containers', new RegExp(`tabId=${tabA} .*Fox Test A`).test(r.text) && new RegExp(`tabId=${tabB} .*Fox Test B`).test(r.text), r.text);
r = await call('tabs_select', { tabId: tabA });
check('tabs_select', /now this session's current tab/.test(r.text), r.text);

r = await call('read_page', { filter: 'interactive' });
const emailRef = refIn(r.text, /textbox "Email"/);
check('read_page interactive finds the email box', !!emailRef, r.text);
r = await call('read_page', {});
check('read_page all shows heading and iframe content', /heading "Fixture" \[ref_\d+\] level=1/.test(r.text) && /Frame button/.test(r.text) && /Cross button/.test(r.text), r.text.slice(0, 3000));

r = await call('form_input', { ref: emailRef, value: 'jay@example.com' });
check('form_input text', (await js("document.getElementById('email').value")) === 'jay@example.com', r.text);

r = await call('find', { query: 'Click me' });
const counterRef = refIn(r.text, /Click me/);
check('find', !!counterRef, r.text);
r = await call('computer', { action: 'left_click', ref: counterRef });
check('left_click by ref', (await js("document.getElementById('counter').textContent")) === 'Clicked 1', r.text);

r = await call('computer', { action: 'screenshot' });
const dims = /, (\d+)x(\d+)\./.exec(r.text);
check('screenshot', r.images.length === 1 && dims, r.text);
const shotW = dims ? Number(dims[1]) : 1;
const innerW = Number(await js('innerWidth'));
const scale = shotW / innerW;
// Background tab: the screenshot painted it, so bring the button into the real viewport.
const rect = JSON.parse(
  await js("const b = document.getElementById('counter'); b.scrollIntoView({ block: 'center' }); JSON.stringify(b.getBoundingClientRect())"),
);
r = await call('computer', { action: 'left_click', coordinate: [(rect.x + rect.width / 2) * scale, (rect.y + rect.height / 2) * scale] });
check('left_click by coordinate', (await js("document.getElementById('counter').textContent")) === 'Clicked 2', r.text);

r = await call('find', { query: 'Notes' });
const notesRef = refIn(r.text, /Notes/);
await call('computer', { action: 'left_click', ref: notesRef });
r = await call('computer', { action: 'type', text: 'hello\nworld' });
check('type with newline into textarea', (await js("document.getElementById('notes').value")) === 'hello\nworld', r.text);

r = await call('find', { query: 'Red' });
const selectRef = refIn(r.text, /combobox/);
r = await call('form_input', { ref: selectRef, value: 'Green' });
check('form_input select', (await js("document.getElementById('color').value")) === 'g', r.text);
r = await call('find', { query: 'I agree' });
const agreeRef = refIn(r.text, /checkbox/);
r = await call('form_input', { ref: agreeRef, value: true });
check('form_input checkbox', (await js("document.getElementById('agree').checked")) === 'true', r.text);

await call('computer', { action: 'left_click', ref: emailRef });
r = await call('computer', { action: 'key', text: 'ctrl+a Backspace' });
check('key ctrl+a Backspace clears the field', (await js("document.getElementById('email').value")) === '', r.text);
await call('computer', { action: 'type', text: 'a@b.co' });
r = await call('computer', { action: 'key', text: 'Enter' });
check('Enter submits the form', (await js("document.getElementById('out').textContent")) === 'submitted:a@b.co', r.text);

r = await call('find', { query: 'Hover target' });
await call('computer', { action: 'hover', ref: refIn(r.text, /Hover target/) });
check('hover fires mouseover', (await js("document.getElementById('hoverme').textContent")) === 'hovered');
r = await call('find', { query: 'Double target' });
await call('computer', { action: 'double_click', ref: refIn(r.text, /Double target/) });
check('double_click fires dblclick', (await js("document.getElementById('dbl').textContent")) === 'double clicked');

r = await call('find', { query: 'Frame button' });
const frameRef = refIn(r.text, /Frame button/);
check('find inside a same-origin iframe gives a frame ref', /^f\d+_ref_\d+$/.test(frameRef || ''), r.text);
r = await call('computer', { action: 'left_click', ref: frameRef });
r = await call('find', { query: 'Frame clicked 1' });
check('click inside a same-origin iframe', /Frame clicked 1/.test(r.text), r.text);
const crossRect = JSON.parse(await js("JSON.stringify(document.getElementById('cross').getBoundingClientRect())"));
r = await call('computer', { action: 'left_click', coordinate: [(crossRect.x + crossRect.width / 2) * scale, (crossRect.y + crossRect.height / 2) * scale] });
const crossFind = await call('find', { query: 'Cross clicked 1' });
check('click by coordinate inside a cross-origin iframe', /Cross clicked 1/.test(crossFind.text), `${r.text}\n${crossFind.text}`);

const tmp = path.join(outDir, 'upload-test.txt');
fs.writeFileSync(tmp, 'fox bridge upload test');
r = await call('find', { query: 'Upload file' });
r = await call('file_upload', { paths: [tmp], ref: refIn(r.text, /Upload file/) });
check('file_upload through a hidden input', (await js("document.getElementById('file').files[0]?.name")) === 'upload-test.txt', r.text);

r = await call('computer', { action: 'scroll', coordinate: [200 * scale, 200 * scale], scroll_direction: 'down', scroll_amount: 5 });
check('scroll', Number(await js('scrollY')) >= 400, r.text);
r = await call('find', { query: 'Go to page 2' });
r = await call('computer', { action: 'scroll_to', ref: refIn(r.text, /Go to page 2/) });
check('scroll_to', Number(await js('scrollY')) > 1000, r.text);
// Zoom on the link while the page is scrolled: the image must show the link.
const linkRect = JSON.parse(await js("JSON.stringify(document.getElementById('bottom-link').getBoundingClientRect())"));
r = await call('computer', {
  action: 'zoom',
  region: [(linkRect.x - 10) * scale, (linkRect.y - 10) * scale, (linkRect.right + 10) * scale, (linkRect.bottom + 10) * scale],
});
check('zoom (check the image shows "Go to page 2")', r.images.length === 1, r.text);
if (r.images[0]) console.log(`      zoom image: ${r.images[0].file}`);
await js('scrollTo(0, 0)');

r = await call('get_page_text');
check('get_page_text', /Fixture/.test(r.text) && /Click me|Clicked/.test(r.text), r.text.slice(0, 500));
r = await call('read_console_messages');
check('read_console_messages', /counter/.test(r.text) && /form submitted/.test(r.text), r.text);
r = await call('read_console_messages', { onlyErrors: true });
check('read_console_messages onlyErrors', /fixture error line/.test(r.text) && !/form submitted/.test(r.text), r.text);
r = await call('read_network_requests', { urlPattern: '/api/ping' });
check('read_network_requests', /GET 200 xmlhttprequest .*\/api\/ping/.test(r.text), r.text);
r = await call('javascript_tool', { text: "const x = await fetch('/api/echo', { method: 'POST', body: 'hello body' }); return await x.text();" });
check('fetch POST from the page', /echo:hello body/.test(r.text), r.text);
r = await call('read_network_requests', { urlPattern: '/api/echo' });
const echoId = (/\[id (\S+)\] POST 200/.exec(r.text) || [])[1];
check('read_network_requests marks kept bodies', !!echoId && /\[body, request body\]/.test(r.text), r.text);
r = await call('read_network_requests', { requestId: echoId });
check('read_network_requests returns request and response bodies', /Request body:\nhello body/.test(r.text) && /Response body:\necho:hello body/.test(r.text), r.text);

r = await call('javascript_tool', { text: 'await new Promise((res) => setTimeout(res, 50)); return 6 * 7;' });
check('javascript_tool with top-level await', r.text.trim() === '42', r.text);
r = await call('javascript_tool', { text: '({a: 1, list: [1, 2], el: document.querySelector("h1")})' });
check('javascript_tool returns objects and elements', /"a": 1/.test(r.text) && /<h1>Fixture<\/h1>/.test(r.text), r.text);

r = await call('find', { query: 'Open page 2 in a new tab' });
r = await call('computer', { action: 'left_click', ref: refIn(r.text, /Open page 2/) });
const newTab = Number((/new tab (\d+)/.exec(r.text) || [])[1]);
check('target=_blank link opens a new tab', !!newTab, r.text);
r = await call('tabs_context', { container: 'Fox Test A' });
check('the new tab is in the same container', new RegExp(`tabId=${newTab} .*Fox Test A`).test(r.text), r.text);
if (newTab) await call('tabs_close', { tabId: newTab });

r = await call('navigate', { url: `${BASE}/page2.html`, tabId: tabA });
check('navigate', /Page two/.test(r.text) && /Fox Test A/.test(r.text), r.text);
r = await call('navigate', { url: 'back' });
check('navigate back', /Fox Bridge fixture/.test(r.text), r.text);
r = await call('navigate', { url: `${BASE}/csp.html` });
r = await call('javascript_tool', { text: 'document.getElementById("p").textContent' });
check('javascript_tool falls back under a strict CSP', /csp body/.test(r.text) && /isolated world/.test(r.text), r.text);
r = await call('javascript_tool', { text: "const x = await fetch('/api/ping'); return await x.text();" });
check('relative fetch works in the isolated world', /pong/.test(r.text) && !r.isError, r.text);
r = await call('javascript_tool', { text: "throw new Error('boom')" });
check('isolated-world errors carry the isolated-world note', r.isError && /boom/.test(r.text) && /isolated world/.test(r.text), r.text);

r = await call('resize_window', { width: 1100, height: 820 });
check('resize_window', /1100x820/.test(r.text), r.text);
r = await call('computer', { action: 'screenshot' });
check('screenshot after resize', r.images.length === 1, r.text);

r = await call('navigate', { url: `${BASE}/` });
r = await call('find', { query: 'Disabled button' });
r = await call('computer', { action: 'left_click', ref: refIn(r.text, /Disabled button/) });
check('clicking a disabled button says so', /is disabled/.test(r.text), r.text);
r = await call('find', { query: 'Looks disabled' });
r = await call('computer', { action: 'left_click', ref: refIn(r.text, /Looks disabled/) });
check('a "disabled" class alone gets no warning', /Clicked/.test(r.text) && !/is disabled/.test(r.text), r.text);

// ---- 0.2.0: tab groups, presence, find, REPL, images, GIF, batch, handoff --------

r = await call('tabs_context');
check("tabs go into the session's named tab group", new RegExp(`tabId=${tabA} [^\\n]*group="Claude · smoke"[^\\n]*in this session's group`).test(r.text), r.text);
r = await call('session_name', { name: 'smoke run' });
r = await call('tabs_context');
check('session_name renames the tab group', /group="Claude · smoke run"/.test(r.text), r.text);
r = await call('find', { query: 'send button' });
check('find understands "send button"', /^- button "Send"/.test(r.text), r.text);
r = await call('javascript_tool', { text: 'const a = await Promise.resolve(2);\na * 21' });
check('javascript_tool returns the last expression after await', r.text.trim() === '42', r.text);
r = await call('find', { query: 'Click me' });
await call('computer', { action: 'hover', ref: refIn(r.text, /Click me|Clicked/), action_summary: 'Points at the counter' });
r = await call('javascript_tool', {
  world: 'isolated',
  text: "const o = document.querySelector('fox-bridge-overlay').openOrClosedShadowRoot; [o.querySelector('.glow').className, o.querySelector('.pill').className, o.querySelector('.cursor').className, o.querySelector('.txt').textContent].join(' | ')",
});
check("the tab shows Claude's glow, Stop bar and cursor while a session works", /glow on \| pill on \| cursor (glide )?on( glide)? \| Claude is working · smoke run/.test(r.text), r.text);

// The flashing dot: two icons take turns in the tab the session works in.
const pause = (ms) => new Promise((res) => setTimeout(res, ms));
const dotIcons = "const seen = new Set(); for (let i = 0; i < 9; i++) { const l = document.querySelector('link[data-fox-bridge]'); if (l) seen.add(l.href); await new Promise((ok) => setTimeout(ok, 300)); } return seen.size;";
r = await call('javascript_tool', { world: 'isolated', text: dotIcons });
check("a dot flashes on the working tab's icon", r.text.trim() === '2', r.text);
r = await call('navigate', { url: `${BASE}/strict.html`, newTab: true, container: 'Fox Test A' });
const strictTab = Number((/Opened tab (\d+)/.exec(r.text) || [])[1]);
await pause(4500);
const strictTitle = (await js('document.title')).split('\n')[0];
r = await call('get_page_text', {});
check('where a site refuses icons, the dot flashes in the title', /^[●○] Strict icons$/.test(strictTitle) && /^Strict icons\n/.test(r.text), `${strictTitle} / ${r.text}`);
await call('tabs_close', { tabId: strictTab });
// Looking at a tab puts the dot there, so a watcher left in the page notes its removal.
const watch = "globalThis.dotGone = false; new MutationObserver((ms) => { for (const m of ms) for (const n of m.removedNodes) if (n.matches && n.matches('link[data-fox-bridge]')) globalThis.dotGone = true; }).observe(document.head, { childList: true }); return document.querySelectorAll('link[data-fox-bridge]').length + ' ' + globalThis.dotGone;";
await call('tabs_select', { tabId: tabA });
await pause(1500);
r = await call('javascript_tool', { world: 'isolated', text: watch });
const dotBefore = r.text.trim();
await call('tabs_select', { tabId: tabB });
await pause(3000);
r = await call('javascript_tool', { tabId: tabA, world: 'isolated', text: 'globalThis.dotGone' });
check('the dot leaves a tab when the session moves to another', dotBefore === '1 false' && r.text.trim() === 'true', `${dotBefore} -> ${r.text}`);
await call('tabs_select', { tabId: tabA });

r = await call('computer', { action: 'screenshot', scale: 0.5, save_to_disk: true });
const savedShot = ((/Saved to (.+)$/m.exec(r.text) || [])[1] || '').trim();
check('screenshot scale and save_to_disk', /Shown at \d+x\d+; coordinates are in the full/.test(r.text) && savedShot && fs.existsSync(savedShot), r.text);
const imageId = (/imageId: (screenshot_\d+)/.exec(r.text) || [])[1];
r = await call('find', { query: 'Upload file' });
r = await call('upload_image', { imageId, ref: refIn(r.text, /Upload file/) });
check(
  'upload_image to a file input',
  (await js("(() => { const f = document.getElementById('file').files[0]; return f ? f.name + ' ' + f.type : 'none'; })()")) === 'image.png image/png',
  r.text,
);
await js("document.getElementById('drop').scrollIntoView({ block: 'center' })");
r = await call('computer', { action: 'screenshot' });
const dropScale = Number((/, (\d+)x\d+\./.exec(r.text) || [])[1]) / Number(await js('innerWidth'));
const dropId = (/imageId: (screenshot_\d+)/.exec(r.text) || [])[1];
const dropRect = JSON.parse(await js("JSON.stringify(document.getElementById('drop').getBoundingClientRect())"));
r = await call('upload_image', {
  imageId: dropId,
  coordinate: [(dropRect.x + dropRect.width / 2) * dropScale, (dropRect.y + dropRect.height / 2) * dropScale],
  filename: 'drop.png',
});
check('upload_image by drag and drop', (await js("document.getElementById('drop').textContent")) === 'dropped:drop.png', r.text);

r = await call('gif_creator', { action: 'start_recording' });
await call('computer', { action: 'wait', duration: 0.2 });
r = await call('find', { query: 'Click me' });
await call('computer', { action: 'left_click', ref: refIn(r.text, /Click me|Clicked/), action_summary: 'Clicks the counter' });
await call('navigate', { url: `${BASE}/page2.html` });
await call('computer', { action: 'wait', duration: 0.2 });
await call('gif_creator', { action: 'stop_recording' });
const gifPath = path.join(outDir, 'smoke.gif');
r = await call('gif_creator', { action: 'export', filename: gifPath });
const gif = fs.existsSync(gifPath) ? fs.readFileSync(gifPath) : Buffer.alloc(0);
const gifFrames = gif.toString('latin1').split('\x21\xf9\x04').length - 1;
check('gif_creator export writes an animated GIF', gif.subarray(0, 6).toString() === 'GIF89a' && gifFrames >= 4, `${r.text} frames=${gifFrames}`);
console.log(`      gif: ${gifPath}`);
await call('gif_creator', { action: 'clear' });
await call('navigate', { url: 'back' });

r = await call('browser_batch', {
  actions: [
    { name: 'navigate', input: { url: `${BASE}/page2.html` } },
    { name: 'get_page_text', input: {} },
  ],
});
check('browser_batch runs steps in order', !r.isError && /\[2\/2\] get_page_text/.test(r.text) && /Page two/.test(r.text), r.text);
r = await call('browser_batch', {
  actions: [
    { name: 'javascript_tool', input: { text: "throw new Error('stop here')" } },
    { name: 'get_page_text', input: {} },
  ],
});
check('browser_batch stops at the first error', r.isError && /Stopped at item 1/.test(r.text) && !/\[2\/2\]/.test(r.text), r.text);
await call('navigate', { url: 'back' });

r = await call('request_user_action', { message: 'Smoke test: nothing to do here.', timeout_seconds: 2, bring_to_front: false });
check('request_user_action waits, then reports no answer', !r.isError && /No answer within 2 s/.test(r.text), r.text);

r = await call('read_network_requests', { clear: true });
r = await call('read_network_requests', {});
check('read_network_requests clear', /No requests recorded/.test(r.text), r.text);

r = await call('navigate', { url: `${BASE}/page2.html`, newTab: true, container: 'Fox Test A' });
const newTabId = Number((/Opened tab (\d+)/.exec(r.text) || [])[1]);
r = await call('tabs_context');
check("navigate newTab opens a tab in the session's group", !!newTabId && new RegExp(`tabId=${newTabId} [^\\n]*in this session's group`).test(r.text), r.text);
if (newTabId) await call('tabs_close', { tabId: newTabId });
await call('tabs_select', { tabId: tabA });

r = await call('list_connected_browsers');
check('list_connected_browsers', /Test Firefox \(FOX_BRIDGE_PIPE\).*\[inUse\]/.test(r.text), r.text);
r = await secondSession('get_page_text', {});
check("a session without a tab never acts on the user's active tab", r.isError && /has no tab yet/.test(r.text), r.text);

r = await call('navigate', { url: `${BASE}/data.json` });
check("navigate to JSON notes Firefox's viewer", /built-in viewers/.test(r.text), r.text);
r = await call('javascript_tool', { text: 'document.body.innerText' });
check('javascript_tool on the JSON viewer explains why', r.isError && /JSON viewer/.test(r.text), r.text);
r = await call('computer', { action: 'screenshot' });
check("screenshot of Firefox's JSON viewer", r.images.length === 1, r.text);

r = await call('tabs_close', { tabId: tabA });
check('tabs_close A', !r.isError, r.text);
r = await call('tabs_close', { tabId: tabB });
check('tabs_close B', !r.isError, r.text);

console.log(`\n${pass} passed, ${fail} failed. Screenshots: ${outDir}`);
server.stdin.end();
main.close();
cross.close();
process.exit(fail ? 1 : 0);
