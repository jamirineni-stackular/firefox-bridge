#!/usr/bin/env node
// Registers the Claudezilla native host with Firefox for the current user and prints
// the command that adds the MCP server to Claude Code.
//
//   node scripts/install.mjs              register
//   node scripts/install.mjs --uninstall  remove the registration
//
// Windows: Firefox finds native hosts through HKCU\Software\Mozilla\NativeMessagingHosts.
// From the Claude desktop app, run this in its Terminal panel: the app keeps a private
// copy of HKCU for the processes it starts, which Firefox would not see.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOST_NAME, EXTENSION_ID } from '../shared/framing.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uninstall = process.argv.includes('--uninstall');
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
  console.log('Removed the Claudezilla native host registration.');
  console.log('To remove the MCP server from Claude Code: claude mcp remove firefox --scope user');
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
  description: 'Claudezilla native host: relays Claude Code sessions to Firefox',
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

Restart Firefox if it was running, so the extension finds the host.

Add the MCP server to Claude Code (new sessions get mcp__firefox__* tools):
  claude mcp add --scope user firefox -- "${node}" "${server}"`);
