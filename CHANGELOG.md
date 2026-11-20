# Changelog

Notable changes to this project are documented in this file.

## [1.9.0] - 2026-11-20

- Safe PowerShell runner and strict builder tripwire: hardened PowerShell execution via static scripts and a `CU_ARGS` env channel, plus a `check:ps:strict` tripwire that fails on interpolated PowerShell command construction.
- Shared UIA/OCR rewrite: UI Automation and OCR tooling refactored onto shared, tested helper modules for consistent element discovery and text extraction.
- Process-kill and app-launch hardening: safer process termination and application launching with stricter input validation and regression coverage.
- Display/DPI/capture fixes: corrected display enumeration, DPI-aware coordinate handling, and screenshot/annotation capture behavior.
- Browser/web/HTTP hardening: tightened browser CDP, web fetch, and HTTP transport handling with dedicated input validation and security tests.
- Guard/fs/registry hardening: strengthened the action guard plus filesystem and registry tools with fail-closed validation and expanded tests.
- Foreground-exe allowlist: added a foreground executable allowlist utility to constrain automation to approved applications.

## [Unreleased]

- 34-tool v1 expansion baseline: window/process/registry tools, OCR, annotated screenshots, macros, form-fill and multi-select, browser CDP tools, and a fail-closed env-var security layer (read-only mode, blocked actions, allowed apps, audit log) with an optional HTTP transport.
- Safe PowerShell runner and builder tripwire: hardened PowerShell execution in `src/platform/win/ps.ts` (static script + `CU_ARGS` env channel) with unit tests, plus `npm run check:ps` wired into CI to flag interpolated PowerShell command construction.
- Unit/e2e CI split with a Windows matrix: `npm test` runs the unit suite and `npm run test:e2e` runs e2e separately; CI runs lint, `check:ps`, build, and unit tests on `ubuntu-latest` and `windows-latest` (Node 20, lts/*, current).
