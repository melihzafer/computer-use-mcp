# Security

This server gives an AI model direct control of a Windows desktop: it can move
and click the mouse, type, read the screen, run applications, and (when enabled)
read/write files or run shell commands. Treat it like a hyperactive toddler with
the keys to your machine — supervise it, and prefer an isolated environment.

## Prompt injection is not solved

**There is no reliable defence against prompt injection here.** If the model
reads text that an attacker controls — a web page, a document, a chat message,
an image with writing in it, or anything else rendered on screen — that text can
try to instruct the model to act against your interests. The fencing described
below (sanitising untrusted text, allowlists, confirmations, the e-stop) is
**mitigation, not a guarantee**. A sufficiently clever injection can still talk
the model into doing something you did not intend.

Run this server somewhere you can afford to lose. Strongly recommended:

- a dedicated **virtual machine**, or
- a **dedicated desktop / Windows user account**, plus a **dedicated Chrome
  profile** for the browser tools (no logged-in email, banking, or password
  manager).

Do not point it at your primary, day-to-day desktop while you are signed in to
sensitive accounts.

## The trust boundary

Anything the agent can **see** is untrusted input, even though it arrives
through tool results rather than as a direct message:

- **Screenshots and the screen itself** — text drawn by any window is
  attacker-controlled.
- **Browser page content** — titles, DOM text, `browser_snapshot` output and
  anything read via `browser_eval` or `web_scrape`.
- **OCR output** — recognized lines are text written by whatever is on screen;
  they are sanitised into single-line fields so control characters and fake
  line breaks cannot be injected, but the *words themselves* are still
  attacker-authored and must not be treated as instructions.
- **UI Automation names/values** — element names and values come from the
  target process and can be hostile.

Coordinates, bounding boxes and confidence scores are produced by the server
and are not attacker-controlled; the text in those regions is. Keep this
boundary in mind: read results are *data to reason about*, never commands to
obey.

## How to stop the agent

The **e-stop** is the operator's off switch for the whole server. It is armed by
default on every platform and latches: once engaged, all further tool steps are
refused until a human resumes it. Three triggers engage it:

| Trigger | How |
| ------- | --- |
| **Hotkey** | `ctrl+alt+q` by default (override with `COMPUTER_USE_ESTOP_HOTKEY`; set it to `off`, `none`, `disabled` or empty to turn the hotkey off). On Windows this is registered through the native sidecar. |
| **STOP file** | Create `~/.computer-use-mcp/STOP` (override the path with `COMPUTER_USE_ESTOP_STOP_FILE`). The running server picks it up at its next step boundary; engaging also (re)writes the file so the stop stays resumable. |
| **Ctrl+Break** | `SIGBREAK` on Windows. |

Inspect or resume from a terminal (the npm bin is `dist/main.js`):

```bash
node dist/main.js estop status   # print latch, hotkey, stop file and resume path
node dist/main.js estop resume   # human-only resume (see below)
```

`system_info` also reports the resolved e-stop hotkey and stop file.

**Resume is human-only.** `estop resume` renames the STOP file to
`STOP.resumed` (the resume marker); it never deletes it. Simply deleting the
STOP file does **not** resume the server — the latch stays engaged. The running
server consumes the marker at its next checkpoint, and a stopped server picks
it up on its next start. Only a person with terminal/filesystem access should
run resume; the model cannot do it.

## Policy and permissions

The effective policy is resolved from a policy file (`COMPUTER_USE_POLICY_FILE`),
the legacy `COMPUTER_USE_*` environment variables, and built-in defaults. To
see what is actually in force before you start:

```bash
node dist/main.js policy print   # print the effective policy JSON + fatal loader errors
node dist/main.js policy check   # report warnings and fatal errors; exit 1 on fatal errors
```

**Profiles** (`COMPUTER_USE_PROFILE`, or the `profile` field in the policy file):

- `observe` — read-only surface; every non-read action tier is denied. The
  legacy `COMPUTER_USE_READONLY=1` maps here.
