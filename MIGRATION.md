# Migrating from upstream `computer-use-mcp`

This package is the Windows-first V2 fork of [domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp), maintained by [Melih Zafer Hyusein](https://github.com/melihzafer) and published to npm as `@melihzafer/computer-use-mcp`. This page covers switching an existing client to this fork and the V2 surface that is available today.

V2 tool **aliases/renames are still being finalised and are not shipped in this release**. The additions below are additive: the v1 tool names remain available, so existing calls keep working while aliases are settled.

## Client configuration

The package name changes. In your `mcpServers` config:

**Before**

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "npx",
      "args": ["-y", "computer-use-mcp"]
    }
  }
}
```

**After**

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

For Claude Code, remove your existing `computer-use` server (see `claude mcp remove --help` for scope handling) and re-add it with the fork package:

```bash
claude mcp add --scope user --transport stdio computer-use -- npx -y @melihzafer/computer-use-mcp
```

## Requirements

- **Node.js >= 20** (`package.json` `engines.node` is `>=20`). Older Node versions are not supported.

## What resets when you switch

- **"Always allow" approvals.** MCP clients key per-tool approvals to the installed server. After the switch you will be prompted to approve tools again, just like the first time you used the upstream server.
- **MCPB user config.** If you installed via the `.mcpb` bundle, user config attached to the old install resets on switch — re-apply any server settings you changed, and re-approve tools when prompted. If you end up with two computer-use entries, remove the upstream one so the model can't use it by mistake.

## What carries over

- **Environment variables.** No `COMPUTER_USE_*` variable is renamed or re-scoped in this release — `COMPUTER_USE_READONLY`, `COMPUTER_USE_BLOCKED_ACTIONS`, `COMPUTER_USE_ALLOWED_APPS`, `COMPUTER_USE_AUDIT_LOG`, `COMPUTER_USE_MACRO_DIR`, `COMPUTER_USE_DPI_SCALE`, `COMPUTER_USE_ENABLE_SHELL`, `COMPUTER_USE_ENABLE_FS`, `COMPUTER_USE_FS_ROOT`, `COMPUTER_USE_ENABLE_BROWSER_EVAL`, `COMPUTER_USE_CDP_PORT`, and the HTTP transport's `HOST` / `MCP_HTTP_TOKEN` all keep their names and semantics. Copy your existing `env` block over as-is.

## V2 additions available today

These are additive to the v1 surface; v1 names still work.

### OCR engines

The `ocr` tool gains an `engine` argument (`windows` | `chrome`) and an
`allow_fallback` boolean. `windows` is the fast built-in default; `chrome` is
the optional deep Screen AI engine and falls back to Windows when unavailable
unless `allow_fallback: false`. `DEFAULT_OCR_ENGINE` sets the process-wide
default (`windows` when unset or invalid). See [SECURITY.md](docs/SECURITY.md)
for the deep-stack setup.

### `computer` v2 fields

The `computer` tool accepts new, optional fields alongside the v1 ones:

- `ref` — click/move/scroll a snapshot element by its `e12`-style ref.
- `frame_id` — pin the screenshot a coordinate or zoom region refers to.
- `observe` — `summary` (default), `none`, or `screenshot` — what the result carries.
- `scroll_direction` (`up`/`down`/`left`/`right`) with optional `scroll_amount` (pixels) — the v2 scroll form (the v1 `text` form still wins when both are given).
- `zoom` — corner form `[x1, y1, x2, y2]` of the zoom crop (v1 `region` still works).
- `screenshot` — alias of `get_screenshot` with no pre-capture delay.

The v1 argument names remain available — no call has to change.

### Safety defaults (M6)

The safety layer adds destructive-action confirmation (MCP elicitation, fail
closed), per-tier rate limits, the operator e-stop, and audit modes
(`best-effort` / `required`). Hard-gated tools (shell, filesystem, browser
eval, recorder) stay off by default. With no explicit policy the server keeps
the v1-compatible posture; select a stricter profile with
`COMPUTER_USE_PROFILE` (see [SECURITY.md](docs/SECURITY.md)).

## Coming later (V2)

- **Tool aliases and surface renames.** Renames and alias shims are still being
  finalised. They are **not** in this package today; v1 tool names continue to
  work, and this page will get a per-tool mapping when the aliases ship.
