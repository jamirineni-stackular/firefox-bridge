# Firefox Add-ons listing: Fox Bridge for Claude Code

The text for the public listing on addons.mozilla.org, kept here so the next version's
listing starts from it.

## Name

Fox Bridge for Claude Code

## URL slug

fox-bridge-claude-code

## Summary (250 characters at most)

Let Claude Code use your Firefox: open tabs in any Multi-Account Container, read and act on pages, take screenshots and hand steps back to you. Needs the free Fox Bridge helper (Node.js) from GitHub.

## Description

Fox Bridge lets Claude Code, Anthropic's coding agent, work in your own Firefox, with your
containers and sign-ins, the way Claude in Chrome works in Chrome.

**Containers built in.** Claude can list your Multi-Account Containers, open a tab in one
(so it works signed in as that container's account) and see which container every tab is in.

**What Claude can do**
- Open, switch and close tabs; navigate.
- Read pages as an accessibility tree or as text; find elements by description.
- Click, type, press keys, scroll, drag, fill forms and upload files.
- Take screenshots and zoom; record a GIF of what it did.
- Read console messages and network requests, with request and response bodies.
- Hand a step back to you (a sign-in, a CAPTCHA, a payment) and wait until you click Done.

**What you see**
- Claude's cursor moves to each click, and a glow and a bar mark the tab it works in, with
  a Stop Claude button.
- A flashing dot on the tab's icon shows which tab Claude is working in.
- Each Claude Code session's tabs go into their own named tab group.

**You stay in control**
- Pause, or press Stop Claude, to refuse every request.
- Block sites Claude must never act on, or have it ask before acting on a new site.
- Running JavaScript in pages is off until you turn it on.
- Claude never types or sees passwords: your password manager fills sign-ins, or you do.

**Setup** (Windows, macOS, Linux; Firefox 140+, Node.js 20+):
1. Install this add-on.
2. Get the helper: https://github.com/jamirineni-stackular/firefox-bridge
3. In that folder, run `node scripts/install.mjs`. It connects the helper to Firefox and adds
   the `firefox` tools to Claude Code.
4. Restart Firefox and start a new Claude Code session.

Without the helper the add-on does nothing. Fox Bridge is open source (MIT) and is not
affiliated with or endorsed by Anthropic or Mozilla.

## Categories

Web Development; Tabs

## Support site and homepage

https://github.com/jamirineni-stackular/firefox-bridge/issues
https://github.com/jamirineni-stackular/firefox-bridge

## License

MIT License

## Privacy policy

Fox Bridge for Claude Code has no server and collects nothing for its author.

What it reads: when a Claude Code session on your computer asks it to, Fox Bridge reads
the text and structure of pages, screenshots, tab titles and addresses, and, for tabs
Claude uses, console messages, network requests and their bodies, and form field values.
It never reads the values of password fields.

Where it goes: only to the Fox Bridge helper program on your computer, through Firefox's
native messaging, which passes it to the Claude Code sessions you run. Claude Code sends
what it reads to Anthropic to answer your requests, under your agreement with Anthropic.
Fox Bridge sends nothing anywhere else.

What it keeps: your settings (blocked and allowed sites, the browser's name, the
JavaScript switch) in Firefox's storage for add-ons. Recent screenshots, network bodies and
GIF frames stay in memory for a short time and are gone when Firefox closes.

Your control: Pause and Stop Claude refuse every request; blocked sites are never read
or acted on; "ask before acting" asks you for each new site; running JavaScript stays off
unless you turn it on. Removing the add-on, and running `node scripts/install.mjs
--uninstall`, removes everything.

## Notes to reviewer

The add-on is the `extension/` folder of https://github.com/jamirineni-stackular/firefox-bridge
with no build step: the uploaded files are the source.

It talks only to a local native-messaging host (`fox_bridge`, a Node.js script in the same
repository), which relays requests from Claude Code's MCP server on the same computer.
Nothing is fetched from a server.

`eval` (content.js) is used only by the `javascript_tool` tool, which runs code the user's
own Claude Code session sends for debugging. It is off by default for new installs and
turned on by the user in the toolbar popup's Settings.

To try it: install the add-on, clone the repository, run `node scripts/install.mjs`
(Node 20+), then `node scripts/call.mjs tabs_create '{"url":"https://example.com"}'` and
`node scripts/call.mjs read_page '{"tabId":<id>}'` call the tools without Claude Code.
