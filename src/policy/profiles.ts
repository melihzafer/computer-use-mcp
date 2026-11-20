/**
 * The four named permission profiles (M2.3 / WS2.3).
 *
 * A profile fixes the coarse-grained root of the policy: the default
 * toolsets, the flag defaults (shell / fs / browser-eval / recording are all
 * OFF in every profile) and the confirmation posture. Every other field
 * (allowlists, blocked actions, fsRoot, ports, ...) defaults the same way
 * across profiles and is owned by the file/env layers — see schema.ts and
 * legacyEnv.ts.
 *
 * Semantics, cross-checked against docs/V2_PLAN.md (M2 + migration table)
 * and core/types.ts:
 *
 * - observe — read-only surface. Toolsets core+perception; EVERY non-`read`
 *   action tier is denied (policy/target.ts), so there is no shell, no
 *   filesystem access, no browser control, no recording and no network
 *   egress. The legacy `COMPUTER_USE_READONLY=1` maps here. CONSERVATIVE
 *   DIVERGENCE from v1, documented deliberately: v1 read-only still allowed
 *   `web_scrape`, `file_system:read` and `registry_read`; V2 observe denies
 *   all of them because a gated-domain tier stays gated (types.ts
 *   `ActionTier`: "the domain wins"). The plan's smoke list confirms the
 *   tightening: "READONLY blocks web."
 * - standard — the safe default. Core toolset only; shell/fs/browser-eval/
 *   recording off; no network egress; destructive actions confirm via
 *   elicitation where the client supports it (M6 refine per the M0 probe).
 * - power — standard plus network egress: the `web` toolset (web_scrape)
 *   and the `browser` toolset for BROWSER READS (snapshot / tab listing are
 *   `read`-tier). CDP control actions (`browser` tier: navigate / click /
 *   type) and browser_eval stay restricted; shell/fs/recording stay off
 *   unless their explicit enable flags are set. types.ts's "wider
 *   confirm-free surface" maps to confirmMode `allow`.
 * - unrestricted — v1 behaviour: every toolset available, subject to the
 *   explicit enable flags (shell, fs, browser-eval, recording). No
 *   confirmations.
 */
import {
	type AssertNever,
	DEFAULT_TOOLSET,
	type ConfirmMode,
	type PolicyConfig,
	type PolicyProfile,
	type Toolset,
} from '../core/types.js';

/** The four profiles in display order (system_info, README tables). */
export const PROFILE_NAMES = ['observe', 'standard', 'power', 'unrestricted'] as const satisfies readonly PolicyProfile[];

/**
 * Compile-time exhaustiveness: fails if a PolicyProfile is missing from
 * PROFILE_NAMES (mirrors the frozen MissingToolNames pattern in types.ts).
 */
export type MissingProfiles = AssertNever<Exclude<PolicyProfile, (typeof PROFILE_NAMES)[number]>>;

/** Static metadata for one profile; the config factory is {@link profileConfig}. */
export type ProfileDefinition = {
	profile: PolicyProfile;
	/** Short label for system_info and docs. */
	title: string;
	/** One-line summary phrased for the model and the user. */
	description: string;
	/** Toolsets the profile enables before any file/env override. */
	toolsets: readonly Toolset[];
};

/**
 * Profile registry. `PROFILES[p].toolsets` is the single source for the
 * per-profile default surface — `profileConfig` builds from it.
 */
export const PROFILES: Readonly<Record<PolicyProfile, ProfileDefinition>> = {
	observe: {
		profile: 'observe',
		title: 'Observe (read-only)',
		description: 'Read-only surface: observation and perception tools only; every non-read action tier is denied. '
			+ 'The legacy COMPUTER_USE_READONLY=1 maps here.',
		toolsets: ['core', 'perception'],
	},
	standard: {
		profile: 'standard',
		title: 'Standard (default)',
		description: 'The safe default: core toolset, shell/fs/browser-eval/recording off, no network egress; '
			+ 'destructive actions confirm via elicitation where the client supports it.',
		toolsets: [DEFAULT_TOOLSET],
	},
	power: {
		profile: 'power',
		title: 'Power',
		description: 'Standard plus network egress (web scraping and browser reads). Browser CDP control, eval, '
			+ 'shell, fs and recording stay restricted unless explicitly enabled.',
		toolsets: [DEFAULT_TOOLSET, 'web', 'browser'],
	},
	unrestricted: {
		profile: 'unrestricted',
		title: 'Unrestricted (v1 behaviour)',
		description: 'v1 behaviour: every toolset available, subject to the explicit enable flags; no confirmations.',
		toolsets: ['all'],
	},
};

/** Runtime guard for values that reached the loader untyped. */
export function isPolicyProfile(value: unknown): value is PolicyProfile {
	return typeof value === 'string' && (PROFILE_NAMES as readonly string[]).includes(value);
}

/**
 * Confirmation posture per profile. A Record keyed by PolicyProfile gives
 * the same compile-time exhaustiveness a switch-default would, with no dead
 * branch: adding a profile without an entry here is a type error.
 */
const CONFIRM_MODE_BY_PROFILE: Readonly<Record<PolicyProfile, ConfirmMode>> = {
	// Read-only surface: no destructive tier can pass the observe gate
	// anyway; 'deny' is the coherent posture should one ever leak through a
	// new gate.
	observe: 'deny',
	// "destructive actions confirmed where the client supports it".
	standard: 'elicit',
	// power: "wider confirm-free surface"; unrestricted: "no confirmations".
	power: 'allow',
	unrestricted: 'allow',
};

/**
 * Complete default {@link PolicyConfig} for a profile. Freshly built on every
 * call — arrays are never shared between calls, so callers may not poison
 * each other through mutation. An unrecognised profile name (only reachable
 * through a bad cast) resolves to the observe defaults — fail closed, never
 * the more permissive standard surface.
 *
 * Catalog note (WS2.1): the observe surface assumes the catalog assigns the
 * read-only observation tools (ocr, annotated_screenshot, list_ui_elements,
 * list_displays) to `perception` and read-only listings (macro_list) to
 * `core`, matching the migration table ("READONLY = observe ... adds ocr,
 * list_ui_elements, list_displays, macro_list"). Whatever the catalog
 * decides, the tier gate in policy/target.ts keeps every non-read action
 * blocked under observe, so this is a surface question, not a security one.
 */
export function profileConfig(profile: PolicyProfile): PolicyConfig {
	const def = PROFILES[isPolicyProfile(profile) ? profile : 'observe'];
	return {
		profile: def.profile,
		toolsets: [...def.toolsets],
		allowedApps: [],
		blockedActions: [],
		enableShell: false,
		enableFs: false,
		enableBrowserEval: false,
		enableRecording: false,
		auditMode: 'best-effort',
		allowLocalUrls: false,
		allowPrivateHosts: false,
		confirmMode: CONFIRM_MODE_BY_PROFILE[def.profile],
		warnings: [],
	};
}
