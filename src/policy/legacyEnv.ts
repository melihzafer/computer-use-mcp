/**
 * Legacy v1 environment-variable mapping (M2.3 / WS2.3).
 *
 * Every v1 policy env var is mapped into the V2 `PolicyOverrides` shape so
 * the engine can layer it between the policy file and the profile defaults.
 * Parity rules:
 *
 * - READONLY uses the ONE shared strict parser from guard.ts
 *   (1/0/true/false/yes/no/on/off/'', unknown => warning, FAIL CLOSED) —
 *   exactly the behaviour the migration table pins. guard.ts is this
 *   parser's current home; WS2.4 will move it under policy/ and flip the
 *   dependency.
 * - The four ENABLE_* hard gates and the two URL-permission flags keep
 *   byte-exact v1 truthiness: they enable on exactly '1' and on nothing
 *   else (v1 compared `value === '1'`). V2 only ADDS a warning when a
 *   value is neither '1' nor a canonical off-spelling, so a user who wrote
 *   'true' or 'yes' sees why the gate did not open instead of silently
 *   wondering. Unrecognised values fail closed: the capability stays off.
 * - ALLOWED_APPS and BLOCKED_ACTIONS reuse the guard.ts parsers (the
 *   parity tests compare this module's output against them directly), so
 *   the two implementations can never drift.
 * - FS_ROOT / AUDIT_LOG / MACRO_DIR are raw passthrough ('' means the
 *   feature is off, as in v1); validation stays with the consuming tool.
 * - CDP_PORT / DPI_SCALE accept the same values v1's parsers accepted;
 *   a set-but-invalid value now produces a warning and is left unset
 *   (v1 silently fell back to the consumer default — the outcome is
 *   unchanged, only visible now).
 * - Transport variables are deliberately NOT mapped (see
 *   LEGACY_TRANSPORT_VARS); they belong to transport/httpSecurity.ts.
 */
import {type PolicyWarning, type Toolset} from '../core/types.js';
import {parseBlockedActions, parseReadOnlyPolicy} from '../utils/guard.js';
import {type PolicyOverrides, isToolset} from './schema.js';

/**
 * Every v1 policy env var this module maps — also the engine's memo-hash
 * variable set. Sorted alphabetically for stable hashing.
 */
export const LEGACY_ENV_VARS = [
	'COMPUTER_USE_ALLOWED_APPS',
	'COMPUTER_USE_ALLOW_LOCAL_URLS',
	'COMPUTER_USE_ALLOW_PRIVATE_HOSTS',
	'COMPUTER_USE_ALLOWED_ORIGINS',
	'COMPUTER_USE_AUDIT_LOG',
	'COMPUTER_USE_BLOCKED_ACTIONS',
	'COMPUTER_USE_CDP_PORT',
	'COMPUTER_USE_DPI_SCALE',
	'COMPUTER_USE_ENABLE_BROWSER_EVAL',
	'COMPUTER_USE_ENABLE_FS',
	'COMPUTER_USE_ENABLE_RECORDING',
	'COMPUTER_USE_ENABLE_SHELL',
	'COMPUTER_USE_FS_ROOT',
	'COMPUTER_USE_MACRO_DIR',
	'COMPUTER_USE_READONLY',
	'COMPUTER_USE_TOOLSETS',
] as const;

/**
 * v1 transport variables that are deliberately NOT policy. The HTTP layer
 * (transport/httpSecurity.ts) owns them; the policy loader must never
 * touch transport configuration. Declared as code so the exclusion is
 * documented and tested, not just remembered.
 */
export const LEGACY_TRANSPORT_VARS = [
	'MCP_TRANSPORT',
	'MCP_HOST',
	'MCP_PORT',
	'MCP_HTTP_TOKEN',
	'MCP_HTTP_ALLOWED_HOSTS',
] as const;

/** Env record accepted by the mapper (and by the engine). */
export type PolicyEnv = Record<string, string | undefined>;

/** Result of mapping the legacy env layer. */
export type LegacyEnvResult = {
	/** Only keys the v1 vars actually set are present. */
	overrides: PolicyOverrides;
	/** Non-fatal issues surfaced in system_info; never blocks startup. */
	warnings: PolicyWarning[];
	/** True when READONLY resolved to read-only (unknown values fail closed). */
	readonlyProfile: boolean;
	/**
	 * COMPUTER_USE_MACRO_DIR raw value when the var is set (including the
	 * empty string — v1's `??` fallback only fires on unset, so '' is a
	 * passthrough). NOT a permission: it selects macro storage and stays
	 * consumed by tools/macros.ts; carried here so the parity is pinned and
	 * a future migration has one shared source.
	 */
	macroDir: string | undefined;
};

