#!/usr/bin/env node
// Fox Bridge MCP server (stdio). Claude Code starts one per session; it connects to
// the native host's pipe, which Firefox keeps open while the extension runs.
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { VERSION, pipePath, listBrowsers, readLines, encodeLine } from '../shared/framing.mjs';
import { TOOLS, INSTRUCTIONS, timeoutFor, LOCAL_TOOLS } from './tools.mjs';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_UPLOAD = 20 * 1024 * 1024;
const OUT_DIR = path.join(os.tmpdir(), 'fox-bridge');
// ---- the session's name ---------------------------------------------------------
// Names this session's tab group in Firefox ("Claude · <label>"). In order:
// FOX_BRIDGE_SESSION_NAME, the Claude Code session's own title, the project folder.
// Claude Code passes its session id; the session's record (<config>/projects/*/<id>.jsonl)
// carries "custom-title" entries, and only those are read. The title usually appears
// after the session starts, so it is re-read (at most every 15 s) and the group renamed.
// A name set with the session_name tool wins from then on.
const FOLDER_LABEL = path.basename(process.cwd()) || '';
const TITLE_RE = /"customTitle":"((?:[^"\\]|\\.)*)"/g;
let namedByTool = false;
let sentLabel = '';
let titleCheckedAt = 0;
let transcriptFile = null;

function findTranscript() {
  if (transcriptFile) return transcriptFile;
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id || !/^[\w-]+$/.test(id)) return null;
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  try {
    for (const p of fsSync.readdirSync(dir)) {
      const f = path.join(dir, p, `${id}.jsonl`);
      if (fsSync.existsSync(f)) return (transcriptFile = f);
    }
  } catch {}
  return null;
}

function sessionTitle() {
  const f = findTranscript();
  if (!f) return '';
  try {
    const size = fsSync.statSync(f).size;
    const fd = fsSync.openSync(f, 'r');
    try {
      for (const span of [256 * 1024, size]) {
        const len = Math.min(size, span);
        const buf = Buffer.alloc(len);
        fsSync.readSync(fd, buf, 0, len, size - len);
        const text = buf.toString('utf8');
        let last = null;
        let m;
        TITLE_RE.lastIndex = 0;
        while ((m = TITLE_RE.exec(text))) last = m[1];
        if (last != null) return String(JSON.parse(`"${last}"`)).trim();
        if (len === size) break;
      }
    } finally {
      fsSync.closeSync(fd);
    }
  } catch {}
  return '';
}

function sessionLabel() {
  if (process.env.FOX_BRIDGE_SESSION_NAME || process.env.CLAUDEZILLA_SESSION_NAME) return process.env.FOX_BRIDGE_SESSION_NAME || process.env.CLAUDEZILLA_SESSION_NAME;
  return sessionTitle() || FOLDER_LABEL;
}

// Rename the group when the session's title has appeared or changed.
async function refreshLabel() {
  if (namedByTool || process.env.FOX_BRIDGE_SESSION_NAME || process.env.CLAUDEZILLA_SESSION_NAME || !sock || sock.destroyed) return;
  if (Date.now() - titleCheckedAt < 15000) return;
  titleCheckedAt = Date.now();
  const label = sessionLabel();
  if (!label || label === sentLabel) return;
  sentLabel = label;
  await sendOn(sock, 'session_name', { name: label }, 5000).catch(() => {});
}

// ---- connection to the native host -------------------------------------------

let sock = null;
let sockPipe = null;
let connecting = null;
let target = null; // a browser picked with select_browser / switch_browser
let nextId = 1;
const waiting = new Map();

function notRunning(err) {
  return new Error(
    'Firefox is not connected. Start Firefox with the Fox Bridge extension loaded ' +
      '(scripts/dev-firefox.mjs for the test profile), and check that the native host is registered ' +
      `(node scripts/install.mjs). Detail: ${err.code || err.message}`,
  );
}

// The pipes to try, in order: a pinned test pipe, the chosen browser, else the default
// pipe and then any other running browser.
function candidatePipes() {
  if (process.env.FOX_BRIDGE_PIPE) return [process.env.FOX_BRIDGE_PIPE];
  if (target) return [target.pipe];
  const others = listBrowsers()
    .map((b) => b.pipe)
    .filter((p) => p !== pipePath());
  return [pipePath(), ...others];
}

function openPipe(pipe, onMessage) {
  return new Promise((resolve, reject) => {
    const s = net.connect(pipe);
    s.on('error', () => {});
    s.once('error', reject);
    s.once('connect', () => resolve(s));
    readLines(s, onMessage);
  });
}

