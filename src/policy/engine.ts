/**
 * Policy loading engine (M2.3 / WS2.3).
 *
 * Resolves the effective policy with the documented precedence, per field:
 *
 * 1. policy FILE — an explicit path from COMPUTER_USE_POLICY_FILE, else the
 *    default `%APPDATA%/computer-use-mcp/policy.json` (XDG_CONFIG_HOME /
 *    ~/.config stand in for APPDATA on non-Windows). A missing DEFAULT file
 *    is the normal case and silent; a missing EXPLICIT file warns.
 * 2. legacy env — the v1 COMPUTER_USE_* vars (legacyEnv.ts).
 * 3. built-in defaults — the profile configs (profiles.ts).
 *
 * The profile itself resolves as: file profile → READONLY=observe →
 * standard. An INVALID file (unreadable / bad JSON / schema failure) pins
 * the observe profile and surfaces a PolicyError — it never crashes the
 * server. The env layer still applies on top of the pinned observe base:
 * that is safe because observe's registration + tier gates (target.ts)
 * dominate every flag an env var could raise.
 *
 * Fields resolve per the precedence above (file wins over env, env wins
 * over profile defaults) with ONE exception: blockedActions COMPOSES — the
 * env and file block lists union, so a policy file can never lift a block
 * the operator raised through COMPUTER_USE_BLOCKED_ACTIONS.
 *
 * The result is memoized on an env hash (the legacy var set plus the file
 * path inputs), so repeated calls are free. Editing the policy FILE alone
 * does not invalidate the cache by design — call resetPolicyCache() to
 * force a reload (startup and tests do).
 */
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {
	type PolicyConfig, type PolicyError, type PolicyProfile, type PolicyWarning,
} from '../core/types.js';
import {type PolicyEnv, LEGACY_ENV_VARS, readLegacyEnv} from './legacyEnv.js';
import {profileConfig} from './profiles.js';
import {applyPolicyOverrides, parsePolicyOverrides, type PolicyOverrides} from './schema.js';

/** New (V2-only) env var selecting an explicit policy file. Not legacy. */
export const POLICY_FILE_ENV = 'COMPUTER_USE_POLICY_FILE';

/**
 * Everything the memo hash must cover: the legacy policy vars, the explicit
 * file selector and the inputs of the default file path. Sorted so the hash
 * is stable regardless of declaration order.
 */
const HASH_VARS: readonly string[] = [
	...LEGACY_ENV_VARS,
	POLICY_FILE_ENV,
	'COMPUTER_USE_PROFILE',
	'APPDATA',
	'XDG_CONFIG_HOME',
].sort();

/**
 * The effective policy plus fatal load errors (surfaced in system_info and
 * in denials issued under the fallback). Non-fatal issues live in
 * `policy.warnings`.
 */
export type PolicyLoadResult = {
	policy: PolicyConfig;
	errors: readonly PolicyError[];
};

type FileOutcome = {
	overrides?: PolicyOverrides | undefined;
	warnings: readonly PolicyWarning[];
	errors: readonly PolicyError[];
};

let cache: {hash: string; result: PolicyLoadResult} | undefined;

/** Drop the memoized result; the next loadPolicy() re-reads everything. */
export function resetPolicyCache(): void {
	cache = undefined;
}

/**
 * The default policy file path: `%APPDATA%\computer-use-mcp\policy.json` on
 * Windows; XDG_CONFIG_HOME (or ~/.config) elsewhere. The file is optional —
 * most installs never create it.
 */
export function defaultPolicyFilePath(env: PolicyEnv): string {
	const base = env.APPDATA ?? env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
	return join(base, 'computer-use-mcp', 'policy.json');
}

function envHash(env: PolicyEnv): string {
	let hash = '';
	for (const name of HASH_VARS) {
		hash += `${name}=${env[name] ?? ''}\u001f`;
	}

	return hash;
}

function readPolicyFileOutcome(filePath: string, explicit: boolean): FileOutcome {
	let raw: string;
	try {
		raw = readFileSync(filePath, 'utf8');
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code ?? '';
		if (code === 'ENOENT') {
			// A missing default file is the normal case (silent). A missing
			// EXPLICIT file gets a warning so a typo'd path is visible.
			if (!explicit) {
				return {overrides: undefined, errors: [], warnings: []};
			}

			return {
				overrides: undefined,
				errors: [],
				warnings: [{
					code: 'POLICY_FILE_MISSING',
					message: `Policy file not found: ${filePath} (${POLICY_FILE_ENV}). Environment variables and profile defaults apply.`,
					source: 'file',
					hint: 'Fix the path or unset COMPUTER_USE_POLICY_FILE.',
				}],
			};
		}

		return {
			overrides: undefined,
			warnings: [],
			errors: [{
				code: 'POLICY_FILE_UNREADABLE',
				message: `Policy file could not be read: ${filePath} (${code || 'unknown error'}). Falling back to the observe profile.`,
				source: 'file',
				hint: 'Check the file permissions and that the path points at a regular file.',
			}],
		};
	}

	// A PowerShell-written UTF-8 BOM would break JSON.parse; strip it.
	const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;

	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch (err) {
		return {
			overrides: undefined,
			warnings: [],
			errors: [{
				code: 'POLICY_FILE_INVALID_JSON',
				message: `Policy file is not valid JSON: ${filePath} (${(err as Error).message}). Falling back to the observe profile.`,
				source: 'file',
				hint: 'Fix the JSON syntax, or remove the file to use environment variables and profile defaults.',
			}],
		};
	}

	const parsed = parsePolicyOverrides(json);
	if (!parsed.ok) {
		return {overrides: undefined, warnings: parsed.warnings, errors: parsed.errors};
	}

	return {overrides: parsed.overrides, warnings: parsed.warnings, errors: []};
}

