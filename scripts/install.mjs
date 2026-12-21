#!/usr/bin/env node
// Registers the Fox Bridge native host with Firefox for the current user, and adds the
// MCP server to Claude Code (as "firefox", for all your projects) when the claude
// command is available.
//
//   node scripts/install.mjs              register both
//   node scripts/install.mjs --no-claude  register the native host only
//   node scripts/install.mjs --uninstall  remove both
//
// Windows: Firefox finds native hosts through HKCU\Software\Mozilla\NativeMessagingHosts.
// From the Claude desktop app, run this in its Terminal panel: the app keeps a private
// copy of HKCU for the processes it starts, which Firefox would not see.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOST_NAME, EXTENSION_ID } from '../shared/framing.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uninstall = process.argv.includes('--uninstall');
const withClaude = !process.argv.includes('--no-claude');
const ADDON_URL = 'https://addons.mozilla.org/firefox/addon/fox-bridge-for-claude-code/';

// Runs the claude CLI; on Windows it may be a .cmd shim, which needs a shell.
function claude(args) {
  let r = spawnSync('claude', args, { encoding: 'utf8' });
  if (r.error && process.platform === 'win32') {
    const quoted = args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
    r = spawnSync('claude', quoted, { encoding: 'utf8', shell: true });
  }
  return r.error ? { ok: false, out: String(r.error.message) } : { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` };
}
const node = process.execPath;
const hostScript = path.join(root, 'host', 'native-host.mjs');
const outDir = path.join(root, 'host', 'generated');
const regKey = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;

function unixManifestDir() {
  return process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts')
    : path.join(os.homedir(), '.mozilla', 'native-messaging-hosts');
}

if (uninstall) {
  if (process.platform === 'win32') {
    try {
      execFileSync('reg', ['delete', regKey, '/f'], { stdio: 'ignore' });
    } catch {}
  } else {
    fs.rmSync(path.join(unixManifestDir(), `${HOST_NAME}.json`), { force: true });
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  console.log('Removed the Fox Bridge native host registration.');
  if (withClaude) {
    const r = claude(['mcp', 'remove', 'firefox', '--scope', 'user']);
    console.log(r.ok ? 'Removed the firefox MCP server from Claude Code.' : 'To remove the MCP server from Claude Code: claude mcp remove firefox --scope user');
  }
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });

let launcher;
if (process.platform === 'win32') {
  launcher = path.join(outDir, 'fox-bridge-host.bat');
  fs.writeFileSync(launcher, `@echo off\r\n"${node}" "${hostScript}" %*\r\n`);
} else {
  launcher = path.join(outDir, 'fox-bridge-host.sh');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${node}" "${hostScript}" "$@"\n`, { mode: 0o755 });
}

const manifest = {
  name: HOST_NAME,
  description: 'Fox Bridge native host: relays Claude Code sessions to Firefox',
  path: launcher,
  type: 'stdio',
  allowed_extensions: [EXTENSION_ID],
};

let manifestPath;
if (process.platform === 'win32') {
  manifestPath = path.join(outDir, `${HOST_NAME}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  execFileSync('reg', ['add', regKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { stdio: 'ignore' });
  const check = execFileSync('reg', ['query', regKey, '/ve'], { encoding: 'utf8' });
  if (!check.includes(manifestPath)) throw new Error(`Registry check failed:\n${check}`);
} else {
  const dir = unixManifestDir();
  fs.mkdirSync(dir, { recursive: true });
  manifestPath = path.join(dir, `${HOST_NAME}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

const server = path.join(root, 'mcp', 'server.mjs');
console.log(`Native host registered for Firefox.
  manifest: ${manifestPath}
  launcher: ${launcher}${process.platform === 'win32' ? `\n  registry: ${regKey}` : ''}
`);

const manual = `  claude mcp add --scope user firefox "${node}" "${server}"`;
if (!withClaude) {
  console.log(`Add the MCP server to Claude Code yourself:\n${manual}`);
} else {
  const existing = claude(['mcp', 'get', 'firefox']);
  if (existing.ok && existing.out.includes(server)) {
    console.log('Claude Code already has the firefox MCP server.');
  } else {
    if (existing.ok) claude(['mcp', 'remove', 'firefox', '--scope', 'user']);
    const added = claude(['mcp', 'add', '--scope', 'user', 'firefox', node, server]);
    console.log(
      added.ok
        ? 'Added the firefox MCP server to Claude Code. New Claude Code sessions get the mcp__firefox__* tools.'
        : `Could not run the claude command (${added.out.trim().split('\n')[0]}). Add the MCP server yourself:\n${manual}`,
    );
  }
}
console.log(`
Firefox add-on, if it isn't installed yet: ${ADDON_URL}
Restart Firefox if it was running, so the add-on finds the native host.`);
