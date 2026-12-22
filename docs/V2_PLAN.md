# computer-use-mcp V2 Plan

> Status: **historical design document**, written before the 2.0.0 work. The problems listed below describe the earlier v1 code; see the [changelog](../CHANGELOG.md) for what was released. Produced by a multi-agent review: 5 code audits + external landscape research + 3 independent V2 designs + a judge + a completeness critic that spot-checked 19 file:line claims.
> Decisions locked with the user: all four focus areas · Windows-first (mac/Linux keep basic mouse/keyboard/screenshot) · breaking changes allowed with v1 alias shims · published as its own package (fork, not upstream-mergeable).

## Context

The working tree holds an **uncommitted** 34-tool expansion on top of upstream v1.8.0. Baseline today: `tsc` ✅, `vitest` ✅ 525 pass / 1 skip, `eslint` ❌ (1 error: `computer.execute.ts:116` unused `err`), so CI would be red.

The audits found the expansion works on the happy path (primary monitor, 100% scaling) but has structural problems:

| # | Problem | Evidence |
|---|---|---|
| 1 | PowerShell built by string interpolation; only ASCII `'` escaped → Unicode-quote injection (also reachable in READONLY) | registry.ts:15,18,51 · notify.ts:13-14 · process.ts:59 · uia.ts:19 · waitfor.ts:17 · ocr.helpers.ts:153 · apps.ts:41 |
| 2 | Multi-monitor PS one-liners broken (`/\\n/` matches literal `\n`; lines joined with spaces) | computer.execute.ts:124,166,224 · displays.ts:42 |
| 3 | Wildcard / PID kill bypasses protected-process list | process.ts:63,168,210,248 |
| 4 | OCR never works (WinRT Add-Type fails, error swallowed) | ocr.helpers.ts:162-180 |
| 5 | HiDPI click drift: mapping uses logical size, image uses capture size | computer.execute.ts:180-185 vs 586-591 |
| 6 | Slow/lossy screenshots: 1 s default sleep, `png({quality})` → 256-colour palette, 100 ms mouse autoDelay | computer.execute.ts:572-573, 637, 705, 35 |
| 7 | Browser: password values leak into snapshots, textarea setter throws, `navigate` accepts `file://`/private hosts, no app-allowlist check | browser.helpers.ts:69-70,114-115,172-173 · browser.ts:318-325 |
| 8 | HTTP transport: no Host/Origin validation (DNS rebinding), `express.json()` before auth | main.ts:59-60 |
| 9 | Fail-open policy: READONLY only matches `'1'` (and a 2nd copy in system.ts:63), allowlist = title substring, all 34 tools always registered (~8-10k tokens) | guard.ts:85,129 · tools/index.ts:25-48 |
| 10 | UIA cap applied before type filter drops most interactive elements; 4 copy-pasted UIA scripts | uia.ts:92 · state.ts:12-89 · waitfor.ts:16-69 · annotate.ts:38-111 |
| + | `record_start` is an un-gated keystroke logger · `jimp` imported but undeclared · `test:e2e` config missing · ubuntu-only CI · package identity still upstream's · no outputSchema/annotations/elicitation | macros.ts:449 · computer.execute.ts:20 · package.json:23 · ci.yaml:12 |

Per-call cost: 15 PowerShell spawn sites in 12 files (plus `run_powershell`, which is exempt by design). Each one is a cold start that blocks the event loop.

## V2 vision

