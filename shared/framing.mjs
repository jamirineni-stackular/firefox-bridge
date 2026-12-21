// Wire formats shared by the native host and the MCP server.
//
//   Firefox extension <-> native host : native messaging (4-byte little-endian length + UTF-8 JSON)
//   native host <-> MCP servers       : newline-delimited JSON over a local pipe / Unix socket
import os from 'node:os';
import path from 'node:path';

export const HOST_NAME = 'fox_bridge';
export const EXTENSION_ID = '{b62aff94-27ff-48e1-a0ef-935b3936d853}';
export const VERSION = '0.1.1';

// Firefox refuses host-to-extension messages over 1 MB, so bigger ones go in pieces.
const MAX_TO_EXTENSION = 900 * 1024;
const CHUNK_CHARS = 256 * 1024;

function userName() {
  try {
    return os.userInfo().username || 'user';
  } catch {
    return process.env.USERNAME || process.env.USER || 'user';
  }
}

/** The local address the native host listens on and every MCP server connects to. */
export function pipePath() {
  if (process.env.FOX_BRIDGE_PIPE) return process.env.FOX_BRIDGE_PIPE;
  const user = userName().replace(/[^A-Za-z0-9_.-]/g, '_');
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\fox-bridge-${user}`
    : path.join(os.tmpdir(), `fox-bridge-${user}.sock`);
}

/**
 * The address a test Firefox started by scripts/dev-firefox.mjs uses instead, so the
 * smoke test can never reach the everyday Firefox's Claudezilla (which owns pipePath()).
 */
export function testPipePath() {
  const user = userName().replace(/[^A-Za-z0-9_.-]/g, '_');
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\fox-bridge-test-${user}`
    : path.join(os.tmpdir(), `fox-bridge-test-${user}.sock`);
}

export function encodeNative(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Calls onMessage for every native-messaging frame read from the stream. */
export function readNative(stream, onMessage) {
  let chunks = [];
  let have = 0;
  let need = -1;
  const take = (n) => {
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    chunks = rest.length ? [rest] : [];
    have = rest.length;
    return out;
  };
  stream.on('data', (chunk) => {
    chunks.push(chunk);
    have += chunk.length;
    for (;;) {
      if (need < 0) {
        if (have < 4) return;
        need = take(4).readUInt32LE(0);
      }
      if (have < need) return;
      const body = take(need);
      need = -1;
      let msg;
      try {
        msg = JSON.parse(body.toString('utf8'));
      } catch {
        continue;
      }
      onMessage(msg);
    }
  });
}

let chunkSeq = 0;
/** Splits a host-to-extension message into frames Firefox will accept. */
export function framesForExtension(msg) {
  const text = JSON.stringify(msg);
  if (Buffer.byteLength(text, 'utf8') <= MAX_TO_EXTENSION) return [msg];
  const id = `c${Date.now().toString(36)}${(chunkSeq++).toString(36)}`;
  const n = Math.ceil(text.length / CHUNK_CHARS);
  const frames = [];
  for (let i = 0; i < n; i++) {
    frames.push({ __chunk: { id, i, n, data: text.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) } });
  }
  return frames;
}

/** Calls onMessage for every JSON line read from the stream. */
export function readLines(stream, onMessage) {
  let parts = [];
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    let start = 0;
    let i;
    while ((i = d.indexOf('\n', start)) >= 0) {
      parts.push(d.slice(start, i));
      const line = parts.join('');
      parts = [];
      start = i + 1;
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      onMessage(msg);
    }
    if (start < d.length) parts.push(d.slice(start));
  });
}

export const encodeLine = (msg) => JSON.stringify(msg) + '\n';
