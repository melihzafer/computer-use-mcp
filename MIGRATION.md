# Migrating from upstream `computer-use-mcp`

This package is the Windows-first V2 fork of [domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp), maintained by [Melih Zafer Hyusein](https://github.com/melihzafer) and published to npm as `@melihzafer/computer-use-mcp`. This page covers switching an existing client from the upstream npm package to this fork.

V2 tool aliases and surface changes are **not** part of this switch — they land in a later release and will be documented here when they do.

## Client configuration

Only the package name changes. In your `mcpServers` config:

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

## What resets when you switch

- **"Always allow" approvals.** MCP clients key per-tool approvals to the installed server. After the switch you will be prompted to approve tools again, just like the first time you used the upstream server.
- **MCPB user config.** If you installed via the `.mcpb` bundle, user config attached to the old install resets on switch — re-apply any server settings you changed, and re-approve tools when prompted. If you end up with two computer-use entries, remove the upstream one so the model can't use it by mistake.

## What carries over

- **Environment variables.** No `COMPUTER_USE_*` variable is renamed or re-scoped in this release — `COMPUTER_USE_READONLY`, `COMPUTER_USE_BLOCKED_ACTIONS`, `COMPUTER_USE_ALLOWED_APPS`, `COMPUTER_USE_AUDIT_LOG`, `COMPUTER_USE_MACRO_DIR`, `COMPUTER_USE_DPI_SCALE`, `COMPUTER_USE_ENABLE_SHELL`, `COMPUTER_USE_ENABLE_FS`, `COMPUTER_USE_FS_ROOT`, `COMPUTER_USE_ENABLE_BROWSER_EVAL`, `COMPUTER_USE_CDP_PORT`, and the HTTP transport's `HOST` / `MCP_HTTP_TOKEN` all keep their names and semantics. Copy your existing `env` block over as-is.

## Coming later (V2)

- **Tool aliases and surface changes.** Renames, merged tools, and alias shims arrive with the V2 release. They are not in this package today; this page will get a per-tool mapping when they land.