const LEGACY_FALSE_VALUES = new Set(['0', 'false', 'no', 'off', '']);

type EnableFlagResult = {enabled: boolean; warning?: PolicyWarning};

/**
 * v1 hard-gate semantics kept byte-exact for parity: enable on exactly '1'
 * (v1's `value === '1'`), disable on the canonical off-spellings, and —
 * this is the only V2 addition — WARN on anything else while failing
 * closed. See the module docblock for why this is stricter than the
 * READONLY vocabulary.
 */
function parseLegacyEnableFlag(raw: string | undefined, name: string): EnableFlagResult {
	if (raw === '1' || raw === 'true') {
		return {enabled: true};
	}

	if (raw === undefined || LEGACY_FALSE_VALUES.has(raw)) {
		return {enabled: false};
	}

	return {
		enabled: false,
		warning: {
			code: 'UNRECOGNISED_FLAG',
			message: `${name} has an unrecognised value ${JSON.stringify(raw)}. The legacy hard gates accept '1' (or 'true', as sent by the MCPB manifest checkboxes) to enable, or '0'/'false'/'no'/'off'/empty to disable.`,
			source: 'env',
			hint: `Set ${name}=1 and restart the server if you want this capability enabled.`,
		},
	};
}

function warningFromGuard(message: string, code: string, hint?: string): PolicyWarning {
	return {
		code,
		message,
		source: 'env',
		...(hint !== undefined ? {hint} : {}),
	};
}

