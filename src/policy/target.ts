/**
 * Pure policy decisions (M2.3 / WS2.3): does this tool / action lie inside
 * the effective policy?
 *
 * Catalog-independent by design: the caller (the registration layer, the
 * catalog, the future guard shim) supplies the tool's toolset and the
 * action's tier, so this module never imports the catalog and stays
 * trivially testable. Both functions are pure — no env, no fs, no clock.
 *
 * Enforcement split (the interceptor checks BOTH):
 * - `isToolEnabled` decides REGISTRATION (tools/list): toolset membership
 *   plus the flag gates the plan's exit criteria name ("under standard the
 *   disabled shell/fs/eval tools are absent").
 * - `isActionAllowed` decides CALLS: blockedActions, the profile's tier
 *   gate and the domain flags. A tool may be registered and still denied
 *   per action (v1 parity: blockedActions never hides a tool from
 *   tools/list, and record_* are listed but call-gated by
 *   COMPUTER_USE_ENABLE_RECORDING exactly as in v1).
 */
import {type ActionTier, type PolicyConfig, type Toolset} from '../core/types.js';

const ACTION_TIERS: readonly ActionTier[] = [
	'read',
	'write',
	'destructive',
	'network',
	'shell',
	'filesystem',
	'browser',
	'registry',
	'process',
	'recording',
];
const KNOWN_TIERS: ReadonlySet<string> = new Set(ACTION_TIERS);

/**
 * Is this tool/action call permitted?
 *
 * Gate order (cheapest and most specific first):
 * 1. Unknown tier (bad cast / catalog drift) fails closed.
 * 2. blockedActions — `tool` blocks the whole tool, `tool:action` blocks
 *    one action; matching is case-insensitive on both sides (v1 parity).
 * 3. observe — read tier only. This is the documented CONSERVATIVE
 *    divergence from v1 read-only (see policy/profiles.ts): the v1
 *    exceptions for `web_scrape`, `file_system:read` and `registry_read`
 *    are gone — a gated-domain tier stays gated under observe, so "no
 *    shell / no fs-write / no browser-eval / no recording / no network
 *    egress" holds even if enable flags are flipped by hand.
 * 4. browser_eval requires its explicit flag as a NECESSARY condition,
 *    whatever tier the catalog assigns it (v1 hard-gate parity).
 * 5. Tier gates: read/write/destructive/registry/process are in-surface
 *    for every non-observe profile (consent for destructive is the M6
 *    confirm broker's job, decided by confirmMode — not a surface matter);
 *    network egress is power/unrestricted; shell, fs and recording need
 *    their explicit flags; browser CDP control is unrestricted-only, so
 *    standard/power keep browser READS without browser control.
 */
export function isActionAllowed(
	policy: PolicyConfig,
	tool: string,
	action: string | undefined,
	tier: ActionTier,
): boolean {
	// Defensive: the tier comes from the catalog; junk (bad cast, drift)
	// must never be treated as a read.
	if (!KNOWN_TIERS.has(tier)) {
		return false;
	}

	const toolKey = tool.toLowerCase();
	const actionKey = action === undefined ? undefined : action.toLowerCase();

	for (const entry of policy.blockedActions) {
		const blocked = entry.toLowerCase();
		if (blocked === toolKey) {
			return false;
		}

		if (actionKey !== undefined && blocked === `${toolKey}:${actionKey}`) {
			return false;
		}
	}

	if (policy.profile === 'observe') {
		return tier === 'read';
	}

	// Necessary condition regardless of tier (v1 parity with browser.ts's
	// COMPUTER_USE_ENABLE_BROWSER_EVAL gate); the tier gate below still
	// applies, so standard/power cannot reach eval even with the flag set.
	if (toolKey === 'browser_eval' && !policy.enableBrowserEval) {
		return false;
	}

	switch (tier) {
		case 'read':
		case 'write':
		case 'destructive':
		case 'registry':
		case 'process':
			return true;
		case 'network':
			// standard keeps egress off; power "restores network egress";
			// unrestricted is v1 behaviour.
			return policy.profile === 'power' || policy.profile === 'unrestricted';
		case 'shell':
			return policy.enableShell;
		case 'filesystem':
			return policy.enableFs;
		case 'recording':
			return policy.enableRecording;
		case 'browser':
			// CDP control is unrestricted-only; standard/power expose browser
			// READS (read-tier actions) but not navigate/click/type/eval.
			return policy.profile === 'unrestricted';
	}

	// Unreachable: the switch is exhaustive over ActionTier and junk tiers
	// were rejected by the KNOWN_TIERS check above. No default branch keeps
	// this function fail-closed by construction rather than by convention.
	return false;
}

/**
 * Should this tool be REGISTERED (appear in tools/list)?
 *
 * - observe cannot widen beyond core+perception even when an explicit
 *   toolsets override lists more — defense in depth; the tier gate in
 *   isActionAllowed is the hard boundary, this keeps tools/list honest.
 * - 'all' in the toolsets list is a wildcard for every toolset.
 * - run_powershell / file_system / browser_eval additionally need their
 *   explicit enable flags, in every profile (v1 gated them at call time;
 *   the flag semantics are unchanged — only the listing improves).
 * - record_* are deliberately NOT registration-gated (the plan's "absent"
 *   list names only shell/fs/eval): v1 listed them and denied at call
 *   time, and the recording tier gate still blocks calls unless
 *   enableRecording is set. blockedActions likewise never hides a tool.
 */
export function isToolEnabled(policy: PolicyConfig, tool: string, toolset: Toolset): boolean {
	if (policy.profile === 'observe' && toolset !== 'core' && toolset !== 'perception') {
		return false;
	}

	if (!policy.toolsets.includes('all') && !policy.toolsets.includes(toolset)) {
		return false;
	}

	const toolKey = tool.toLowerCase();
	if (toolKey === 'run_powershell') {
		return policy.enableShell;
	}

	if (toolKey === 'file_system') {
		return policy.enableFs;
	}

	if (toolKey === 'browser_eval') {
		return policy.enableBrowserEval;
	}

	return true;
}