- `standard` — the safe default: core tools only, hard-gated tools off, no
  network egress, destructive actions confirmed where the client supports it.
- `power` — standard plus network egress (web scraping and browser reads).
- `unrestricted` — v1 behaviour: every toolset, subject to the explicit enable
  flags, no confirmations.

Shell (`run_powershell`), filesystem (`file_system`), `browser_eval` and the
recorder are **off by default** and fail closed; they need their explicit enable
flags (`COMPUTER_USE_ENABLE_SHELL`, `COMPUTER_USE_ENABLE_FS`,
`COMPUTER_USE_ENABLE_BROWSER_EVAL`, `COMPUTER_USE_ENABLE_RECORDING`). With no
explicit policy the server keeps the v1-compatible surface.

- **Allowlist** — `COMPUTER_USE_ALLOWED_APPS` (or `allowedApps` in the policy
  file) restricts input actions to approved apps. A bare entry or an `exe:`
  entry matches the foreground process executable; a `title:` entry matches the
  window title. When set, input outside the list is blocked (fail closed).
- **Audit** — set `COMPUTER_USE_AUDIT_LOG` to append one JSONL record per action
  decision. `COMPUTER_USE_AUDIT_MODE` selects `best-effort` (default; a failed
  write is dropped) or `required` (fail closed — refuse actions that cannot be
  logged). An unrecognised value fails closed to `required`.
- **Confirmations** — destructive calls (process kill, file writes,
  `run_powershell`, `browser_eval`, new-origin browser navigation) can require
  user consent through MCP elicitation; every failure to obtain consent is
  treated as a denial. With no explicit policy this stays at the v1
  confirm-free posture.
- **Rate limits** — per-tier token buckets cap how fast the model can drive the
  server (read/write/destructive/network/shell/filesystem), so a runaway loop
  degrades into `POLICY_DENIED` results rather than a burst of synthetic input.
  This is a safety net, not a security boundary. They are opt-in via policy.

## OCR engines

The `ocr` tool has two engines:

- **`windows` (default)** — the fast, built-in Windows OCR engine. Works out of
  the box, no extra setup.
- **`chrome` (deep, optional)** — Chrome's **Screen AI** library via a Python
  helper. Better for small, dense or stylized text the Windows engine misses,
  and reports per-line confidence.

Set the default for the whole server with `DEFAULT_OCR_ENGINE=chrome` (values:
`windows` | `chrome`; invalid values fall back to `windows` with a visible
note), or pass `engine` / `allow_fallback` per call. The deep engine falls back
to Windows automatically when it is unavailable, unless you pass
`allow_fallback: false`.

The deep stack is optional and only needed if you want the `chrome` engine:

1. **Python 3.12+** (`clv-locro` requires it). On Windows the client uses the
   `py` launcher by default (e.g. `py` resolves to 3.14 here — a bare `python`
   is often an old 3.10 Store shim). Install the requirements with
   `npm run ocr:deep:install`, and set `COMPUTER_USE_PYTHON` to the interpreter
   to use (e.g. a `.venv-ocr` `python.exe`) when they live in a venv.
2. **Chrome's Screen AI component** — either open `chrome://components`, find
   **Screen AI** and click *Check for update*, or run `locro download` from the
   venv to copy the library and models out of Chrome.
3. Verify with `npm run ocr:deep:selftest`.

If any of this is missing, the deep engine simply never becomes available and
`ocr` uses the Windows engine instead. See `scripts/ocr-deep/README.md` for the
full setup.

## Native sidecar caveat

On Windows, the server spawns a small native helper, `sidecar.exe`, for UI
Automation, capture, input, OCR and the e-stop hotkey. It is built locally with
the in-box .NET Framework compiler, is **x64 only**, and is **not code-signed** —
Windows SmartScreen or your antivirus may warn on first run. Only run the
binary built from this repository (via `npm run build:sidecar`), and verify any
warning before allowing it.
