# computer-use-mcp

💻 An model context protocol server for Claude to control your computer. This is very similar to [computer use](https://docs.anthropic.com/en/docs/build-with-claude/computer-use), but easy to set up and use locally.

> [!NOTE]
> This is the **Windows-first V2 fork** of [domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp), maintained by [Melih Zafer Hyusein](https://github.com/melihzafer) packaged as `@melihzafer/computer-use-mcp`. If you're switching over from the upstream package, see [MIGRATION.md](MIGRATION.md).
>
> **npm release pending.** Until it is published, the `npx` commands below do not work yet: clone this repository, run `npm install && npm run build`, and use `node /path/to/computer-use-mcp/dist/main.js` as the command.

Here's Claude Haiku 4.5 changing my desktop background (4x speed):

https://github.com/user-attachments/assets/cd0bc190-52c4-49db-b3bc-4b8a74544789

> [!WARNING]
> At time of writing, models make frequent mistakes and are vulnerable to prompt injections. As this MCP server gives the model complete control of your computer, this could do a lot of damage. You should therefore treat this like giving a hyperactive toddler access to your computer - you probably want to supervise it closely, and consider only doing this in a sandboxed user account.

## Installation

<details>
<summary><strong>Claude Code</strong></summary>

Run:

```bash
claude mcp add --scope user --transport stdio computer-use -- npx -y @melihzafer/computer-use-mcp
```

This installs the server at user scope (available in all projects). To install locally (current directory only), omit `--scope user`.

</details>

<details>
<summary><strong>Claude Desktop</strong></summary>

#### (Recommended) Via manual .mcpb installation

1. Find the latest mcpb build in [the GitHub Actions history](https://github.com/melihzafer/computer-use-mcp/actions/workflows/ci.yaml?query=branch%3Amain) (the top one)
2. In the 'Artifacts' section, download the `computer-use-mcp-mcpb` file
3. Rename the `.zip` file to `.mcpb`
4. Double-click the `.mcpb` file to open with Claude Desktop
5. Click "Install"

#### (Advanced) Alternative: Via JSON configuration

1. Install [Node.js](https://nodejs.org/en/download)
2. Open Claude Desktop and go to Settings → Developer
3. Click "Edit Config" to open your `claude_desktop_config.json` file
4. Add the following configuration to the "mcpServers" section:

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "npx",
      "args": [
        "-y",
        "@melihzafer/computer-use-mcp"
      ]
    }
  }
}
```

5. Save the file and restart Claude Desktop

</details>

<details>
<summary><strong>Cursor</strong></summary>

#### (Recommended) Via one-click install

1. Click [![Install MCP Server](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=computer-use&config=eyJjb21tYW5kIjoibnB4IC15IEBtZWxpaHphZmVyL2NvbXB1dGVyLXVzZS1tY3AifQ%3D%3D)

#### (Advanced) Alternative: Via JSON configuration

Create either a global (`~/.cursor/mcp.json`) or project-specific (`.cursor/mcp.json`) configuration file:

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "npx",
      "args": ["-y", "@melihzafer/computer-use-mcp"]
    }
  }
}
```

</details>

<details>
<summary><strong>Cline</strong></summary>

#### (Recommended) Via marketplace

1. Click the "MCP Servers" icon in the Cline extension
2. Search for "Computer Use" and click "Install"
3. Follow the prompts to install the server

> [!NOTE]
> Cline's marketplace listings are community-curated and may point at the upstream `computer-use-mcp` package rather than this fork. To make sure you're running this fork, use the JSON configuration below.

#### (Advanced) Alternative: Via JSON configuration

1. Click the "MCP Servers" icon in the Cline extension
2. Click on the "Installed" tab, then the "Configure MCP Servers" button at the bottom
3. Add the following configuration to the "mcpServers" section:

```json
{
  "mcpServers": {
    "computer-use": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@melihzafer/computer-use-mcp"]
    }
  }
}
```

</details>

## Tips

This should just work out of the box.

However, to get best results:
- Use a model good at computer use - I recommend [the latest Claude models](https://platform.claude.com/docs/en/about-claude/models/overview).
- Use a small, common resolution - 720p works particularly well. On macOS, you can use [displayoverride-mac](https://github.com/domdomegg/displayoverride-mac) to do this. If you can't use a different resolution, try zooming in to active windows.
- Install and enable the [Rango browser extension](https://chromewebstore.google.com/detail/rango/lnemjdnjjofijemhdogofbpcedhgcpmb). This enables keyboard navigation for websites, which is far more reliable than Claude trying to click coordinates. You can bump up the font size setting in Rango to make the hints more visible.

### Windows

Works out of the box on Windows 11 with no extra setup required. Display scaling (125%, 150%, etc.) is handled automatically — the server reads the true physical pixel dimensions so coordinates are always accurate. For best results, keep a single monitor as your primary display; multi-monitor setups work but coordinates are relative to the primary screen.

For entering long stretches of text, prefer `clipboard_write` followed by a paste shortcut (`Ctrl+V`) rather than `computer:type`. Clipboard paste is far more reliable and much faster than simulating keystrokes character by character.

## How it works

We implement a near identical computer use tool to [Anthropic's official computer use guide](https://docs.anthropic.com/en/docs/build-with-claude/computer-use), with some more nudging to prefer keyboard shortcuts.

This talks to your computer using [nut.js](https://github.com/nut-tree/nut.js)

The server exposes multiple tools:

<!-- BEGIN TOOLS -->
<!-- Generated by scripts/gen-catalog.mjs from src/core/catalog.ts — edit the catalog, not this table. -->
| Tool | Toolset | Platforms | Access | Description |
| ---- | ------- | --------- | ------ | ----------- |
| `computer` | core | All | read, write | Synthetic mouse and keyboard control plus screenshots: clicks, keys, typing, drag, scroll, zoom, waits and cursor position. |
| `list_windows` | core | All | read | [deprecated → window] List all open windows with their titles and positions (screenshot pixel space); use before manage_window. Prefer the v2 window tool with action "list". |
| `manage_window` | core | All | write, destructive | [deprecated → window] Focus, minimize, maximize, restore, move, resize or close a window by its unique title. Prefer the v2 window tool. |
| `open_application` | core | All | write | [deprecated → app] Open an application, file or http(s):// URL by name or path; UNC paths and non-web URI schemes are blocked. Prefer the v2 app tool. |
| `clipboard_read` | core | All | read | [deprecated → clipboard] Read the current text content of the clipboard. Prefer the v2 clipboard tool with action "read". |
| `clipboard_write` | core | All | write | [deprecated → clipboard] Write text to the clipboard; strongly preferred over typing long or special-character text. Prefer the v2 clipboard tool with action "write". |
| `system_info` | core | All | read | [deprecated → system] Get OS, screen resolution, active window and policy/environment info; call once at session start. Prefer the v2 system tool. |
| `computer_batch` | core | All | write | [deprecated → batch] Run up to 50 computer actions in one sequential call, stopping at the first error by default. Prefer the v2 batch tool. |
| `list_ui_elements` | perception | Windows | read | List a window's clickable UI elements with names and screenshot-space coordinates (Windows UIAutomation). |
| `ocr` | perception | Windows | read | Read text from the screen (or a region) with the built-in Windows OCR engine, returning each line with coordinates. |
| `list_displays` | core | All | read | List connected displays with 0-based ids, resolutions, positions and DPI scale. |
| `macro_save` | workflow | All | write | Save a named sequence of computer actions as a reusable macro (teach mode). |
| `macro_list` | workflow | All | read | List all saved macros with name, action count, description and creation date. |
| `macro_run` | workflow | All | write | Replay a saved macro by name; dry_run:true previews the action list without executing. |
| `record_start` | workflow | Windows | gated: recording | Start the opt-in keystroke/click recorder scoped to the focused application (no screenshots taken). |
| `record_stop` | workflow | Windows | gated: recording | Stop the active recording session and save the captured input as a named macro. |
| `desktop_state` | perception | Windows | read | One-call desktop overview: active window title, all open windows with positions, and focused-window UI elements. |
| `wait_for` | perception | Windows | read | Poll until a UI condition holds — window exists/focused, element exists or text present; never throws on timeout. |
| `annotated_screenshot` | perception | Windows | read | Screenshot with numbered red boxes over interactive elements plus a text legend of names and click coordinates. |
| `fill_form` | core | All | write | Fill several form fields in one call: click, optional select-all, type and optional tab per field. |
| `multi_select` | core | All | write | Ctrl/Shift-click several items in one call, holding the modifier for the whole sequence. |
| `virtual_desktop` | vdesktop | Windows | write | Manage Windows virtual desktops (Task View): create, close, next, previous. |
| `run_powershell` | shell | Windows | gated: shell | Execute an arbitrary PowerShell command, returning stdout, stderr and exit code; disabled by default. |
| `manage_process` | process | All | gated: process | List running Windows processes by memory use, or kill by exact pid/name; protected system processes are refused. |
| `notify` | notify | All | write | Show a desktop notification (Windows toast, tray-balloon fallback), attributed to this server. |
| `registry_read` | registry | Windows | gated: registry | Read values or enumerate subkeys of Windows registry keys; strictly read-only by design. |
| `file_system` | fs | All | gated: fs | Read, list, search or write local files; no delete action by design; disabled by default. |
| `web_scrape` | web | All | gated: network | Fetch an http(s) web page and return its readable text content (SSRF-guarded, byte-capped). |
| `browser_tabs` | browser | All | read, gated: browser | List, activate or open tabs in a CDP-enabled Chrome/Edge browser (port 9222). |
| `browser_navigate` | browser | All | gated: browser | Navigate the browser to a URL and wait for the page to finish loading (origin allowlist applies). |
| `browser_snapshot` | browser | All | read | Capture an indexed list of the current page's interactive elements for browser_click/browser_type. |
| `browser_click` | browser | All | gated: browser | Click an interactive element by its browser_snapshot index; the element scrolls into view first. |
| `browser_type` | browser | All | gated: browser | Type text into an element by its browser_snapshot index, optionally clearing first and submitting after. |
| `browser_eval` | browser | All | gated: browser | Execute arbitrary JavaScript in the current browser page and return the result; hard-gated, disabled by default. |
| `snapshot` | core | Windows | read | Take a compact, ref-addressable snapshot of the foreground window: one line per element (e.g. "- button 'Save' [e12] disabled"), a stable snapshot_id, secret fields redacted to [secret], untrusted text sanitised, an optional since diff against an earlier snapshot_id, and a truncation footer when lines are dropped. Refs cover the FULL enumeration even when listing is capped. Then drive elements by ref with the act tool. Windows sidecar only: no screenshot or PowerShell fallback. |
| `act` | core | Windows | write | Drive one UI element by its ref from a snapshot (act {ref: "e12", action: "click"}). The ref is re-verified against the live window before anything runs — a stale ref returns STALE_REF, so take a fresh snapshot and re-select. Actions: click (coordinate click at the element bounds center), invoke/select/toggle (UIA pattern first, coordinate/keyboard fallback preserved in the result), set_value (Value pattern with a verified readback — fails if the element coerces or refuses), focus (verified), type (focus + keyboard, with a click-and-verify fallback). Sidecar-only; no screenshot fallback. |
| `wait` | core | Windows | read | Wait until a UI condition holds — cheaper and more reliable than sleeping between actions. Conditions: exists (a snapshot ref re-matches a live element; resolves against the LATEST snapshot), name (an element name containing value appears; waited server-side), value (an element value containing value appears; polled). Returns {found, snapshot_id? when found via a ref, hint? when not found}. A stale or unknown ref is not an error here, just found:false — take a fresh snapshot. Backend failures are reported as BACKEND_UNAVAILABLE errors, distinct from a condition not being met. |
| `window` | core | All | read, write, destructive | v2 consolidated window control. Actions: list (all open windows with titles and positions, in screenshot pixel space) or focus, minimize, maximize, restore, close, move, resize on one window — every action except list requires title, a unique case-insensitive match. close sends the platform close shortcut (Alt+F4 / Cmd+W) and can discard unsaved work. Replaces list_windows and manage_window. |
| `app` | core | All | write | v2 consolidated app launcher: open an application, file or http(s):// URL by name or path (e.g. "notepad", "Google Chrome", a full path, a URL); UNC paths and non-web URI schemes are blocked. Replaces open_application. |
| `clipboard` | core | All | read, write | v2 consolidated clipboard access. Actions: read (current clipboard text) or write (text to place on the clipboard — strongly preferred over typing long or special-character text; paste with ctrl+v / cmd+v). Replaces clipboard_read and clipboard_write. |
| `system` | core | All | read | v2 consolidated system probe: OS, screen resolution, active window and policy/environment info. Call once at the start of a session to understand the machine. Replaces system_info. |
| `batch` | core | All | write | v2 consolidated sequence runner: run up to 50 computer actions in ONE call (e.g. click → type → key), stopping at the first error by default. Reduces round-trips; returns a per-step summary and the final screenshot if any action took one. Replaces computer_batch. |
| `workflow_run` | workflow | All | write | Run a workflows-v2 document end to end and report how far it got. Pass name (a saved workflow) or workflow (an inline document), plus values for its declared parameters. Returns {ok, name, trace, errors?, fingerprint?}: the trace lists every completed step occurrence in order; failures are typed errors in the result, never a throw. A workflow that recorded an environment fingerprint fails closed with FINGERPRINT_MISMATCH unless the current environment confirms; pass allow_fingerprint_mismatch:true to skip that guard deliberately. |
| `workflow_list` | workflow | All | read | List saved workflows (.json documents in the workflow store) with name, description, parameters and step count. Never throws: a missing store is an empty answer, unreadable or invalid files are reported in an invalid list, and optional dir scopes the listing to a store subdirectory (paths escaping the store, UNC paths and alternate data streams are rejected as data). |
| `workflow_save` | workflow | All | write | Validate a workflows-v2 document strictly and save it under name (which must equal workflow.name). Writes atomically (temp file + rename); a previous version is ARCHIVED as name.json.<timestamp>.bak, never deleted. Traversal, UNC and alternate-data-stream names are rejected, and validation failures are reported as typed errors without writing anything. |
| `workflow_migrate` | workflow | All | read | Migrate a v1 macro (a saved macro name, or an inline json document) to a workflows-v2 document IN MEMORY. Nothing is written and the v1 file is never modified; pass the returned workflow to workflow_save to persist it. The current environment fingerprint (when the host captured one) is attached to the result. |
| `cdp_snapshot` | browser | Windows | read | Capture a compact, ref-addressable snapshot of the current page through a persistent CDP session: indexed interactive elements, a stable snapshot_id and sanitised untrusted DOM text. Use the refs with cdp_act and cdp_wait. Windows-only; requires a CDP-enabled Chrome/Edge browser. |
| `cdp_act` | browser | Windows | read, gated: browser | Drive one CDP element by its cdp_snapshot ref: click, type, set_value or focus, or wait for a condition. The ref is re-verified against the live page before anything runs — a stale ref returns STALE_REF, so take a fresh cdp_snapshot and re-select. Windows-only; requires a CDP-enabled Chrome/Edge browser. |
| `cdp_wait` | browser | Windows | read | Wait until a CDP page condition holds — cheaper and more reliable than sleeping between cdp_act calls. Returns {found, snapshot_id? when found via a ref, hint? when not found}; a stale or unknown ref is not an error, just found:false — take a fresh cdp_snapshot. Windows-only; requires a CDP-enabled Chrome/Edge browser. |
<!-- END TOOLS -->

## OCR engines

The `ocr` tool uses the fast built-in **Windows** engine by default (no setup). An optional deep **Chrome Screen AI** engine (`engine: "chrome"`) reads small, dense or stylized text better and reports per-line confidence; set `DEFAULT_OCR_ENGINE=chrome` to make it the default. The deep engine needs Python 3.12+ and Chrome's Screen AI component, and falls back to Windows when unavailable unless `allow_fallback: false`. Setup details are in [docs/SECURITY.md](docs/SECURITY.md).

## Safety

This server can control your whole desktop, and **prompt injection is not solved** — untrusted fencing is mitigation, not a guarantee. Prefer a VM or a dedicated desktop/Chrome profile. You can always stop the agent with the default hotkey `ctrl+alt+q`, by creating `~/.computer-use-mcp/STOP`, or with `node dist/main.js estop status|resume` (resume is human-only). For the full threat model, policy profiles, allowlists, audit and OCR setup, see [docs/SECURITY.md](docs/SECURITY.md). If you are migrating from the upstream package, see [MIGRATION.md](MIGRATION.md).

## Security

> [!WARNING]
> This server gives an AI model **full control of your computer** — it can click, type, read the screen, open files, and run applications. Treat it like that hyperactive toddler: supervise closely, and consider running it in a sandboxed user account.

**Threat model:** the main risks are (1) a compromised or misbehaving model taking destructive actions and (2) prompt injection — malicious content on screen instructing the model to act on the attacker's behalf rather than yours.

### Environment variables

You can restrict what the server is allowed to do without changing any code:

| Variable | Effect |
|----------|--------|
| `COMPUTER_USE_READONLY=1` | Only read-only operations are permitted: `computer:get_screenshot`, `computer:zoom`, `computer:wait`, `computer:get_cursor_position`, `list_windows`, `clipboard_read`, `system_info`, `desktop_state`, `wait_for`, `annotated_screenshot`, `manage_process:list`, `registry_read`, `file_system:read/list/search`, `web_scrape`, `browser_tabs:list`, `browser_snapshot`. Everything else is blocked. |
| `COMPUTER_USE_BLOCKED_ACTIONS` | Comma-separated list of `tool` or `tool:action` entries to block entirely. Example: `COMPUTER_USE_BLOCKED_ACTIONS="open_application,computer:key"` |
| `COMPUTER_USE_ALLOWED_APPS` | Comma-separated app-title substrings. When set, input actions (clicks, typing, keys, drags, macro replay) are only allowed while the foreground window title matches one of them — otherwise input is blocked (fail-closed). Example: `COMPUTER_USE_ALLOWED_APPS="notepad,calculator"`. Window focusing and app launching are not gated, so the model can still bring an allowed app to the front. |
| `COMPUTER_USE_AUDIT_LOG` | File path. Every `assertActionAllowed` call appends a JSONL record `{ts, tool, action?, outcome, detail?}` to this file for post-hoc review. |
| `COMPUTER_USE_MACRO_DIR` | Directory where macros are stored (default `~/.computer-use-mcp/macros`). |
| `COMPUTER_USE_DPI_SCALE` | Display scale factor (e.g. `1.5` for 150%) used to make **secondary-monitor** clicks land correctly under fractional Windows display scaling. Defaults to `1` (100%); only needed when using the `display` param for input on a scaled non-primary monitor. |
| `COMPUTER_USE_ENABLE_SHELL=1` | Enables the `run_powershell` tool, which is **off by default** (fail-closed). Blocked attempts are audit-logged. |
| `COMPUTER_USE_ENABLE_FS=1` | Enables the `file_system` tool, which is **off by default** (fail-closed). Most MCP clients already ship their own file tools. Note the blast radius: when enabled without `COMPUTER_USE_FS_ROOT`, the model can read/write anywhere the server's user account can. |
| `COMPUTER_USE_FS_ROOT` | Optional root directory for `file_system`. When set, every read/list/search/write outside this directory is refused (and audit-logged). Example: `COMPUTER_USE_FS_ROOT="D:\\sandbox"` |
| `COMPUTER_USE_ENABLE_BROWSER_EVAL=1` | Enables the `browser_eval` tool (arbitrary JavaScript in the page), which is **off by default** (fail-closed). The other browser tools work without it. |
| `COMPUTER_USE_CDP_PORT` | DevTools Protocol port for the `browser_*` tools (default `9222`). The browser must be started with `--remote-debugging-port=<port>`. |

**HTTP transport only:**

| Variable | Effect |
|----------|--------|
| `HOST` | Interface to bind on. Defaults to `127.0.0.1` (loopback only — not LAN-exposed). Set to `0.0.0.0` only behind a trusted reverse proxy. |
| `MCP_HTTP_TOKEN` | If set, every `/mcp` request must include `Authorization: Bearer <token>`. Uses a timing-safe comparison. If unset, auth is disabled and a warning is printed at startup. |

### Example: passing env vars in mcpServers config

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "npx",
      "args": ["-y", "@melihzafer/computer-use-mcp"],
      "env": {
        "COMPUTER_USE_READONLY": "1",
        "COMPUTER_USE_AUDIT_LOG": "/tmp/computer-use-audit.jsonl"
      }
    }
  }
}
```

## Contributing

Pull requests are welcomed on GitHub! To get started:

1. Install Git and Node.js
2. Clone the repository
3. Install dependencies with `npm install`
4. Run `npm run test` to run tests
5. Build with `npm run build`

## Releases

Versions follow the [semantic versioning spec](https://semver.org/).

To release:

1. Use `npm version <major | minor | patch>` to bump the version
2. Run `git push --follow-tags` to push with tags
3. Wait for GitHub Actions to publish to the NPM registry.
