/**
 * Strict zod schema for policy configuration (M2.3 / WS2.3).
 *
 * This is the validation layer for the policy FILE (and for any externally
 * supplied config object). It is deliberately strict:
 *
 * - Unknown keys are ERRORS (`z.strictObject`), including `warnings` —
 *   warnings are minted by the loader, never accepted as input.
 * - Every field is optional in the input but fully typed when present;
 *   missing fields default to the chosen profile's defaults
 *   (see policy/profiles.ts) — i.e. defaults are profile-dependent, so
 *   `parsePolicyConfig({})` yields the standard profile and
 *   `parsePolicyConfig({profile: 'observe'})` yields observe defaults.
 * - Both parse functions return a typed result carrying `PolicyError` /
 *   `PolicyWarning` instead of throwing on user input. Errors mean the
 *   config was unusable; warnings mean it was usable but needs attention
 *   (an unknown blockedActions entry).
 */
import {z} from 'zod';
import {
	type AssertNever,
	type AuditMode,
	type ConfirmMode,
	type PolicyConfig,
	type PolicyError,
	type PolicyProfile,
	type PolicySource,
	type PolicyWarning,
	type Toolset,
	TOOL_NAMES,
} from '../core/types.js';
import {profileConfig} from './profiles.js';

/** Every valid toolset selector, mirroring the frozen `Toolset` union. */
const TOOLSETS = [
	'core',
	'perception',
	'browser',
	'workflow',
	'process',
	'shell',
	'fs',
	'web',
	'registry',
	'notify',
	'vdesktop',
	'all',
] as const satisfies readonly Toolset[];

/**
 * Compile-time exhaustiveness: fails if a Toolset is missing above (mirrors
 * the frozen MissingToolNames pattern in types.ts).
 */
export type MissingToolsets = AssertNever<Exclude<Toolset, (typeof TOOLSETS)[number]>>;

const PROFILE_VALUES = ['observe', 'standard', 'power', 'unrestricted'] as const satisfies readonly PolicyProfile[];
const AUDIT_MODES = ['best-effort', 'required'] as const satisfies readonly AuditMode[];
const CONFIRM_MODES = ['elicit', 'deny', 'allow'] as const satisfies readonly ConfirmMode[];

/** Runtime guard for toolset values parsed from the legacy env layer. */
export function isToolset(value: unknown): value is Toolset {
	return typeof value === 'string' && (TOOLSETS as readonly string[]).includes(value);
}

/** Non-blank string that keeps its exact value — paths must NOT be trimmed. */
const nonBlankPath = (field: string) =>
	z.string().refine((value) => value.trim().length > 0, {
		error: `${field} must be a non-blank path; remove the key to leave it unset`,
	});

/**
 * The strict file schema. Lists must be non-empty; entries are trimmed
 * (case is preserved — matching is case-insensitive at the target layer).
 */
const policyFileSchema = z.strictObject({
	profile: z.enum(PROFILE_VALUES).optional(),
	toolsets: z.array(z.enum(TOOLSETS)).min(1, {
		error: 'toolsets must list at least one toolset; remove the key to use the profile default',
	}).optional(),
	allowedApps: z.array(z.string().trim().min(1, {error: 'allowedApps entries must be non-empty'})).optional(),
	blockedActions: z.array(z.string().trim().min(1, {error: 'blockedActions entries must be non-empty'})).optional(),
	enableShell: z.boolean().optional(),
	enableFs: z.boolean().optional(),
	fsRoot: nonBlankPath('fsRoot').optional(),
	enableBrowserEval: z.boolean().optional(),
	enableRecording: z.boolean().optional(),
	// zod v4 numbers reject NaN/Infinity by construction, so .positive() is enough.
	cdpPort: z.number().int({error: 'cdpPort must be an integer port'}).min(1).max(65535).optional(),
	dpiScale: z.number().positive({error: 'dpiScale must be a positive number'}).optional(),
	auditLog: nonBlankPath('auditLog').optional(),
	auditMode: z.enum(AUDIT_MODES).optional(),
	allowedOrigins: z.array(z.string().trim().min(1, {error: 'allowedOrigins entries must be non-empty'})).optional(),
	allowLocalUrls: z.boolean().optional(),
	allowPrivateHosts: z.boolean().optional(),
	confirmMode: z.enum(CONFIRM_MODES).optional(),
});

/**
 * The validated subset of {@link PolicyConfig} a config object may set.
 * Only keys present in the input appear here; the engine layers them over a
 * profile base config (file wins over env, env wins over profile defaults).
 * `warnings` is deliberately absent — the strict schema rejects it as an
 * unknown key because warnings are loader-minted, never user-supplied.
 */
export type PolicyOverrides = {
	profile?: PolicyProfile | undefined;
	toolsets?: readonly Toolset[] | undefined;
	allowedApps?: readonly string[] | undefined;
	blockedActions?: readonly string[] | undefined;
	enableShell?: boolean | undefined;
	enableFs?: boolean | undefined;
	fsRoot?: string | undefined;
	enableBrowserEval?: boolean | undefined;
	enableRecording?: boolean | undefined;
	cdpPort?: number | undefined;
	dpiScale?: number | undefined;
	auditLog?: string | undefined;
	auditMode?: AuditMode | undefined;
	allowedOrigins?: readonly string[] | undefined;
	allowLocalUrls?: boolean | undefined;
	allowPrivateHosts?: boolean | undefined;
	confirmMode?: ConfirmMode | undefined;
};