function computePolicyInner(env: PolicyEnv): PolicyLoadResult {
	const warnings: PolicyWarning[] = [];
	const errors: PolicyError[] = [];

	const explicitRaw = env[POLICY_FILE_ENV];
	const explicitPath = explicitRaw !== undefined && explicitRaw.trim() !== '' ? explicitRaw.trim() : undefined;
	const filePath = explicitPath ?? defaultPolicyFilePath(env);
	const file = readPolicyFileOutcome(filePath, explicitPath !== undefined);
	errors.push(...file.errors);
	warnings.push(...file.warnings);

	const envResult = readLegacyEnv(env);
	warnings.push(...envResult.warnings);

	const fileProfile = file.overrides?.profile;
	const fileFailed = file.errors.length > 0;
	// Precedence: file profile → READONLY=observe → standard. A failed file
	// PINS observe (fail closed): an unreadable/malformed config must never
	// silently fall back to a permissive surface.
	const envProfile = readEnvProfile(env, warnings);
	const profile: PolicyProfile = fileProfile
		?? (fileFailed || envResult.readonlyProfile ? 'observe' : (envProfile ?? 'standard'));

	// Visibility, not a veto: precedence says the file wins over READONLY.
	// Surface that loudly instead of silently dropping a safety intent.
	if (fileProfile !== undefined && fileProfile !== 'observe' && envResult.readonlyProfile) {
		warnings.push({
			code: 'READONLY_OVERRIDDEN',
			message: `COMPUTER_USE_READONLY is set, but the policy file selects the '${fileProfile}' profile; the file takes precedence.`,
			source: 'file',
			hint: 'Remove READONLY from the environment or change the profile in the policy file.',
		});
	}

	// Layering, per field: profile defaults → env → valid file on top.
	let merged = applyPolicyOverrides(profileConfig(profile), envResult.overrides);
	if (file.overrides !== undefined) {
		merged = applyPolicyOverrides(merged, file.overrides);
		// blockedActions is the one field that COMPOSES instead of being
		// replaced: a block raised through the legacy env var can never be
		// lifted by a policy file (v1 parity — COMPUTER_USE_BLOCKED_ACTIONS
		// always blocks — and fail closed: unions can only deny more).
		const envBlocked = envResult.overrides.blockedActions;
		if (file.overrides.blockedActions !== undefined && envBlocked !== undefined) {
			const combined = [...envBlocked];
			for (const entry of file.overrides.blockedActions) {
				if (!combined.includes(entry)) {
					combined.push(entry);
				}
			}

			merged = {...merged, blockedActions: combined};
		}
	}

	return {policy: {...merged, warnings}, errors};
}

function computePolicy(env: PolicyEnv): PolicyLoadResult {
	try {
		return computePolicyInner(env);
	} catch (err) {
		// The loader must never take the server down (plan: "never crash").
		return {
			policy: profileConfig('observe'),
			errors: [{
				code: 'POLICY_ENGINE_INTERNAL',
				message: `Unexpected policy-loader failure: ${(err as Error).message}. The observe profile applies.`,
				source: 'default',
				hint: 'Please report this as a bug with your policy file and environment.',
			}],
		};
	}
}

/** COMPUTER_USE_PROFILE (the manifest's profile selector); unknown values warn and are ignored. */
const ENV_PROFILES: readonly PolicyProfile[] = ['observe', 'standard', 'power', 'unrestricted'];
function readEnvProfile(env: PolicyEnv, warnings: PolicyWarning[]): PolicyProfile | undefined {
	const raw = env.COMPUTER_USE_PROFILE?.trim().toLowerCase();
	if (raw === undefined || raw === '') {
		return undefined;
	}

	const match = ENV_PROFILES.find((p) => p === raw);
	if (match === undefined) {
		warnings.push({
			code: 'UNRECOGNISED_PROFILE',
			message: `COMPUTER_USE_PROFILE has an unrecognised value ${JSON.stringify(env.COMPUTER_USE_PROFILE)}; the standard profile applies.`,
			source: 'env',
			hint: `Use one of: ${ENV_PROFILES.join(', ')}.`,
		});
	}

	return match;
}

/**
 * The MCPB host substitutes `${user_config.X}`; if an optional value is unset it
 * may leave the literal placeholder behind. A placeholder is never a real value
 * (it would become e.g. a one-entry allowlist that blocks every input), so
 * drop those entries before anything reads them.
 */
/** Literal left behind by an unresolved MCPB `user_config` substitution. */

const PLACEHOLDER_MARKER = '${user_config.';

function stripUnresolvedPlaceholders(env: PolicyEnv): PolicyEnv {
	const isPlaceholder = (value: string | undefined): boolean => typeof value === 'string' && value.includes(PLACEHOLDER_MARKER);
	if (!Object.values(env).some((value) => isPlaceholder(value))) {
		return env;
	}

	return Object.fromEntries(Object.entries(env).filter(([, value]) => !isPlaceholder(value)));
}

/**
 * Load the effective policy. Memoized on an env hash: two calls with the
 * same relevant env return the same result object, so treat it as
 * immutable (the type is readonly throughout). Never throws — failures
 * come back as PolicyErrors with a fail-closed observe fallback.
 */
export function loadPolicy(rawEnv: PolicyEnv = process.env): PolicyLoadResult {
	const env = stripUnresolvedPlaceholders(rawEnv);
	const hash = envHash(env);
	if (cache?.hash === hash) {
		return cache.result;
	}

	const result = computePolicy(env);
	cache = {hash, result};
	return result;
}
