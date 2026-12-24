# Fox Bridge for Claude Code

Lets Claude Code drive Firefox the way Claude in Chrome drives Chrome, with
**Multi-Account Containers** built in: Claude can list your containers, open a tab in
a given container (so it works signed in as that container's account), and see which
container every tab is in. Several Claude Code sessions can share one Firefox, each in
its own named tab group, and you see where Claude is acting: its cursor, a glow around
the tab and a Stop button.

No dependencies and no build step: plain JavaScript and Node 20+. MIT licensed. Not
affiliated with, or endorsed by, Anthropic or Mozilla.

## Install

You need Firefox 140 or later, Node.js 20 or later, and Claude Code.

1. **Add the Firefox add-on**: [Fox Bridge for Claude Code](https://addons.mozilla.org/firefox/addon/fox-bridge-claude-code/)
   on Firefox Add-ons.
2. **Get this repository** (`git clone https://github.com/jamirineni-stackular/firefox-bridge`
   or download the ZIP) and keep the folder where it is: Firefox runs the helper from it.
3. **Run the setup** in a terminal, from that folder:

   ```powershell
   node scripts/install.mjs
   ```

   It registers the helper with Firefox (on Windows, a per-user registry key; on macOS
   and Linux, a file in Firefox's native-messaging folder) and adds the `firefox` MCP
   server to Claude Code for all your projects. In the Claude desktop app, run it in the
   Terminal panel, not through Claude's Bash tool: the app keeps a private copy of the
   registry for processes it starts, which Firefox can't see.
4. **Restart Firefox**, then start a new Claude Code session: it has `mcp__firefox__*` tools.

`node scripts/install.mjs --uninstall` removes both registrations.

## How it works

```
Claude Code ──stdio MCP──> mcp/server.mjs ──local pipe──> host/native-host.mjs ──native messaging──> extension
 (one server per session)                                  (Firefox starts it)                 background.js + content.js
```

- Firefox starts the native host when the extension loads; the host listens on
  `\\.\pipe\fox-bridge-<user>` (a Unix socket on macOS and Linux) and exits with Firefox.
  A second Firefox (another profile) listens on a pipe of its own. Each host records
  itself in `~/.fox-bridge/browsers`, which is how sessions list and pick browsers.
- Each Claude Code session runs its own MCP server, which connects to that pipe. It
  names the session's tab group after the Claude Code session's title, which it reads
  from the session's own record (`~/.claude/projects/*/<session id>.jsonl`, the
  "custom-title" entries only), and follows it when the title changes. Before a title
  exists it uses the project folder; `FOX_BRIDGE_SESSION_NAME` overrides both.
- The extension runs each command: tabs, containers, screenshots and GIFs in the
  background page; reading the page, simulating input and the in-page indicator in a
  content script in every frame.

## Tools

| Tool | What it does |
| --- | --- |
| `containers_list`, `containers_create` | List or add containers |
| `tabs_context {createIfEmpty}` | Tabs with id, window, container, tab group, title, URL; this session's group first |
| `tabs_create {url, container}` | New tab in the session's tab group, in a container (name or cookieStoreId) |
| `tabs_select`, `tabs_close` | Switch to or close a tab |
| `navigate {url, newTab, container}` | Load a URL, back / forward / reload, or open it in a new tab of the group |
| `computer` | screenshot, click (left, right, double, triple), hover, type, key, scroll, scroll_to, drag, zoom, wait; `scale` and `save_to_disk` for images; `action_summary` is shown to you in the page |
| `read_page`, `find` | Accessibility-style tree with refs (`ref_N`, `f<frame>_ref_N` in iframes); `find` takes plain descriptions such as "login button" |
| `form_input` | Set inputs, selects, checkboxes, contenteditable by ref (works with React) |
| `get_page_text`, `javascript_tool` | Page text; run JavaScript in the page (REPL: top-level await, last value returned) |
| `read_console_messages`, `read_network_requests` | Console output and errors; request log with request and response bodies by `requestId` |
| `resize_window`, `file_upload` | Window size; attach local files to a file input |
| `upload_image` | Put a screenshot into a file input (`ref`) or drop it on a page (`coordinate`) |
| `gif_creator` | Record actions and export an animated GIF with click circles, labels and a progress bar |
| `request_user_action` | Ask you to do a step (sign in, CAPTCHA, payment) and wait for Done |
| `session_name` | Rename the session's tab group ("Claude · <name>") |
| `browser_batch` | Several tool calls in one round trip, stopping at the first error |
| `list_connected_browsers`, `select_browser`, `switch_browser` | Pick which Firefox (profile) a session uses |

Tools take an optional `tabId`; without one they use the session's current tab (the
last tab it opened, selected or used). A session that has no tab yet must open one: no
tool falls back to your own active tab. Screenshot pixels are the click coordinates.

## What you see in Firefox

- **Claude's cursor**, an orange arrow labelled "Claude", glides to each click, hover,
  drag or scroll point; clicks ripple and drags leave an arrow. Typing and form fills
  outline the field.
- **A glow around the tab and a bar at the bottom** ("Claude is working · <session>",
  or what the action does) while a session works, with a **Stop Claude** button.
  Stop pauses Fox Bridge: every session gets "the user pressed Stop" until you resume
  it from the toolbar button. Only real clicks count; a page can't press it.
- **A flashing dot on the tab** Claude is working in, on top of the site's own icon, so
  you can find it in the tab strip. Each session has one: it moves when Claude moves to
  another tab, keeps flashing while Claude thinks between steps, and goes out 30 seconds
  after the last action. On sites whose policy refuses the icon it flashes in front of
  the tab's title instead. With reduced motion turned on, it stays lit.
- **Named tab groups**: each session's tabs go into its own coloured group named after
  the Claude Code session that opened them, e.g. "Claude · Firefox extension for Claude".
  Claude can rename it with `session_name`.
- **Requests to you** (`request_user_action`, and site permission prompts) appear as a
  card at the top of the tab with buttons, survive page loads, bring the tab to the
  front and raise a desktop notification.
- None of this shows in Claude's screenshots or GIFs.

The toolbar button shows the state (green: connected; the number is how many Claude
Code sessions are connected), a **Pause** switch, and **Settings**:

- **Where Claude may act**: on any site without asking (the default), or ask in the
  page before acting on a site you haven't allowed.
- **Blocked sites**: Claude never acts on these (a site covers its subdomains).
- **Let Claude run JavaScript in pages**: off for new installs. `javascript_tool` runs
  code Claude writes inside the page, which can do anything the page can; turn it on for
  debugging or calling a site's APIs.
- **Name of this browser**, shown to Claude when several are connected.
- A request from `switch_browser` shows here as "Use this Firefox".

## Signing in and password managers

Claude never types passwords, and Fox Bridge never shows them: `read_page` reports a
filled password field as `value=(hidden)`, and marks fields Firefox autofilled as
`autofilled`. Extensions can't read Firefox's saved passwords or trigger another
add-on's autofill, so sign-ins work like this:

1. If Firefox (or your password manager's "autofill on page load") fills the form when
   Claude opens the page, Claude sees the filled fields and just submits.
2. Otherwise Claude calls `request_user_action`: a card asks you to sign in; you fill it
   with your password manager and click **Done**, and Claude carries on.

Firefox autofills on load only when it has exactly one saved login for the site. For
several accounts on one site (one per container), the container's own sign-in usually
persists; choose "stay signed in" where offered.

## Claude in Chrome feature inventory

| Claude in Chrome | Fox Bridge |
| --- | --- |
| `tabs_context_mcp {createIfEmpty}` (the session's tab group) | `tabs_context {createIfEmpty}`: all tabs, this session's group first |
| `tabs_create_mcp`, `tabs_close_mcp` | `tabs_create` (plus `url`, `container`), `tabs_close`, `tabs_select` |
| `navigate {url, tabId, newTab, force}` | `navigate {url, tabId, newTab, container}`; `force` (discard "Leave site?") not supported |
| `computer`: 13 actions, `modifiers`, `repeat`, `scale`, `save_to_disk`, `action_summary` | Same |
| `read_page {filter, depth, ref_id, max_chars}`, `find` (natural language) | Same; `find` matches plain descriptions by rules, not a model |
| `form_input`, `get_page_text`, `javascript_tool` (REPL) | Same |
| `read_console_messages`, `read_network_requests` (`clear`, `urlPattern`, `limit`) | Same, plus `requestId` for request and response bodies |
| `resize_window`, `file_upload`, `upload_image` (ref or drop coordinate) | Same |
| `gif_creator` (record, export with overlays) | Same; export writes the file to disk and returns its path |
| `browser_batch` | Same |
| `list_connected_browsers`, `select_browser`, `switch_browser` | Same, for Firefox profiles on this computer |
| Named, coloured tab group per session | Same (Firefox 139+ tab groups) |
| Claude's cursor, working glow, Stop button | Same, plus a flashing dot on the tab |
| Site permissions (ask / allow / blocked sites) | Toolbar Settings: act everywhere or ask per site, blocked list |
| Takes over for the user (sign-in, CAPTCHA) | `request_user_action` card with Done |
| Password manager | Firefox or manager autofill on page load; otherwise the user fills it via `request_user_action` |
| Containers | Only here: `containers_list`, `containers_create`, `container` on tabs |
| Side-panel chat, shortcuts, scheduled tasks | Not in the browser: Claude Code is the chat, and scheduling is Claude Code's |

## Privacy

Fox Bridge has no server and collects nothing for its author. What it reads from Firefox
(page text and structure, screenshots, tab titles and addresses, console messages and
network requests of tabs Claude uses, and form values other than passwords) goes only to
the helper on your computer, and from there to the Claude Code sessions you run. Claude
Code sends what it reads to Anthropic to answer you, under your Claude account's terms.
Nothing is stored except your settings and, briefly, recent screenshots and recordings
in memory. Firefox lists the data at install ("website content" and "browsing
activity"). Pause, Stop, blocked sites and ask-before-acting in the toolbar button
control when Claude can act.

## Other ways to load the add-on

- **A separate Firefox profile for Claude, without installing from Firefox Add-ons.**
  `node scripts/dev-firefox.mjs` starts Firefox with the profile `~/.fox-bridge/dev-profile`
  and loads the extension from this folder. Run it again after every Firefox restart.
  While that Firefox runs, its remote debugging port (6123) accepts any local
  connection, so never point `--profile` at your everyday profile.
- **Firefox Developer Edition or Nightly** accept the unsigned extension with
  `xpinstall.signatures.required` set to false.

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
a tab. Images are saved to `--out` (default `<temp>\fox-bridge`) and their paths printed.

## Develop and test

```powershell
node scripts/dev-firefox.mjs --profile <throwaway dir>   # start a test Firefox with the extension
node scripts/dev-firefox.mjs --reload                    # reload it after editing extension/
node scripts/smoke.mjs                                   # 77 end-to-end checks against that Firefox
```

`smoke.mjs` serves local fixture pages, creates two containers (`Fox Test A`, `Fox Test B`)
and checks cookie isolation between them, refs, clicks (also in same- and cross-origin
iframes), typing, keys, forms, upload, scrolling, zoom, console, network, JavaScript,
new-tab links, navigation, tab groups, the in-page indicator, the flashing dot, `upload_image` (input and
drop), GIF export, `browser_batch` and `request_user_action`. The Stop button, the
site-permission card and "Use this Firefox" need real clicks, so they aren't covered.

The test Firefox and `smoke.mjs` use their own pipe (`fox-bridge-test-<user>`), so the
checks never reach Fox Bridge in your everyday Firefox, which owns the normal pipe.
Start the test Firefox with `dev-firefox.mjs` before running them. Temporary installs
have JavaScript turned on, so the checks can use `javascript_tool`.

### Releasing

Raise `version` in `extension/manifest.json`, then `npm run lint` and `npm run build`,
which writes `dist/fox_bridge_for_claude_code-<version>.zip`. Upload it on the Firefox
Add-ons Developer Hub as a new version (Mozilla needs an account with two-step
authentication). `npm run lint` reports one `eval` warning: that is `javascript_tool`.

## Limits

- Input is simulated inside the page (`isTrusted` is false): Firefox gives extensions no
  debugger API. CSS `:hover` styles, native `<select>` popups (use `form_input`), pop-up
  windows that scripts open from a click, and sites that check `isTrusted` won't respond.
  Links with `target=_blank` are opened by the extension in a new tab in the same container.
- Clipboard shortcuts (ctrl+c / x / v) aren't simulated; use `type`.
- Console capture wraps the page's `console` only in tabs a Claude session uses (it
  changes the source location DevTools shows for those messages).
- Sessions use the first Firefox that runs Fox Bridge unless they pick another
  (`select_browser`, `switch_browser`).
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

## License

MIT. See [LICENSE](LICENSE).
