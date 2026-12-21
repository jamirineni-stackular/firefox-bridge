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
import {
  VERSION,
  pipePath,
  readNative,
  encodeNative,
  framesForExtension,
  readLines,
  encodeLine,
} from '../shared/framing.mjs';

const PIPE = pipePath();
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
    version: VERSION,
  });
}

let quitting = false;
function quit() {
  if (quitting) return;
  quitting = true;
  try {
    server.close();
  } catch {}
  for (const s of clients.values()) s.destroy();
  process.exit(0);
}
process.stdin.on('end', quit);
process.stdin.on('close', quit);
process.stdout.on('error', quit);

readNative(process.stdin, (msg) => {
  if (msg.type === 'hello') {
    extension = { version: msg.version, userAgent: msg.userAgent };
    sendStatus();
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
  busy(err);
}

// Another Firefox instance (or profile) already serves the pipe. Keep trying, so
// this one takes over when that one closes.
function busy(err) {
  log('pipe busy:', err.code || err.message);
  sendStatus();
  setTimeout(listen, 5000);
}

listen();