A fast, accurate, Windows-first desktop-agent server:
- **One coordinate model:** every pixel is tied to a server-minted `frame_id` (display, origin, scale, DPI).
- **A persistent native sidecar** (C#, PerMonitorV2) replaces the PowerShell spawns. If it fails, the server falls back to the fixed PS/nut-js path.
- **Refs-first agent loop:** `snapshot` (compact accessibility tree with Set-of-Mark marks that use the same ids) → `act` by ref (UIA patterns first, coordinates as fallback) → a cheap observation.
- **One catalog + one interceptor** register every tool. The interceptor applies policy, platform filtering, MCP annotations, the input lock, an emergency stop, confirmation (elicitation), untrusted-text fencing and audit.
- **Default surface is a 9-tool core.** The 34 v1 names stay as aliases.

## Guiding principles

1. Fix the critical bugs on the v1 surface first, and ship that as a stable release before the redesign.
2. No untrusted string is ever interpolated into script text. One PS runner: static script, base64 JSON args, `-EncodedCommand`, enforced by lint. `run_powershell` is a declared exemption.
3. One source of truth each: the catalog (tools/hints/manifest/README), the policy (permissions), the Frame (coordinates), the stepRunner (batch/macro/workflow).
4. Fail closed but friendly. A denial says what was blocked, why, and "ask the user to enable X (README §…)". Policy and config errors appear in `system_info` and in denial text.
5. **Nothing is deleted.** Deprecate or alias instead. Any removal is a separate, explicitly approved step (≥3.0).
6. Every workstream ends with `npm run lint && npm run build && npm test` green. A Windows-gated integration suite covers PS and the sidecar.
7. Stateless handles (`frame_id`, `snapshot_id`, `confirm_token`), so upcoming MCP spec changes are a mechanical port.
8. Native code runs out of process only and never crashes the server.
9. Commits, branches, tags, name reservations and publishes each need the user's explicit go-ahead.

## Target architecture

```
src/
  index.ts / main.ts        createServer({policy}); CLI: serve | policy print | policy check
  instructions.ts           ~300-token routing guide (from tools/computer.ts:24-49)
  core/   types.ts (frozen first) catalog.ts register.ts errors.ts screenspace.ts session.ts
          inputLock.ts settle.ts imagePipeline.ts stepRunner.ts observe.ts
  policy/ schema.ts profiles.ts (observe|standard|power|unrestricted) legacyEnv.ts engine.ts target.ts
  safety/ confirm.ts estop.ts rateLimit.ts untrusted.ts redact.ts
  audit/  writer.ts (append-only, rotate-by-rename, never prune)
  transport/http.ts         (extracted from main.ts:58-102)
  platform/ backend.ts select.ts nut/ fake/ win/{ps.ts, scripts/*.ps1, sidecarClient.ts, winBackend.ts}
  perception/ snapshot.ts refs.ts som.ts
  browser/  cdpSession.ts cdpRefs.ts            (M8)
  workflows/ format.ts migrate.ts runner.ts     (M8)
  tools/    existing 34 modules KEPT as thin handlers + v2/*.ts
  compat/v1/aliases.ts
  test/harness.ts           (extracted from e2e.test.ts:102-134)
native/win-sidecar/         Program Rpc Dpi Displays Capture Input Windows Hotkey Uia UiaEvents Ocr .cs
scripts/                    gen-catalog.mjs check-ps-builders.mjs build-mcpb.mjs build-sidecar.mjs bench/ probes/
```

**Core toolset (9):** `computer`, `snapshot`, `act`, `wait`, `batch`, `window`, `app`, `clipboard`, `system`.
**Opt-in toolsets** (`COMPUTER_USE_TOOLSETS`): `perception` (ocr, annotated_screenshot), `browser`, `workflow`, `process`, `shell`, `fs`, `web`, `registry`, `notify`, `vdesktop`, `all`.

**Test-enforced invariants:**
- image→desktop→image round trip is within 1 px on every fake topology;
- all input runs under `inputLock`;
- no interpolation in PS literals;
- every tool declares 4 annotation hints and has a catalog entry;
- one audit record per call.

## Breaking changes & migration

| Change | Compatibility |
|---|---|
| New npm name / `mcpName` / repo; Node ≥20 (CI adds Node 20) | MIGRATION.md with before/after client config; note that "always allow" approvals and MCPB `user_config` reset |
| Default = core toolset | `COMPUTER_USE_TOOLSETS=all`; v1 aliases **on** in 2.0.x (token budget measured *with* aliases), off by default in 2.1, removal only in 3.0 with approval |
| `computer` vocabulary aligned with Anthropic's computer-use (`screenshot`, `scroll_direction`+`scroll_amount`, zoom `[x1,y1,x2,y2]`, no 1 s pre-delay) | v1 alias keeps the old forms and the 1 s delay, with a deprecation note in results |
| Input with no `display` targets the last-screenshot display | v1 aliases keep primary-display targeting |
| Strict policy parsing | READONLY accepts `1/0/true/false/yes/no/on/off/''`; unknown BLOCKED_ACTIONS = **warning** (shown in system_info), never a crash |
| READONLY = `observe` profile; adds ocr, list_ui_elements, list_displays, macro_list | `power` profile restores network egress |
| Destructive actions (kill, fs overwrite, shell, eval, new-origin navigate) confirm via elicitation | `confirm.mode` picked from the M0 client probe; `unrestricted` = v1 behaviour. Window close is not in the confirm set |
| Allowlist matches the process exe (foreground + under the point) | `title:` prefix keeps title matching |
| Macro `schema_version:2` | Migrated **in memory on read**; files are written only by an explicit `workflow migrate` |
| HTTP: non-loopback HOST requires a ≥32-byte token; Host/Origin validated | Loopback without a token still works, with a warning |

## Milestones

Effort: S ≤2 d · M 3-5 d · L 1-2 wk. Each milestone ships on its own and ends green.

### M0: Baseline, identity, CI, probes (internal)
- **WS0.1 (S): lock in today's work.** With the user's yes: run lint/build/test, fix lint (`computer.execute.ts:116` `catch {`), commit the 34-tool expansion to branch `v2/base`. Add `.serena/`, `*.mcpb`, `test-mcpb-client/` and `.github/tmp/` to `.gitignore` (add lines only).
- **WS0.2 (S): identity.** package.json / package-lock / manifest.json / server.json get the new name, author, repo, mcpName, `engines>=20` and SDK `^1.29.0`. Declare `jimp` pinned at exactly `0.22.10`. Add `CHANGELOG.md` and a `MIGRATION.md` skeleton. Name reservation happens later, on the user's yes.
- **WS0.3 (M): CI & scripts.**
  - OS matrix ubuntu + windows × Node 20/lts/current.
  - Create `vitest.e2e.config.ts` and exclude e2e from the unit run.
  - Portable scripts: `clean` via `fs.rmSync`, `start:http` via cross-env-style, `build-mcpb.mjs` (keep `.sh` as a wrapper), and replace `rm -rf` in e2e.test.ts:147,163.
  - Guard the upstream GCP deploy steps with `if: github.repository == 'domdomegg/computer-use-mcp'` instead of removing them.
- **WS0.4 (S): probes & bench.**
  - Check that every PS script parses.
  - Measure the scroll delta and whether clients support elicitation (Claude Desktop, Claude Code).
  - Measure `tools/list` tokens and p50/p95 for 8 scenarios → `docs/perf/baseline.json`.
  - Decide the sidecar toolchain: C# 5 with the inbox csc vs a pinned .NET SDK.
- **Exit:** branch exists, nothing deleted; green on both OSes; baseline recorded; `npm pack` and `mcp-publisher validate` dry runs pass.

### M1: Security & correctness hotfix → **stable 1.9.0** (new name)
- **WS1.1 (M, first): safe PS runner.** Add `platform/win/ps.ts`: async `execFile`, `-NoProfile -NonInteractive -EncodedCommand`, `$env:CU_ARGS` base64 JSON, UTF-8, sentinel-framed output, strict JSON parse (fixes uia.helpers.ts:104-108). `scripts/check-ps-builders.mjs` starts in warn mode and becomes an error at the end of M1.
- **WS1.2 (L): perception.**
  - One static UIA script replaces the 4 copies. Use a CacheRequest, apply the cap after the filter, include the foreground hwnd.
  - Fix OCR (AsTask via reflection, BCP-47 validation).
  - wait_for checks the deadline before each poll.
  - Files: uia, state, waitfor, annotate, ocr (+helpers/tests).
- **WS1.3 (M): system.**
  - Kill hardening: reject wildcards, check the real process name and PIDs, protect ancestors/explorer, cap 10 per call.
  - apps: deny UNC paths and dangerous URIs; add a Linux spawn `error` handler (apps.ts:59).
  - notify: add an attribution prefix.
  - Recording behind `COMPUTER_USE_ENABLE_RECORDING=1` with a visible toast and a max duration. `record_stop` auto-suffixes the name instead of overwriting.
- **WS1.4 (M): displays/capture/input.**
  - Per-monitor-v2 display and capture scripts.
  - Encode PNG without `quality`.
  - Cap zoom output; mouse autoDelay 20 ms; add the bounds check on the display branch (computer.execute.ts:267-283).
  - Fix Linux capture falling through to macOS (116-139) and the Linux `DISPLAY ':1'` default (104).
  - manage_window: verify focus, check the allowlist, require a unique match.
  - Gate clipboard_write on the allowlist; extend the key grammar.
- **WS1.5 (M): browser/web/HTTP.**
  - Browser: mask password/cc/OTP values; fix the textarea setter; check isConnected/visible; URL scheme allowlist plus a public-host check; apply the app allowlist to `browser_*` writes.
  - web: pin the DNS-validated IP (rebinding fix), stream a byte cap, decode the charset.
  - HTTP: Host/Origin validation and auth before the body parser (extract `transport/http.ts`).
- **WS1.6 (M): guard/fs.**
  - Read-only additions; shared strict READONLY parser, also used by system.ts:63.
  - fs: realpath confinement; reject UNC, `\\?\` and ADS paths; write via `wx` or temp-file-and-rename; write denylist (audit log, macro dir, client configs, Startup folder).
  - `security.regression.test.ts` table.
- **Parallel:** WS1.1 first, then WS1.2 ∥ 1.3 ∥ 1.4 ∥ 1.5 ∥ 1.6, each owning disjoint files.
- **Exit:**
  - A U+2019 payload yields only data on windows-latest.
  - OCR works on an en-US fixture in CI and in Turkish on the dev host.
  - 2 displays are listed and a `display=1` screenshot works on the dev host.
  - A 1238-node UIA fixture returns all interactive elements.
  - Green; **ready to publish 1.9.0** (publish on the user's yes).

### M2: Catalog + interceptor + policy, behaviour-preserving → 2.0.0-alpha.1
- **WS2.0 (S):** freeze `core/types.ts`.
- **WS2.1 (M):** `core/catalog.ts`. Holds the 34 entries in today's order, per-action tiers, all 4 MCP annotation hints, platforms, toolset and `untrustedOutput`.
- **WS2.2 (M):** `core/register.ts` + `errors.ts`.
  - A proxy `registerTool` skips denied and wrong-platform tools, merges hints, and maps `ToolError{code,hint,suggested_next}` to isError + structuredContent.
  - The confirm verdict stub returns **allow** (v1 parity) until M6.
  - Compact JSON responses.
- **WS2.3 (L):** `policy/*`.
  - Strict zod schema, the 4 profiles, and load precedence: file → `%APPDATA%` → legacy env → `standard`. An invalid config falls back to `observe`, and the error is surfaced in `system_info` and in denials.
  - `legacyEnv` maps every v1 var, each with a parity test: `ENABLE_SHELL`, `ENABLE_FS`, `ENABLE_BROWSER_EVAL`, `ENABLE_RECORDING`, `FS_ROOT`, `MACRO_DIR`, `CDP_PORT`, `DPI_SCALE`, `AUDIT_LOG`, `ALLOWED_APPS`, `READONLY`, `BLOCKED_ACTIONS`, plus `MCP_TRANSPORT/HOST/PORT/MCP_HTTP_TOKEN`.
- **WS2.4 (S):** `guard.ts` becomes a shim with the same signatures, memoized on an env hash. Existing guard tests pass **unmodified**.
- **WS2.5 (M):** assembly. `index.ts`, `tools/index.ts`, `instructions.ts`, `main.ts` CLI, plus `policy://effective` and `status` resources.
- **WS2.6 (S):** `scripts/gen-catalog.mjs` generates the manifest tools + `user_config` (profile, toolsets, allowed apps, flags) and the README tables; lint runs `--check`. e2e keeps a **committed snapshot** list (`computer` first) rather than importing from the catalog. Add a `tokens.test.ts` budget test.
- **Parallel:** WS2.0 first, then 2.1 ∥ 2.3 ∥ 2.6. 2.2 follows 2.1; 2.4 and 2.5 follow 2.2 and 2.3.
- **Exit:** every tool has 4 hints and a stable order. Under `standard`, the disabled shell/fs/eval tools are absent, and Windows-only tools are absent on Linux. An invalid policy shows its error in `system_info`. Green.

### M3: One coordinate model, fast images, input lock, step runner → alpha.2
- **WS3.1 (M):** `screenspace.ts` + `session.ts`. Scale comes from the captured size; `frame_id` is invalidated by a layout hash; property-based round-trip tests.
- **WS3.2 (M):** `imagePipeline.ts`.
  - sharp only: raw BGRA, lanczos3 resize, SVG overlay, encode once; xga/wxga/max presets.
  - dHash "unchanged" detection.
  - jimp kept behind `COMPUTER_USE_LEGACY_CAPTURE=1` (not removed).
- **WS3.3 (S):** `inputLock`, `settle`, `observe`.
  - inputLock: FIFO with AbortSignal, reentrant.
  - settle: none/fixed/frame.
  - observe: none/summary/screenshot.
- **WS3.4 (M):** `platform/backend` abstraction: nut backend + fake backend with topologies; scroll in notches from the M0 probe.
- **WS3.5 (L, owns computer.execute.ts):** executor and runner.
  - Data flow: guard → lock → backend → frame → pipeline. Results add `{frame_id, display_id, scale, origin, dpi}`.
  - Batch returns per-step text and only the final image, with deadline/abort and progress notifications.
  - Adds the e-stop checkpoint hook used later by M6.
- **WS3.6 (M):** other coordinate consumers: window.ts:22-24, uia.ts:212-216, annotate.ts:221,224, system.ts:26-27, forms.ts, and **macros.ts:535-545** (its own DPI parse).
- **Exit:** within 1 px at 100/125/150/200% DPI, on a negative-origin secondary and on Retina. Screenshot p50 ≤300 ms with no palette loss. Concurrent input never interleaves. A deadline abort releases held keys. Bench regression ≤10%.

### M4: Windows native sidecar → beta.1
- **WS4.1 (L):** C# core: Dpi, Displays, Capture, Input, Windows, Hotkey (configurable, `RegisterHotKey`). Transport: NDJSON control messages + binary frames; UIPI failures reported explicitly. *Cut from 2.0: Indicator, VDesktop.*
- **WS4.2 (M):** `sidecarClient.ts`. Lazy spawn, per-method timeouts, watchdog respawn (≤3/min, then fall back), SHA-256 check; tested against a fake child process.
- **WS4.3 (M):** `winBackend.ts`, `COMPUTER_USE_BACKEND=auto|sidecar|nut`, hwnd-based window ids, WM_CLOSE by hwnd, focus verification.
- **WS4.4 (S):** identity allowlist: both the foreground exe and the exe under the point must be allowed.
- **WS4.5 (M):** a Windows build job hands the sidecar to the publish job as an artifact; a prepublish check confirms it is present. Optional Authenticode signing. **x64 only** (no arm64 claim).
- **Exit:** screenshot ≤200 ms, click ≤50 ms. 20 Turkish characters type correctly. Mixed DPI clicks correctly with no `DPI_SCALE`. Killing the sidecar → respawn or `BACKEND_UNAVAILABLE`, never a hang. The M3 suite passes with `BACKEND=nut`.

### M5a: UIA/OCR in the sidecar (parity) → beta.2
- `Uia.cs` (CacheRequest on an MTA thread, owned popups, RuntimeId cache, exclusion list + per-request timeouts), `UiaEvents.cs`, resident `Ocr.cs` with word boxes.
- v1 perception tools call the sidecar and fall back to the M1 scripts; nothing is deleted.
- **Exit:** a 1200-node Chromium snapshot in ≤350 ms warm; wait_for reacts in ≤150 ms; OCR ≤300 ms warm; fallback verified.

### M5b: Refs-first perception → beta.3
- `perception/snapshot.ts`:
  - one line per element (`- button "Save" [e12] disabled`);
  - passwords redacted;
  - untrusted text fenced, with bidi and zero-width characters stripped;
  - `since` diff output;
  - truncation footer.
- `refs.ts` re-match ladder: RuntimeId → AutomationId → role, name and path. `som.ts` Set-of-Mark marks that share the ref ids.
- Tools `snapshot`, `act`, `wait`. `act` tries the pattern first, then focus + keys, then a click. `set_value` reads the value back. `STALE_REF` errors carry `suggested_next`.
- **Exit:** snapshot text ≤25% of v1 bytes. Refs work on display 1. A stale ref returns `STALE_REF`.

### M6: Consent, e-stop, audit, untrusted fencing → rc.1
- **WS6.3/6.4:** can start right after M2.
  - Audit: append-only, async, rotation by **rename** (never prune), `required` fail-closed mode, log on the fs write denylist. Hash chaining is deferred.
  - `untrusted.ts`/`redact.ts`, wired for tools with `untrustedOutput` (web_scrape, browser_snapshot, ocr, list_ui_elements).
- **WS6.1 (after WS3.3):** confirm broker. Uses `elicitInput` when the client supports it; otherwise follows the policy decided by the M0 probe. Holds the input lock while pending; remembers grants scoped to `tool:action` + target.
- **WS6.2 (after WS4.1):** e-stop.
  - Triggers: configurable hotkey, stop file `~/.computer-use-mcp/STOP`, SIGBREAK; plugs into the WS3.5 hook.
  - Resume is human-only: a CLI that **renames** the STOP file. The hotkey is shown in `system_info`.
  - Token-bucket rate limits per tier.
- **Exit:** the hotkey or stop file halts a 50-step batch within 200 ms with no stuck modifiers. A kill prompts on an elicitation client. `required` audit refuses input when the log is unwritable. Regression suite extended.

### M7: Surface flip → **2.0.0 GA**
- **WS7.1 (L):** `computer` v2 schema. The listed schema stays flat; runtime validation uses a discriminated union. Accepts `ref` or `frame_id`; `observe` defaults to `summary`.
- **WS7.2 (L):** consolidated `window`/`app`/`clipboard`/`system`/`batch`. Ambiguous matches return `AMBIGUOUS` with candidates.
- **WS7.3 (M, last, owns catalog):** `compat/v1/aliases.ts` registers all 34 v1 names as one-line `[deprecated → x]` aliases, listed after the v2 tools, with a startup alias count.
- **WS7.4 (M):** outputSchemas, prompts, macro resources.
- **WS7.5 (S):** MIGRATION.md (generated), docs/SECURITY.md (prompt injection is unsolved; use a VM or a dedicated CDP profile; how to stop the agent), README, CHANGELOG.
- **Exit:**
  - Default tools/list budget published with aliases on and off.
  - Every v1 e2e call works via aliases.
  - "Notepad: type → Save As → confirm" takes ≤4 calls and no screenshot.
  - A 10-step batch returns ≤1 image.
  - **Ready to publish** to npm, GitHub Release (.mcpb) and the MCP Registry (on the user's yes).

### M8: New capabilities → 2.1.0
- **WS8.1 (L):** Workflows v2.
  - Parameters; environment fingerprint; target ladder uia → cdp → ocr → coord; `expect`/`retry`/`if`/`call` steps; `save_from_trace`.
  - Archiving moves a workflow, never deletes it. Workflows exposed as resources and prompts.
- **WS8.3 (L):** persistent CDP session.
  - Navigation waits on loaderId; dialog handling.
  - `backendNodeId` refs; `Input.dispatch*` events.
  - `COMPUTER_USE_ALLOWED_ORIGINS`; `snapshot{source:'cdp'}`.
- **WS8.4 (M):** honest mac/Linux support: a macOS permission probe; Wayland detected and reported as unsupported; capabilities/limitations in system_info.
- **WS8.5 (S):** v1 aliases off by default (opt-in `COMPUTER_USE_COMPAT=v1`).
- *Separate proposal needing approval:* a low-level hook recorder and Credential Manager secrets (keylogger/AV risk).

## Parallelization map

| Milestone | Serial first | Then concurrent (disjoint files) |
|---|---|---|
| M0 | WS0.1 | 0.2 (owns package.json) ∥ 0.3 ∥ 0.4 |
| M1 | WS1.1 | 1.2 ∥ 1.3 ∥ 1.4 (owns computer.execute.ts) ∥ 1.5 (owns main.ts) ∥ 1.6 (owns guard.ts) |
| M2 | WS2.0 | 2.1 ∥ 2.3 ∥ 2.6 → 2.2 → 2.4 ∥ 2.5 |
| M3 | — | 3.1 ∥ 3.2 ∥ 3.3 ∥ 3.4 → 3.5 ∥ 3.6 |
| M4 + M6 | 4.1 | 4.2 ∥ 4.5 → 4.3 → 4.4 · 6.3 ∥ 6.4 from M2 · 6.1 after 3.3 · 6.2 after 4.1 |
| M5a → M5b | — | C# ∥ TS within each |
| M7 | — | 7.1 ∥ 7.2 ∥ 7.4 ∥ 7.5 → 7.3 |
| M8 | — | 8.1 ∥ 8.3 ∥ 8.4 |

Execution model (per the saved preference): the main agent plans and integrates, parallel Sonnet subagents take the disjoint workstreams, and an Opus subagent reviews each milestone diff. The main agent then runs the full lint + build + test.

## Verification

- **Unit (every change, both OSes):**
  - the existing 525 tests;
  - Frame round-trip property tests;
  - PS runner encoding and sentinels;
  - catalog hint assertion;
  - token budgets per profile;
  - legacy-env parity table;
  - guard tests unmodified;
  - security regression table;
  - lock, settle and stepRunner abort;
  - sidecar client against a fake child;
  - DOM tests for injected browser scripts (happy-dom).
- **Integration:**
  - the InMemory harness (extracted from e2e.test.ts) calling every handler with mocked backends;
  - windows-latest with `CU_INTEGRATION=1`: every .ps1 parses, U+2019 payloads, en-US OCR fixture, sidecar smoke (displays, capture size, Notepad typing, close by hwnd);
  - MCPB build e2e;
  - catalog drift check;
  - bench vs `baseline.json` (fail on a regression above 10%).
- **Manual smoke per milestone** on the dev host (Win11, 2 monitors, Turkish locale; a 125% secondary from M4):
  - click a known button on each monitor;
  - snapshot and act by ref in Chromium and Explorer;
  - fill_form with Turkish text, verified by readback;
  - wait_for on a dialog;
  - close by hwnd;
  - e-stop during a 50-step batch;
  - elicitation prompt in Claude Desktop;
  - READONLY blocks web.
  - Record the results under "verified on" in CHANGELOG.

## Risks

| Risk | Mitigation |
|---|---|
| Unsigned sidecar flagged by SmartScreen/AV | Optional signing, SHA-256 check, RegisterHotKey (no LL hook), automatic fallback shown in system_info |
| C# 5 / WinRT OCR build pain under inbox csc | M0 toolchain decision; PS OCR from M1 stays as the fallback |
| Hanging UIA providers | Exclusion list, per-request timeouts, watchdog respawn → `STALE_REF` |
| Main client lacks elicitation → confirmations become denials | M0 probe sets the default `confirm.mode`; narrow confirm set; remembered grants |
| Alias period inflates tokens | One-line alias descriptions, registered only for enabled toolsets, flipped off in 2.1 |
| Parallel implementers collide | Frozen types.ts, one owner per hot file, hook points land first |
| Rename breaks existing installs | MIGRATION.md with config before/after; 1.9.0 hotfix published under the new name first |

## Out of scope for V2

- Deleting any v1 tool, module, script, env var or macro (separate approval, ≥3.0).
- A Node N-API addon; DXGI desktop duplication (unless BitBlt misses 200 ms).
- macOS AX and Linux AT-SPI perception; Wayland.
- Re-implementing Playwright MCP.
- External grounding models; code-mode sandboxes.
- OAuth resource-server mode; stateful HTTP sessions.
- Hash-chained audit.
- Model-callable policy change or e-stop resume.

## First step

M0 / WS0.1 needs your yes. It runs lint/build/test, applies the one-line lint fix, and commits the current 34-tool tree to `v2/base`. Nothing is pushed or deleted.
