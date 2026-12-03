---
name: browser-verification
description: Web automation two ways — the browse MCP drives your real browser for interactive, user-simulated verification with handoffs, and the devtools MCP (headless, isolated profile) for console/network forensics, performance traces, profiling, and deep inspection. Use whenever the user wants anything verified, tested, clicked through, or debugged in a browser — "verify this", "test this in the browser", "click through", "simulate a user", "does it look right", "devtools", "screenshot", "why is it slow".
---

# Browser Verification & Debugging

Two browser tools with different relationships to the human's browser: **browse**
drives their real browser — their tabs, logins and extensions — with agent tabs
grouped out of the way; **devtools MCP** launches its own headless browser with
an isolated profile, invisible to the human.

## Routing

| The ask                                                                                                                          | Tool                                            |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| "Verify in a browser", "test this in the browser", "click through", "simulate a user", "check it looks right", "test end-to-end" | **browse**                                      |
| "Debug", "console", "network requests", "performance trace", "profile", "lighthouse", "why is it slow", "CSS/styles"             | **devtools MCP**                                |
| Visual verification plus deep inspection                                                                                         | browse first, then devtools MCP on the same URL |

The default for "verify in a browser" is **browse** — pages get the human's
logins and extensions, no setup. Devtools MCP is for internals: console,
network detail, performance, emulation, and profiling. When ambiguous, prefer
browse, and follow up with devtools if the visual pass surfaces something
needing forensics.

## browse (MCP server + CLI)

A relay pairs with the browse extension in the browser; agent tabs open **in the
background**, in a collapsed group, and close themselves after 10 idle minutes.
The human expands the group to watch. OpenCode gets the plain tools below;
everything is also a CLI (`browse tools` lists them, `browse <tool> --help`
shows a tool's options).

### Opening & driving

- `navigate { url }` opens a background tab and returns its id — pass that
  `tab` to every later call. To reuse a tab across a task, open it named:
  `tabs { action: "new", id: "checkout" }` — asking again returns the same tab
  untouched, and every tool accepts the name.
- `snapshot { tab }` — compact outline with refs (`e12`), iframes included.
  Re-snapshot after navigation or any DOM-changing action; prefer CSS selectors
  when refs keep going stale.
- `click`, `fill`, `type`, `press`, `select`, `hover`, `drag`, `scroll` — on a
  ref or selector, with human-like input. `click`/`fill` fail when something
  covers the target (they name what is on top) unless you pass `force: true`.
- `wait_for { tab, text }` (also a URL or element), `dialog` answers browser
  dialogs, `upload` sets files, `eval { tab }` runs JavaScript in the page.
- `screenshot { tab }` — viewport, full page, an element or a rectangle;
  `screenshot_diff` compares against a baseline. `recording { tab }` captures
  video of a tab.
- Network and console capture live here too: `network { tab }` (credentials
  redacted) and `console { tab }` — fine for quick looks, but hand forensics to
  devtools MCP.

### Handoffs

`handoff { tab, message }` shows a card in the tab and waits: the human does
the login / 2FA / payment, then clicks **Continue**. `tabs` and `status` show
`waiting on you: <message>` — check rather than assume. `demonstrate` asks the
human to show a flow while browse records their steps. Never ask for
credentials in chat when a handoff can do it.

### Guidelines

- **Real logins, no setup.** Sites the human is signed into just work — no
  profile flags or credential forms.
- `allowedOrigins` on `navigate` pins a tab to named sites; `readOnly: true`
  blocks clicks and typing there. Use them when the human asks for caution.
- WebMCP: `webmcp { tab }` lists tools the page publishes; prefer a fitting
  tool over snapshot/click/fill (faster, survives layout changes). Annotations
  are the page's word — confirm with the human before anything consequential.
- Agent tabs clean up after themselves (idle close); `tabs { action: "close" }`
  or closing by `group` tidies a finished task early.
- If the human wants to watch live, have them expand the agent tab group — or
  set "Where agent tabs open" to a separate window in the extension's options
  and then run the Raycast browser-testing layout after opening tabs:
  `open "raycast://extensions/raycast/window-management/browser-testing"`
- `browse status` diagnoses everything: relay, pairing, extension, agent tabs.
- Screenshots and recordings go in `~/Downloads`.

## devtools MCP

Headless browser with an isolated profile — nothing on screen, and never the
human's tabs. Its edge over browse is depth:

- Console & network: `list_console_messages`, `list_network_requests`,
  `get_network_request_detail` (request/response bodies, headers, timings).
- Performance: `performance_start_trace` / `performance_stop_trace` /
  `performance_analyze_insight` — flame charts and insight analysis.
- Audits & profiling: `lighthouse_audit`, `take_heapsnapshot`, `get_css_styles`
  (full cascade with source line numbers).
- Emulation: `emulate` — CPU/network throttling, geolocation, user agent, dark
  mode, forced colors, prefers-contrast/reduced-motion, device viewports.
- Debugging: `evaluate_script`, `take_snapshot`, `inspect_element`.
- Input simulation without visual feedback: `click`, `fill`, `hover`, `drag`.

Prefer devtools MCP when the question is "why" — slow, broken, wrong styles,
failing requests — or when a run needs throttling/emulation. Screenshots go
under ~/Downloads.

## Combining them

For "verify this flow and debug why it's slow": run the flow through browse so
the human can watch and take over handoffs, then reproduce the specific problem
in devtools MCP for the trace, network detail, or throttled run. browse's
`network` and `console` tools are fine for quick captures; hand off to devtools
MCP when you need analysis, not just capture.
