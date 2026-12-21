#!/usr/bin/env node
// Calls one Claudezilla tool from the command line, for a Claude Code session that
// started before the `firefox` MCP server was added (it has no mcp__firefox__* tools).
//
//   node scripts/call.mjs --list
//   node scripts/call.mjs <tool> ['<json arguments>'] [--out <dir>]
//
// Each run is a new client, so it has no current tab: pass tabId (from tabs_create or
// tabs_context) to every tool that acts on a tab. Images are saved to --out (default:
// <temp>/claudezilla) and their paths printed. Exit code 1 when the tool reports an error.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '../mcp/tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const outDir = outIdx >= 0 ? argv.splice(outIdx, 2)[1] : path.join(os.tmpdir(), 'claudezilla');

if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
  console.log('Usage: node scripts/call.mjs --list | <tool> [\'<json arguments>\'] [--out <dir>]');
  process.exit(argv.length ? 0 : 2);
}
if (argv[0] === '--list') {
  for (const t of TOOLS) {
    const props = Object.keys(t.inputSchema?.properties || {});
    console.log(`${t.name}(${props.join(', ')})\n  ${t.description.split('\n')[0]}`);
  }
  process.exit(0);
}

const [name, rawArgs = '{}'] = argv;
if (!TOOLS.some((t) => t.name === name)) {
  console.error(`Unknown tool "${name}". Run with --list to see the tools.`);
  process.exit(2);
}
let args;
try {
  args = JSON.parse(rawArgs);
} catch (e) {
  console.error(`Arguments must be JSON: ${e.message}`);
  process.exit(2);
}

const server = spawn(process.execPath, [path.join(root, 'mcp', 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const waiting = new Map();
let nextId = 1;
server.stdout.setEncoding('utf8');
server.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    waiting.get(msg.id)?.(msg);
  }
});
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claudezilla-cli', version: '1' } });
const reply = await rpc('tools/call', { name, arguments: args });
const result = reply.result || { isError: true, content: [{ type: 'text', text: JSON.stringify(reply.error) }] };
let n = 0;
for (const c of result.content || []) {
  if (c.type === 'text') console.log(c.text);
  else if (c.type === 'image') {
    fs.mkdirSync(outDir, { recursive: true });
    const ext = c.mimeType === 'image/png' ? 'png' : 'jpg';
    const file = path.join(outDir, `${name}-${Date.now()}-${++n}.${ext}`);
    fs.writeFileSync(file, Buffer.from(c.data, 'base64'));
    console.log(`[image saved: ${file}]`);
  }
}
server.stdin.end();
setTimeout(() => process.exit(result.isError ? 1 : 0), 100);
