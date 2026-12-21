#!/usr/bin/env node
// Claudezilla MCP server (stdio). Claude Code starts one per session; it connects to
// the native host's pipe, which Firefox keeps open while the extension runs.
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { VERSION, pipePath, readLines, encodeLine } from '../shared/framing.mjs';
import { TOOLS, INSTRUCTIONS, timeoutFor } from './tools.mjs';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_UPLOAD = 20 * 1024 * 1024;

// ---- connection to the native host -------------------------------------------

let sock = null;
let connecting = null;
let nextId = 1;
const waiting = new Map();

function notRunning(err) {
  return new Error(
    'Firefox is not connected. Start Firefox with the Claudezilla extension loaded ' +
      '(scripts/dev-firefox.mjs for the test profile), and check that the native host is registered ' +
      `(node scripts/install.mjs). Detail: ${err.code || err.message}`,
  );
}

function connectBridge() {
  if (sock && !sock.destroyed) return Promise.resolve(sock);
  if (connecting) return connecting;
  connecting = new Promise((resolve, reject) => {
    const s = net.connect(pipePath());
    s.on('error', () => {});
    s.once('error', (err) => {
      connecting = null;
      reject(notRunning(err));
    });
    s.once('connect', () => {
      sock = s;
      connecting = null;
      resolve(s);
    });
    s.on('close', () => {
      if (sock === s) sock = null;
      for (const w of waiting.values()) {
        clearTimeout(w.timer);
        w.reject(new Error('Firefox closed the connection (Firefox quit, or the extension was reloaded).'));
      }
      waiting.clear();
    });
    readLines(s, (msg) => {
      const w = waiting.get(msg.id);
      if (!w) return;
      waiting.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.error) w.reject(new Error(msg.error));
      else w.resolve(msg.result);
    });
  });
  return connecting;
}

async function bridge(method, params, timeoutMs) {
  const s = await connectBridge();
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

async function callTool(name, args) {
  if (!TOOLS.some((t) => t.name === name)) {
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  }
  try {
    const params = name === 'file_upload' ? await withFiles(args) : args;
    const result = await bridge(name, params, timeoutFor(name, args));
    return { content: result.content || [{ type: 'text', text: String(result.text ?? '') }], isError: !!result.isError };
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
