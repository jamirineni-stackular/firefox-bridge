#!/usr/bin/env node
// Starts Firefox with a separate profile and loads the extension as a temporary
// add-on over Firefox's remote debugging protocol (what `web-ext run` does), with
// no npm packages. Release Firefox keeps a temporary add-on until it closes.
//
//   node scripts/dev-firefox.mjs [--profile DIR] [--port 6123] [--firefox PATH] [URL]
//   node scripts/dev-firefox.mjs --reload [--port 6123]   reload the extension in a running one
//
// The profile defaults to ~/.fox-bridge/dev-profile and keeps its sign-ins and
// containers between runs. Never point --profile at your everyday profile: this
// script turns on Firefox's remote debugging server in the profile it uses, and
// that server accepts any local connection while Firefox runs.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testPipePath } from '../shared/framing.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};

const reloadOnly = args.includes('--reload');
if (reloadOnly) args.splice(args.indexOf('--reload'), 1);
const profile = path.resolve(opt('profile', path.join(os.homedir(), '.fox-bridge', 'dev-profile')));
const port = Number(opt('port', '6123'));
const firefox = opt('firefox', findFirefox());
const url = args.find((a) => !a.startsWith('--'));

function findFirefox() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
          'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Mozilla Firefox', 'firefox.exe'),
          'C:\\Program Files\\Firefox Developer Edition\\firefox.exe',
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Firefox.app/Contents/MacOS/firefox']
        : ['/usr/bin/firefox', '/usr/local/bin/firefox', '/snap/bin/firefox'];
  return candidates.find((c) => fs.existsSync(c)) || 'firefox';
}

const PREFS = {
  'devtools.debugger.remote-enabled': true,
  'devtools.chrome.enabled': true,
  'devtools.debugger.prompt-connection': false,
  'browser.shell.checkDefaultBrowser': false,
  'browser.aboutwelcome.enabled': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'datareporting.policy.dataSubmissionPolicyBypassNotification': true,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'privacy.userContext.enabled': true,
  'privacy.userContext.ui.enabled': true,
  'browser.tabs.warnOnClose': false,
};

if (!reloadOnly) {
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(
    path.join(profile, 'user.js'),
    Object.entries(PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n',
  );
  const child = spawn(firefox, ['-profile', profile, '-no-remote', '-new-instance', '--start-debugger-server', String(port), ...(url ? [url] : [])], {
    detached: true,
    stdio: 'ignore',
    // The test Firefox's native host serves its own pipe, apart from the everyday Firefox's.
    env: { ...process.env, FOX_BRIDGE_PIPE: testPipePath() },
  });
  child.on('error', (e) => {
    console.error(`Could not start Firefox (${firefox}): ${e.message}`);
    process.exit(1);
  });
  child.unref();
}

// ---- remote debugging protocol: packets are "<byte length>:<json>" ----------------

function rdpConnect() {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    const waiters = [];
    const packets = [];
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const colon = buf.indexOf(0x3a);
        if (colon < 0) return;
        const len = Number(buf.subarray(0, colon).toString());
        if (buf.length < colon + 1 + len) return;
        const msg = JSON.parse(buf.subarray(colon + 1, colon + 1 + len).toString('utf8'));
        buf = buf.subarray(colon + 1 + len);
        const i = waiters.findIndex((w) => w.from === msg.from);
        if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
        else packets.push(msg);
      }
    });
    sock.once('error', reject);
    sock.once('connect', () => {
      const next = (from) =>
        new Promise((res) => {
          const i = packets.findIndex((p) => p.from === from);
          if (i >= 0) res(packets.splice(i, 1)[0]);
          else waiters.push({ from, resolve: res });
        });
      const request = async (packet) => {
        const body = Buffer.from(JSON.stringify(packet), 'utf8');
        sock.write(`${body.length}:`);
        sock.write(body);
        const reply = await next(packet.to);
        if (reply.error) throw new Error(`${reply.error}: ${reply.message || ''}`);
        return reply;
      };
      resolve({ sock, next, request });
    });
  });
}

async function connectWithRetry() {
  const deadline = Date.now() + 45000;
  for (;;) {
    try {
      return await rdpConnect();
    } catch (e) {
      if (Date.now() > deadline) throw new Error(`Firefox's debugger server did not open on port ${port}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

const rdp = await connectWithRetry();
await rdp.next('root'); // greeting
const rootInfo = await rdp.request({ to: 'root', type: 'getRoot' });
if (!rootInfo.addonsActor) throw new Error('This Firefox has no addons actor; it is too old.');
const res = await rdp.request({ to: rootInfo.addonsActor, type: 'installTemporaryAddon', addonPath: path.join(root, 'extension') });
rdp.sock.end();
if (reloadOnly) console.log(`Reloaded ${res.addon.id}.`);
else {
  console.log(`Loaded ${res.addon.id} into Firefox.
  profile: ${profile}
  debugger port: ${port} (open while this Firefox runs)
Firefox keeps the add-on until it closes; run this script again after a restart.`);
}
process.exit(0);