/** Result of {@link parsePolicyOverrides}: present keys only, never throws. */
export type PolicyOverridesResult =
	| {ok: true; overrides: PolicyOverrides; warnings: readonly PolicyWarning[]}
	| {ok: false; errors: readonly PolicyError[]; warnings: readonly PolicyWarning[]};

/** Result of {@link parsePolicyConfig}: a complete defaulted config or errors. */
export type PolicyConfigResult =
	| {ok: true; config: PolicyConfig}
	| {ok: false; errors: readonly PolicyError[]; warnings: readonly PolicyWarning[]};

function zodIssuesToPolicyError(error: z.ZodError, source: PolicySource): PolicyError {
	const maxIssues = 5;
	const {issues} = error;
	const parts = issues.slice(0, maxIssues).map((issue) => {
		const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
		return `${path}: ${issue.message}`;
	});
	const extra = issues.length > maxIssues ? ` (+${issues.length - maxIssues} more issues)` : '';
	return {
		code: 'POLICY_SCHEMA_INVALID',
		message: `Invalid policy config — ${parts.join('; ')}${extra}.`,
		source,
		hint: 'Fix the listed keys, or remove the config file to fall back to environment variables and profile defaults.',
	};
}

/**
 * Unknown blockedActions entries are WARNINGS, never errors (types.ts:
 * "unknown entries become warnings, never errors"). The entry is kept — it
 * can only ever block, and it starts working if the name later becomes a
 * real tool. This deliberately diverges from the legacy env layer, which
 * DROPS unknown entries to stay byte-compatible with
 * guard.parseBlockedActions; see legacyEnv.ts.
 */
function blockedActionWarnings(entries: readonly string[] | undefined): PolicyWarning[] {
	if (entries === undefined) {
		return [];
	}

	const known = new Set<string>(TOOL_NAMES);
	const warnings: PolicyWarning[] = [];
	for (const entry of entries) {
		const tool = entry.toLowerCase().split(':', 1)[0] ?? '';
		if (!known.has(tool)) {
			warnings.push({
				code: 'UNKNOWN_BLOCKED_ACTION',
				message: `blockedActions entry ${JSON.stringify(entry)} does not match any known tool; it is kept but never matches today's tool names.`,
				source: 'file',
				hint: 'Check the entry against the tool list (README tools table).',
			});
		}
	}

	return warnings;
}

/**
 * Validate a raw config object strictly and return only the keys it set.
 * Used by the engine for precedence layering; direct callers usually want
 * {@link parsePolicyConfig}. Never throws.
 */
export function parsePolicyOverrides(input: unknown): PolicyOverridesResult {
	const parsed = policyFileSchema.safeParse(input);
	if (!parsed.success) {
		return {ok: false, errors: [zodIssuesToPolicyError(parsed.error, 'file')], warnings: []};
	}

	return {
		ok: true,
		overrides: parsed.data,
		warnings: blockedActionWarnings(parsed.data.blockedActions),
	};
}

/**
 * Validate a raw config object strictly and fill every missing field with
 * the chosen profile's defaults (profile defaults to `standard`). Never
 * throws on user input — failures come back as `PolicyError`s.
 */
export function parsePolicyConfig(input: unknown): PolicyConfigResult {
	const parsed = parsePolicyOverrides(input);
	if (!parsed.ok) {
		return parsed;
	}

	const profile = parsed.overrides.profile ?? 'standard';
	const config = applyPolicyOverrides(profileConfig(profile), parsed.overrides);
	return {ok: true, config: {...config, warnings: parsed.warnings}};
}

/**
 * Layer the keys a config source actually set over a base config. Keys the
 * source did not set keep the base value, so callers control precedence by
 * calling order (the engine overlays env first, then the file on top).
 * `warnings` is never overridable — it stays the base's (the loader collects
 * warnings itself).
 */
export function applyPolicyOverrides(base: PolicyConfig, overrides: PolicyOverrides): PolicyConfig {
	return {
		...base,
		...(overrides.profile !== undefined ? {profile: overrides.profile} : {}),
		...(overrides.toolsets !== undefined ? {toolsets: overrides.toolsets} : {}),
		...(overrides.allowedApps !== undefined ? {allowedApps: overrides.allowedApps} : {}),
		...(overrides.blockedActions !== undefined ? {blockedActions: overrides.blockedActions} : {}),
		...(overrides.enableShell !== undefined ? {enableShell: overrides.enableShell} : {}),
		...(overrides.enableFs !== undefined ? {enableFs: overrides.enableFs} : {}),
		...(overrides.fsRoot !== undefined ? {fsRoot: overrides.fsRoot} : {}),
		...(overrides.enableBrowserEval !== undefined ? {enableBrowserEval: overrides.enableBrowserEval} : {}),
		...(overrides.enableRecording !== undefined ? {enableRecording: overrides.enableRecording} : {}),
		...(overrides.cdpPort !== undefined ? {cdpPort: overrides.cdpPort} : {}),
		...(overrides.dpiScale !== undefined ? {dpiScale: overrides.dpiScale} : {}),
		...(overrides.auditLog !== undefined ? {auditLog: overrides.auditLog} : {}),
		...(overrides.auditMode !== undefined ? {auditMode: overrides.auditMode} : {}),
		...(overrides.allowedOrigins !== undefined ? {allowedOrigins: overrides.allowedOrigins} : {}),
		...(overrides.allowLocalUrls !== undefined ? {allowLocalUrls: overrides.allowLocalUrls} : {}),
		...(overrides.allowPrivateHosts !== undefined ? {allowPrivateHosts: overrides.allowPrivateHosts} : {}),
		...(overrides.confirmMode !== undefined ? {confirmMode: overrides.confirmMode} : {}),
		warnings: base.warnings,
	};
}
