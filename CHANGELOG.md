# Changelog

Notable changes to this project are documented in this file.

## [Unreleased]

## [2.1.0] - 2026-12-22

First release on npm.

- Window control: minimize and restore, plus an extended native sidecar for UI Automation.
- Errors are typed and say what to do next. Unexpected errors include their message with secrets redacted and the length capped.
- Workflows: `expect` and `if` steps are evaluated against the active window title, the clipboard or on-screen text.
- MCPB settings (profile, toolsets, allowed apps, feature switches) now reach the server, and unresolved placeholders are ignored.
- The stdio server and its sidecar now stop when the client closes. Before, they stayed running in the background.
- Updated dependencies with known vulnerabilities, including the MCP SDK and sharp.
- Fixed virtual desktop shortcuts that reported an error after succeeding.
- CI: Windows path rules are tested on Windows, with matching POSIX tests on Linux.

## [2.0.0] - 2026-11-20

- 34-tool v1 expansion baseline: window/process/registry tools, OCR, annotated screenshots, macros, form-fill and multi-select, browser CDP tools, and a fail-closed env-var security layer (read-only mode, blocked actions, allowed apps, audit log) with an optional HTTP transport.
- Safe PowerShell runner and builder tripwire: hardened PowerShell execution in `src/platform/win/ps.ts` (static script + `CU_ARGS` env channel) with unit tests, plus `npm run check:ps` wired into CI to flag interpolated PowerShell command construction.
- Unit/e2e CI split with a Windows matrix: `npm test` runs the unit suite and `npm run test:e2e` runs e2e separately; CI runs lint, `check:ps`, build, and unit tests on `ubuntu-latest` and `windows-latest` (Node 20, lts/*, current).
- M6 safety layer: destructive-action confirmation via MCP elicitation (fail closed), per-tier rate limits, an operator e-stop (hotkey `ctrl+alt+q`, STOP file, `estop status|resume`), strict READONLY/allowlist parsing, and `best-effort`/`required` audit modes. Added [docs/SECURITY.md](docs/SECURITY.md).
- Deep ScreenAI OCR engine: optional `chrome` engine (`engine`/`allow_fallback`, `DEFAULT_OCR_ENGINE`) backed by Python + clv-locro and Chrome's Screen AI, with automatic fallback to the built-in Windows engine.
- Computer v2 fields: additive `ref`, `frame_id`, `observe`, `scroll_direction`/`scroll_amount`, corner `zoom` and `screenshot` on the `computer` tool; v1 names remain available.
- OCR diagnostics: visible fallback reasons, engine-used reporting and configuration notes (including a warning for invalid `DEFAULT_OCR_ENGINE` values) instead of silent misconfiguration.

## [1.9.0] - 2026-11-20

- Safe PowerShell runner and strict builder tripwire: hardened PowerShell execution via static scripts and a `CU_ARGS` env channel, plus a `check:ps:strict` tripwire that fails on interpolated PowerShell command construction.
- Shared UIA/OCR rewrite: UI Automation and OCR tooling refactored onto shared, tested helper modules for consistent element discovery and text extraction.
- Process-kill and app-launch hardening: safer process termination and application launching with stricter input validation and regression coverage.
- Display/DPI/capture fixes: corrected display enumeration, DPI-aware coordinate handling, and screenshot/annotation capture behavior.
- Browser/web/HTTP hardening: tightened browser CDP, web fetch, and HTTP transport handling with dedicated input validation and security tests.
- Guard/fs/registry hardening: strengthened the action guard plus filesystem and registry tools with fail-closed validation and expanded tests.
- Foreground-exe allowlist: added a foreground executable allowlist utility to constrain automation to approved applications.
