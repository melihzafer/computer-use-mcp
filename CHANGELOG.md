# Changelog

Notable changes to this project are documented in this file.

## [Unreleased]

- 34-tool v1 expansion baseline: window/process/registry tools, OCR, annotated screenshots, macros, form-fill and multi-select, browser CDP tools, and a fail-closed env-var security layer (read-only mode, blocked actions, allowed apps, audit log) with an optional HTTP transport.
- Safe PowerShell runner and builder tripwire: hardened PowerShell execution in `src/platform/win/ps.ts` (static script + `CU_ARGS` env channel) with unit tests, plus `npm run check:ps` wired into CI to flag interpolated PowerShell command construction.
- Unit/e2e CI split with a Windows matrix: `npm test` runs the unit suite and `npm run test:e2e` runs e2e separately; CI runs lint, `check:ps`, build, and unit tests on `ubuntu-latest` and `windows-latest` (Node 20, lts/*, current).