function settle(msg) {
  const w = waiting.get(msg.id);
  if (!w) return;
  waiting.delete(msg.id);
  clearTimeout(w.timer);
  if (msg.error) w.reject(new Error(msg.error));
  else w.resolve(msg.result);
}

function sendOn(s, method, params, timeoutMs) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`Firefox did not answer ${method} within ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
    s.write(encodeLine({ id, method, params }));
  });
}

function connectBridge() {
  if (sock && !sock.destroyed) return Promise.resolve(sock);
  if (connecting) return connecting;
  connecting = (async () => {
    let lastErr = null;
    for (const pipe of candidatePipes()) {
      let s;
      try {
        s = await openPipe(pipe, settle);
      } catch (e) {
        lastErr = e;
        continue;
      }
      s.on('close', () => {
        if (sock === s) {
          sock = null;
          sockPipe = null;
        }
        for (const w of waiting.values()) {
          clearTimeout(w.timer);
          w.reject(new Error('Firefox closed the connection (Firefox quit, or the extension was reloaded).'));
        }
        waiting.clear();
      });
      sock = s;
      sockPipe = pipe;
      if (!namedByTool) sentLabel = sessionLabel();
      titleCheckedAt = Date.now();
      await sendOn(s, namedByTool ? 'session_name' : 'session_hello', namedByTool ? { name: sentLabel } : { label: sentLabel }, 5000).catch(() => {});
      return s;
    }
    throw notRunning(lastErr || new Error('no browser'));
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function bridge(method, params, timeoutMs) {
  return sendOn(await connectBridge(), method, params, timeoutMs);
}

function dropConnection() {
  if (sock) sock.destroy();
  sock = null;
  sockPipe = null;
}

// ---- browsers -------------------------------------------------------------------

function browsers() {
  if (process.env.FOX_BRIDGE_PIPE) {
    return [{ pid: 'test', name: 'Test Firefox (FOX_BRIDGE_PIPE)', pipe: process.env.FOX_BRIDGE_PIPE, platform: process.platform }];
  }
  return listBrowsers();
}

async function listConnectedBrowsers() {
  const list = browsers();
  if (!list.length) return 'No Firefox with Fox Bridge is running on this computer.';
  const lines = list.map((b) => {
    const inUse = sockPipe ? b.pipe === sockPipe : target ? b.pipe === target.pipe : !!b.primary;
    return `deviceId=${b.pid} name="${b.name || 'Firefox'}" platform=${b.platform || process.platform} onThisComputer=true${b.version ? ` version=${b.version}` : ''}${inUse ? ' [inUse]' : ''}`;
  });
  return lines.join('\n');
}

async function selectBrowser({ deviceId }) {
  const b = browsers().find((x) => String(x.pid) === String(deviceId));
  if (!b) throw new Error(`No browser with deviceId ${deviceId}. Call list_connected_browsers.`);
  target = { pipe: b.pipe, pid: b.pid, name: b.name };
  dropConnection();
  await connectBridge();
  return `This session now uses "${b.name || 'Firefox'}" (deviceId=${b.pid}).`;
}

// Ask every running Firefox; the one where the user clicks "Use this Firefox" wins.
async function switchBrowser() {
  const list = browsers();
  if (!list.length) throw new Error('No Firefox with Fox Bridge is running on this computer.');
  const opened = [];
  const ask = (b) =>
    new Promise((resolve, reject) => {
      let s;
      const id = 1;
      openPipe(b.pipe, (msg) => {
        if (msg.id !== id) return;
        if (msg.error) reject(new Error(msg.error));
        else resolve(b);
      }).then((sock2) => {
        s = sock2;
        opened.push(s);
        s.write(encodeLine({ id, method: 'pair_request', params: { label: sentLabel || sessionLabel() } }));
        s.on('close', () => reject(new Error('closed')));
      }, reject);
    });
  let chosen;
  let timer;
  const deadline = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 120000)));
  try {
    chosen = await Promise.race([Promise.any(list.map(ask)), deadline]);
  } catch {
    throw new Error('Nobody chose a browser within 2 minutes (or every browser declined). Ask the user which Firefox to use.');
  } finally {
    clearTimeout(timer);
    for (const s of opened) s.destroy();
  }
  target = { pipe: chosen.pipe, pid: chosen.pid, name: chosen.name };
  dropConnection();
  await connectBridge();
  return `The user chose "${chosen.name || 'Firefox'}" (deviceId=${chosen.pid}); this session now uses it.`;
}

// ---- tools -----------------------------------------------------------------

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv',
  '.json': 'application/json', '.html': 'text/html', '.zip': 'application/zip', '.md': 'text/markdown',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

async function withFiles(args) {
  if (!Array.isArray(args.paths) || !args.paths.length) throw new Error('paths must list at least one file');
  let total = 0;
  const files = [];
  for (const p of args.paths) {
    if (!path.isAbsolute(p)) throw new Error(`Not an absolute path: ${p}`);
    const data = await fs.readFile(p);
    total += data.length;
    if (total > MAX_UPLOAD) throw new Error('Files are larger than 20 MB in total.');
    files.push({
      name: path.basename(p),
      type: MIME[path.extname(p).toLowerCase()] || 'application/octet-stream',
      data: data.toString('base64'),
    });
  }
  const { paths, ...rest } = args;
  return { ...rest, files };
}

// Writes a file to disk: an absolute name as given, else under <temp>/fox-bridge.
async function saveFile(name, base64) {
  const file = path.isAbsolute(name) ? name : path.join(OUT_DIR, path.basename(name));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, Buffer.from(base64, 'base64'));
  return file;
}

async function runBatch(actions) {
  if (!Array.isArray(actions) || !actions.length) throw new Error('actions must be a non-empty list of {name, input}.');
  const content = [];
  for (const [i, a] of actions.entries()) {
    const name = a && a.name;
    if (!name || name === 'browser_batch') {
      content.push({ type: 'text', text: `[${i + 1}/${actions.length}] ${name ? 'browser_batch cannot be nested' : 'missing name'}.` });
      return { content, isError: true };
    }
    const r = await callTool(name, (a && a.input) || {});
    content.push({ type: 'text', text: `[${i + 1}/${actions.length}] ${name}${r.isError ? ' failed' : ''}:` }, ...r.content);
    if (r.isError) {
      if (i + 1 < actions.length) content.push({ type: 'text', text: `Stopped at item ${i + 1}; the remaining ${actions.length - i - 1} did not run.` });
      return { content, isError: true };
    }
  }
  return { content };
}

async function callLocal(name, args) {
  switch (name) {
    case 'browser_batch':
      return runBatch(args.actions);
    case 'list_connected_browsers':
      return { content: [{ type: 'text', text: await listConnectedBrowsers() }] };
    case 'select_browser':
      return { content: [{ type: 'text', text: await selectBrowser(args) }] };
    case 'switch_browser':
      return { content: [{ type: 'text', text: await switchBrowser() }] };
    default:
      throw new Error(`Unknown local tool ${name}`);
  }
}

async function callTool(name, args) {
  if (!TOOLS.some((t) => t.name === name)) {
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  }
  try {
    if (LOCAL_TOOLS.has(name)) return await callLocal(name, args);
    const params = name === 'file_upload' ? await withFiles(args) : args;
    await connectBridge();
    if (name === 'session_name') {
      namedByTool = true;
      sentLabel = String(args.name || '').trim();
    } else {
      await refreshLabel();
    }
    const result = await bridge(name, params, timeoutFor(name, args));
    const content = result.content || [{ type: 'text', text: String(result.text ?? '') }];
    if (result.file) {
      const where = await saveFile(args.filename && path.isAbsolute(args.filename) ? args.filename : result.file.name, result.file.data);
      content.push({ type: 'text', text: `Saved to ${where}` });
    }
    if (args.save_to_disk) {
      const img = content.find((c) => c.type === 'image');
      if (img) {
        const ext = img.mimeType === 'image/png' ? 'png' : 'jpg';
        const where = await saveFile(`${args.action || 'image'}-${Date.now()}.${ext}`, img.data);
        content.push({ type: 'text', text: `Saved to ${where}` });
      }
    }
    return { content, isError: !!result.isError };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

// ---- MCP over stdio --------------------------------------------------------

const send = (msg) => process.stdout.write(encodeLine(msg));

readLines(process.stdin, async (msg) => {
  const { id, method, params } = msg;
  if (!method) return; // a reply to a request we never send
  try {
    let result;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[1],
          capabilities: { tools: {} },
          serverInfo: { name: 'fox-bridge', version: VERSION },
          instructions: INSTRUCTIONS,
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
        break;
      case 'tools/call':
        result = await callTool(params?.name, params?.arguments || {});
        break;
      default:
        if (id === undefined) return; // notifications/initialized, notifications/cancelled, ...
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        return;
    }
    if (id !== undefined) send({ jsonrpc: '2.0', id, result });
  } catch (e) {
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message || e) } });
  }
});

process.stdin.on('end', () => process.exit(0));
