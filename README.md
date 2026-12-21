# Claudezilla

Lets Claude Code drive Firefox the way Claude in Chrome drives Chrome, with
**Multi-Account Containers** built in: Claude can list your containers, open a tab in
a given container (so it works signed in as that container's account), and see which
container every tab is in. Several Claude Code sessions can share one Firefox, each
with its own current tab.

No dependencies and no build step: plain JavaScript and Node 20+. Not affiliated
with Anthropic or Mozilla.

## How it works

```
Claude Code ──stdio MCP──> mcp/server.mjs ──local pipe──> host/native-host.mjs ──native messaging──> extension
 (one server per session)                                  (Firefox starts it)                 background.js + content.js
```

- Firefox starts the native host when the extension loads; the host listens on
  `\\.\pipe\fox-bridge-<user>` (a Unix socket on macOS and Linux) and exits with Firefox.
- Each Claude Code session runs its own MCP server, which connects to that pipe.
- The extension runs each command: tabs, containers and screenshots in the
  background page; reading the page and simulating input in a content script in every frame.

## Tools

| Tool | What it does |
| --- | --- |
| `containers_list`, `containers_create` | List or add containers |
| `tabs_context` | Tabs with id, window, container, title, URL; marks the session's current tab |
| `tabs_create {url, container}` | New tab in a container (name or cookieStoreId) |
| `tabs_select`, `tabs_close`, `navigate` | Switch, close, load a URL or go back / forward / reload |
| `computer` | screenshot, click (left, right, double, triple), hover, type, key, scroll, scroll_to, drag, zoom, wait |
| `read_page`, `find` | Accessibility-style tree with refs (`ref_N`, `f<frame>_ref_N` in iframes) |
| `form_input` | Set inputs, selects, checkboxes, contenteditable by ref (works with React) |
| `get_page_text`, `javascript_tool` | Page text; run JavaScript in the page |
| `read_console_messages`, `read_network_requests` | Console output and errors; request log |
| `resize_window`, `file_upload` | Window size; attach local files to a file input |

Tools take an optional `tabId`; without one they use the session's current tab (the
last tab it created, selected or used). Screenshot pixels are the click coordinates.

## Set up

1. **Register the native host** (once). From the Claude desktop app, run this in its
   Terminal panel, not through Claude's Bash tool: the app keeps a private copy of the
   registry for processes it starts, which Firefox can't see.

   ```powershell
   node scripts/install.mjs
   ```

2. **Add the MCP server to Claude Code** (the install script prints this line with full paths):

   ```powershell
   claude mcp add --scope user firefox node C:\path\to\firefox-bridge\mcp\server.mjs
   ```

   New Claude Code sessions then have `mcp__firefox__*` tools.

3. **Load the extension.** Regular Firefox only runs signed add-ons permanently. Choose one:

   - **A separate Firefox profile for Claude (no signing).**
     `node scripts/dev-firefox.mjs` starts Firefox with the profile `~/.fox-bridge/dev-profile`
     and loads the extension. Sign in to your accounts in containers there once; the
     profile keeps them. Run the script again after every Firefox restart. While this
     Firefox runs, its remote debugging port (6123) accepts any local connection, so
     never point `--profile` at your everyday profile.
   - **Your everyday profile.** Mozilla signs the extension as an unlisted add-on: it
     isn't published, and only someone with the file can install it. You need a Mozilla
     account with two-step authentication turned on.
     1. `npm run build` writes `dist/claudezilla-<version>.zip` (`npm run lint` checks it
        first; the one `eval` warning is the `javascript_tool` tool and doesn't block signing).
     2. On addons.mozilla.org, open the Developer Hub, choose **Submit a New Add-on**, then
        **On your own**, and upload the zip. When signing finishes, download the signed `.xpi`.
     3. Open the `.xpi` in Firefox (`& "C:\Program Files\Mozilla Firefox\firefox.exe" <path to .xpi>`,
        or drag it onto a Firefox window) and choose **Add**.

     For an update, raise `version` in `extension/manifest.json` and run `npm run sign` with
     `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` set to an API key from the Developer Hub
     (Tools, Manage API Keys). It writes the signed `.xpi` to `dist/`; install it the same way.

     Alternatively, Firefox Developer Edition or Nightly accept the unsigned extension with
     `xpinstall.signatures.required` set to false.

   Mozilla requires a new extension to declare data it sends out of the browser. Claudezilla
   sends page content and tab addresses to the helper on this computer, which hands them to
   Claude Code, so it declares `websiteContent` and `browsingActivity`. Firefox lists both
   when you install it, and it needs Firefox 140 or later.

The toolbar button shows the state (green: connected; the number is how many Claude
Code sessions are connected) and has a **Pause** switch that refuses every request.
An orange border flashes on a page while Claude acts on it.

### From a session without the tools

A Claude Code session that started before `claude mcp add` has no `mcp__firefox__*` tools.
It can call the same tools from the command line instead:

```bash
node scripts/call.mjs --list
node scripts/call.mjs tabs_create '{"url":"https://example.com","container":"Work","active":false}'
node scripts/call.mjs computer '{"action":"screenshot","tabId":19}' --out C:/temp/shots
```

(Use Bash or PowerShell 7. Windows PowerShell 5.1 drops the double quotes inside the JSON.)

Each run is a new client with no current tab, so pass `tabId` to every tool that acts on
a tab. Images are saved to `--out` (default `<temp>\claudezilla`) and their paths printed.

## Develop and test

```powershell
node scripts/dev-firefox.mjs --profile <throwaway dir>   # start a test Firefox with the extension
node scripts/dev-firefox.mjs --reload                    # reload it after editing extension/
node scripts/smoke.mjs                                   # 58 end-to-end checks against that Firefox
```

`smoke.mjs` serves local fixture pages, creates two containers (`Fox Test A`, `Fox Test B`)
and checks cookie isolation between them, refs, clicks (also in same- and cross-origin
iframes), typing, keys, forms, upload, scrolling, zoom, console, network, JavaScript,
new-tab links and navigation.

The test Firefox and `smoke.mjs` use their own pipe (`fox-bridge-test-<user>`), so the
checks never reach Claudezilla in your everyday Firefox, which owns the normal pipe.
Start the test Firefox with `dev-firefox.mjs` before running them.

## Limits

- Input is simulated inside the page (`isTrusted` is false): Firefox gives extensions no
  debugger API. CSS `:hover` styles, native `<select>` popups (use `form_input`), pop-up
  windows that scripts open from a click, and sites that check `isTrusted` won't respond.
  Links with `target=_blank` are opened by the extension in a new tab in the same container.
- Clipboard shortcuts (ctrl+c / x / v) aren't simulated; use `type`.
- Console capture wraps the page's `console` only in tabs a Claude session uses (it
  changes the source location DevTools shows for those messages).
- One Firefox instance serves the pipe at a time; a second waits and takes over when
  the first closes.
- Firefox blocks extensions on `about:` pages, addons.mozilla.org and some built-in pages.
  It also shows some http(s) responses in its own viewers (JSON, PDF, bare images and
  media) that extensions can't read; `tabs_create` and `navigate` add a note when that
  happens. Fetch a JSON API with `javascript_tool` from an ordinary page instead.
- `read_network_requests` keeps response bodies only for fetch and XMLHttpRequest calls
  in tabs a session has used (the first 256 KB of each, the last 200 responses).
- A background tab Firefox hasn't painted yet reports a 0x0 viewport; a screenshot paints
  it. Clicks by ref work either way.
- If the Multi-Account Containers add-on has "always open this site in container X",
  it may reopen a tab Claude created in another container.
