#!/usr/bin/env node
// Claudezilla native host. Firefox starts it when the extension connects (native
// messaging) and stops it by closing stdin. It listens on a local pipe and relays
// requests from any number of MCP servers (one per Claude Code session) to the
// extension, and the replies back.
//
// stdout is the native-messaging channel: log to stderr only (Firefox shows it in
// the Browser Console).
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {
  VERSION,
  pipePath,
  altPipePath,
  registryDir,
  listBrowsers,
  readNative,
  encodeNative,
  framesForExtension,
  readLines,
  encodeLine,
} from '../shared/framing.mjs';

// FOX_BRIDGE_PIPE (the test Firefox) pins one pipe and waits for it. Otherwise the
// first Firefox takes the default pipe and any other listens on its own, recorded in
// the registry so MCP servers can list and pick browsers.
const PINNED = !!process.env.FOX_BRIDGE_PIPE;
let PIPE = pipePath();
const started = Date.now();
const log = (...a) => process.stderr.write(`[fox-bridge host] ${a.join(' ')}\n`);

const clients = new Map(); // client id -> socket
const pending = new Map(); // request id sent to the extension -> { clientId, id }
let nextClient = 1;
let nextRequest = 1;
let extension = null;
let listening = false;

function toExtension(msg) {
  for (const frame of framesForExtension(msg)) process.stdout.write(encodeNative(frame));
}

function sendStatus() {
  toExtension({
    type: 'status',
    state: listening ? 'listening' : 'pipe_busy',
    clients: clients.size,
    pipe: PIPE,
    primary: PIPE === pipePath(),
    version: VERSION,
  });
}

const registryFile = () => path.join(registryDir(), `${process.pid}.json`);

function writeRegistry() {
  if (PINNED || !listening) return;
  try {
    fs.mkdirSync(registryDir(), { recursive: true });
    const live = new Set(listBrowsers().map((b) => String(b.pid)));
    for (const n of fs.readdirSync(registryDir())) {
      if (n.endsWith('.json') && !live.has(n.slice(0, -5)) && n !== `${process.pid}.json`) fs.rmSync(path.join(registryDir(), n), { force: true });
    }
    const entry = {
      pid: process.pid,
      pipe: PIPE,
      primary: PIPE === pipePath(),
      name: (extension && extension.name) || 'Firefox',
      version: extension && extension.version,
      userAgent: extension && extension.userAgent,
      platform: process.platform,
      started,
    };
    fs.writeFileSync(registryFile(), JSON.stringify(entry, null, 2));
  } catch (e) {
    log('registry:', e.message);
  }
}

let quitting = false;
function quit() {
  if (quitting) return;
  quitting = true;
  try {
    server.close();
  } catch {}
  for (const s of clients.values()) s.destroy();
  if (!PINNED) fs.rmSync(registryFile(), { force: true });
  process.exit(0);
}
process.stdin.on('end', quit);
process.stdin.on('close', quit);
process.stdout.on('error', quit);

readNative(process.stdin, (msg) => {
  if (msg.type === 'hello') {
    extension = { version: msg.version, userAgent: msg.userAgent, name: msg.name };
    writeRegistry();
    sendStatus();
    return;
  }
  if (msg.type === 'rename') {
    if (extension) extension.name = msg.name;
    writeRegistry();
    return;
  }
  if (msg.id != null && pending.has(msg.id)) {
    const { clientId, id } = pending.get(msg.id);
    pending.delete(msg.id);
    const sock = clients.get(clientId);
    if (sock && !sock.destroyed) sock.write(encodeLine({ id, result: msg.result, error: msg.error }));
  }
});

const server = net.createServer((sock) => {
  const clientId = nextClient++;
  clients.set(clientId, sock);
  sendStatus();
  readLines(sock, (msg) => {
    if (msg.method === 'bridge.hello') {
      sock.write(encodeLine({ id: msg.id, result: { host: VERSION, extension, clientId } }));
      return;
    }
    const requestId = nextRequest++;
    pending.set(requestId, { clientId, id: msg.id });
    toExtension({ id: requestId, client: clientId, method: msg.method, params: msg.params || {} });
  });
  sock.on('error', () => {});
  sock.on('close', () => {
    clients.delete(clientId);
    for (const [k, v] of pending) if (v.clientId === clientId) pending.delete(k);
    toExtension({ type: 'client_gone', client: clientId });
    sendStatus();
  });
});

function listen() {
  server.once('error', onListenError);
  server.listen(PIPE, () => {
    server.removeListener('error', onListenError);
    listening = true;
    log('listening on', PIPE);
    writeRegistry();
    sendStatus();
  });
}

function onListenError(err) {
  listening = false;
  if (err.code === 'EADDRINUSE' && process.platform !== 'win32') {
    // A socket file left by a host that crashed: remove it if nobody answers.
    const probe = net.connect(PIPE);
    probe.once('connect', () => {
      probe.destroy();
      if (!PINNED && PIPE === pipePath()) {
        PIPE = altPipePath(process.pid);
        listen();
        return;
      }
      busy(err);
    });
    probe.once('error', () => {
      try {
        fs.unlinkSync(PIPE);
      } catch {}
      listen();
    });
    return;
  }
  if (err.code === 'EADDRINUSE' && !PINNED && PIPE === pipePath()) {
    // Another Firefox already serves the default pipe: take a pipe of our own.
    PIPE = altPipePath(process.pid);
    listen();
    return;
  }
  busy(err);
}

// The pinned (test) pipe is taken: keep trying, so this host takes over when the
// other one closes.
function busy(err) {
  log('pipe busy:', err.code || err.message);
  sendStatus();
  setTimeout(listen, 5000);
}

listen();