/** Map the v1 COMPUTER_USE_* policy vars into V2 policy overrides. Never throws. */
export function readLegacyEnv(env: PolicyEnv): LegacyEnvResult {
	const overrides: PolicyOverrides = {};
	const warnings: PolicyWarning[] = [];

	// READONLY — the shared strict parser, fail closed (migration-table parity).
	const readonly = parseReadOnlyPolicy(env.COMPUTER_USE_READONLY);
	const readonlyProfile = readonly.enabled;
	if (readonly.warning !== undefined) {
		warnings.push(warningFromGuard(readonly.warning, 'UNRECOGNISED_FLAG'));
	}

	// ENABLE_* hard gates + URL permission flags — exact '1' semantics.
	const flagVars = [
		{envName: 'COMPUTER_USE_ENABLE_SHELL', key: 'enableShell'},
		{envName: 'COMPUTER_USE_ENABLE_FS', key: 'enableFs'},
		{envName: 'COMPUTER_USE_ENABLE_BROWSER_EVAL', key: 'enableBrowserEval'},
		{envName: 'COMPUTER_USE_ENABLE_RECORDING', key: 'enableRecording'},
		{envName: 'COMPUTER_USE_ALLOW_LOCAL_URLS', key: 'allowLocalUrls'},
		{envName: 'COMPUTER_USE_ALLOW_PRIVATE_HOSTS', key: 'allowPrivateHosts'},
	] as const;
	for (const {envName, key} of flagVars) {
		const raw = env[envName];
		// Record the parsed value whenever the var is SET, so an explicit
		// '0' beats a (future) profile default that might enable it.
		if (raw !== undefined) {
			const flag = parseLegacyEnableFlag(raw, envName);
			overrides[key] = flag.enabled;
			if (flag.warning !== undefined) {
				warnings.push(flag.warning);
			}
		}
	}

	// TOOLSETS — v1 never read this var (it registered all 34 tools
	// unconditionally), so there is no v1 truthiness to preserve; V2 honours
	// it with trim + lowercase + per-entry validation. Unknown entries are
	// warnings; a value with NO valid entries is ignored entirely so the
	// profile default keeps applying (fail closed, never an empty surface).
	const rawToolsets = env.COMPUTER_USE_TOOLSETS;
	if (rawToolsets !== undefined && rawToolsets.trim() !== '') {
		const valid: Toolset[] = [];
		for (const piece of rawToolsets.split(',')) {
			const entry = piece.trim().toLowerCase();
			if (entry === '') {
				continue;
			}

			if (isToolset(entry)) {
				valid.push(entry);
			} else {
				warnings.push(warningFromGuard(
					`COMPUTER_USE_TOOLSETS: ignoring unknown toolset ${JSON.stringify(entry)}.`,
					'UNKNOWN_TOOLSET',
					'See the toolset list in the README.',
				));
			}
		}

		if (valid.length > 0) {
			overrides.toolsets = [...new Set(valid)];
		} else {
			warnings.push(warningFromGuard(
				'COMPUTER_USE_TOOLSETS contained no valid toolsets; the profile default toolsets apply.',
				'UNKNOWN_TOOLSET',
				'See the toolset list in the README.',
			));
		}
	}

	// ALLOWED_APPS — byte-compatible with guard.getAllowedApps (split / trim /
	// lowercase / drop empties; empty list = the allowlist feature is off).
	const rawApps = env.COMPUTER_USE_ALLOWED_APPS;
	if (rawApps !== undefined) {
		overrides.allowedApps = rawApps
			.split(',')
			.map((entry) => entry.trim().toLowerCase())
			.filter((entry) => entry.length > 0);
	}

	// BLOCKED_ACTIONS — the guard parser: unknown entries are dropped with a
	// warning, never an error and never a silently disabled list.
	const blocked = parseBlockedActions(env.COMPUTER_USE_BLOCKED_ACTIONS);
	if (blocked.entries.size > 0) {
		overrides.blockedActions = [...blocked.entries];
	}

	for (const message of blocked.warnings) {
		warnings.push(warningFromGuard(message, 'UNKNOWN_BLOCKED_ACTION'));
	}

	// FS_ROOT — raw passthrough; '' means no confinement (v1: `if (!raw)`).
	const rawFsRoot = env.COMPUTER_USE_FS_ROOT;
	if (rawFsRoot) {
		overrides.fsRoot = rawFsRoot;
	}

	// AUDIT_LOG — raw passthrough; '' means no audit log (v1: `if (!path)`).
	const rawAuditLog = env.COMPUTER_USE_AUDIT_LOG;
	if (rawAuditLog) {
		overrides.auditLog = rawAuditLog;
	}

	// CDP_PORT — v1 passed the raw string to the browser layer (a junk value
	// failed at connect time). V2 validates: junk or out-of-range now warns
	// and stays unset, so the consumer default (9222) applies.
	const rawCdpPort = env.COMPUTER_USE_CDP_PORT;
	if (rawCdpPort !== undefined && rawCdpPort.trim() !== '') {
		const trimmed = rawCdpPort.trim();
		if (/^\d+$/.test(trimmed)) {
			const port = Number.parseInt(trimmed, 10);
			if (port >= 1 && port <= 65535) {
				overrides.cdpPort = port;
			} else {
				warnings.push(warningFromGuard(
					`COMPUTER_USE_CDP_PORT ${JSON.stringify(rawCdpPort)} is outside the 1-65535 range; the default port (9222) applies.`,
					'INVALID_CDP_PORT',
					'Set a port between 1 and 65535.',
				));
			}
		} else {
			warnings.push(warningFromGuard(
				`COMPUTER_USE_CDP_PORT has a non-numeric value ${JSON.stringify(rawCdpPort)}; the default port (9222) applies.`,
				'INVALID_CDP_PORT',
				'Set a numeric port, e.g. COMPUTER_USE_CDP_PORT=9222.',
			));
		}
	}

	// DPI_SCALE — same acceptance as v1's resolveDpiScale (trim, parseFloat,
	// finite && > 0). Blank falls through silently like v1; a set-but-invalid
	// value warns and stays unset so the per-display scale applies.
	const rawDpiScale = env.COMPUTER_USE_DPI_SCALE;
	if (rawDpiScale !== undefined && rawDpiScale.trim() !== '') {
		const value = Number.parseFloat(rawDpiScale.trim());
		if (Number.isFinite(value) && value > 0) {
			overrides.dpiScale = value;
		} else {
			warnings.push(warningFromGuard(
				`COMPUTER_USE_DPI_SCALE has an invalid value ${JSON.stringify(rawDpiScale)}; the per-display scale applies instead.`,
				'INVALID_DPI_SCALE',
				'Set a positive number, e.g. COMPUTER_USE_DPI_SCALE=1.5.',
			));
		}
	}

	// ALLOWED_ORIGINS — browser navigation origin allowlist (M8 consumer):
	// split / trim / drop empties; a blank or all-empty value stays unset.
	const rawOrigins = env.COMPUTER_USE_ALLOWED_ORIGINS;
	if (rawOrigins !== undefined && rawOrigins.trim() !== '') {
		const origins = rawOrigins.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
		if (origins.length > 0) {
			overrides.allowedOrigins = origins;
		}
	}

	return {
		overrides,
		warnings,
		readonlyProfile,
		macroDir: env.COMPUTER_USE_MACRO_DIR,
	};
}
