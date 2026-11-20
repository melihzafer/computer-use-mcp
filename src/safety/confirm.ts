/**
 * Destructive-action consent broker (M6 / WS6.1).
 *
 * The single decision point for "may this destructive call run?":
 *
 * - The NARROW confirm set (the M6 plan, frozen here): process kill, file
 *   writes, run_powershell, browser_eval and NEW-ORIGIN browser
 *   navigation. Window close is deliberately NOT in the set — the plan
 *   says so — and everything outside the set runs without asking (v1
 *   parity for the whole read/write surface).
 * - Consent mode comes from the effective policy (`confirmMode`):
 *   `allow` never asks (v1 behaviour), `deny` refuses the set outright,
 *   `elicit` asks through MCP elicitation and treats every failure —
 *   unsupported client, declined, dismissed, timed out, errored — as a
 *   denial. Fail closed, never allow on error.
 * - Grants are remembered for the server process, scoped to
 *   `tool:action` + target: a grant for killing pid 4242 never covers
 *   pid 9999, and a grant for one path never covers another. An allowed
 *   browser navigation always remembers its origin — that is what makes
 *   only NEW origins ask.
 *
 * The exported {@link confirm} is the pure core; {@link
 * createConfirmBroker} adapts it to the registration wrapper's
 * `ConfirmFn` contract (deriving the target from the raw call args).
 * `register.ts` owns the SDK-flavoured unwrap ({@link
 * elicitationSurfaceOf}).
 *
 * Framework-light: imports only SDK types and the frozen type contract —
 * no catalog, no env, no fs, no clock.
 */

import type {
	ClientCapabilities,
	ElicitRequestFormParams,
	ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';
import type {PolicyConfig, ToolErrorCode, ToolName} from '../core/types.js';

// ─── The registration-wrapper contract (moved here for M6) ─────────────────────

/**
 * What the registration wrapper asks the confirm broker about one call:
 * the catalogued tool, its `action` argument when present, and the raw
 * parsed arguments so a broker can derive the target (path, pid, origin,
 * command) without the wrapper hard-coding tool semantics.
 */
export type ConfirmRequest = {
	/** Catalogued tool being called. */
	tool: ToolName;
	/** The call's `action` argument, when the tool has one. */
	action?: string | undefined;
	/** The call's parsed arguments, verbatim; brokers may read `remember`. */
	args?: Readonly<Record<string, unknown>> | undefined;
};

/** Why a verdict refused the call; absent (and meaningless) on allows. */
export type ConfirmDenialCode = Extract<ToolErrorCode, 'CONFIRM_REQUIRED' | 'POLICY_DENIED'>;

/**
 * Broker verdict on one call. Only `allow` lets the call run; `code`
 * selects the error the wrapper reports (`CONFIRM_REQUIRED` when consent
 * was the missing piece, `POLICY_DENIED` when the policy refused
 * outright), `reason` becomes the actionable hint.
 */
export type ConfirmVerdict = {
	allow: boolean;
	/** Human-readable denial reason, surfaced as the error hint. */
	reason?: string | undefined;
	/** Denial category; defaults to `CONFIRM_REQUIRED` in the wrapper. */
	code?: ConfirmDenialCode | undefined;
};

/** Consent broker: receives every call's tool + action + args and decides. */
export type ConfirmFn = (request: ConfirmRequest) => Promise<ConfirmVerdict>;

// ─── Elicitation surface ────────────────────────────────────────────────────────

/**
 * The narrow slice of the SDK `Server` the broker needs: ask the human,
 * and probe whether the client can be asked. A real `McpServer`'s inner
 * `server` satisfies this structurally; fakes in tests implement it
 * directly.
 */
export type ElicitationSurface = {
	elicitInput: (params: ElicitRequestFormParams, options?: {timeout?: number}) => Promise<ElicitResult>;
	getClientCapabilities: () => ClientCapabilities | undefined;
};

/**
 * Unwrap the elicitation surface from anything registerable: an
 * `McpServer` exposes it as its inner `.server`, a bare `Server` is its
 * own surface, and a test fake that has neither yields `undefined` —
 * which the broker treats as "cannot elicit" and fails closed.
 */
export function elicitationSurfaceOf(server: unknown): ElicitationSurface | undefined {
	const candidate: unknown = (server as {server?: unknown} | null | undefined)?.server ?? server;
	if (typeof candidate !== 'object' || candidate === null) {
		return undefined;
	}

	const probe = candidate as {elicitInput?: unknown; getClientCapabilities?: unknown};
	return typeof probe.elicitInput === 'function' && typeof probe.getClientCapabilities === 'function'
		? (candidate as ElicitationSurface)
		: undefined;
}

/** True when the connected client advertised elicitation support. */
function clientCanElicit(surface: ElicitationSurface): boolean {
	return surface.getClientCapabilities()?.elicitation !== undefined;
}

// ─── The confirm set ────────────────────────────────────────────────────────────

/**
 * Is this `tool:action` in the M6 confirm set?
 *
 * In the set: `manage_process:kill`, `file_system:write` (which covers
 * the `overwrite` flag — replacing a file is still writing it),
 * `run_powershell`, `browser_eval`, and `browser_navigate` (whose
 * "new-origin" scoping is the grant store's job — an origin the user
 * already allowed is no longer new). NOT in the set: window close
 * (manage_window:close) and every read/write action outside the five.
 */
export function isConfirmRequired(tool: string, action: string | undefined): boolean {
	switch (tool.toLowerCase()) {
		case 'run_powershell':
		case 'browser_eval':
		case 'browser_navigate':
			return true;
		case 'manage_process':
			return action !== undefined && action.toLowerCase() === 'kill';
		case 'file_system':
			return action !== undefined && action.toLowerCase() === 'write';
		default:
			return false;
	}
}

/** One string argument from the raw call args, when actually a string. */
function stringArg(args: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
	const value: unknown = args?.[key];
	return typeof value === 'string' ? value : undefined;
}

/**
 * The origin a navigation would land on: `new URL(...).origin` when the
 * URL parses, the raw string otherwise (unparseable stays verbatim, so a
 * grant can only match the exact same spelling — over-prompting, never
 * over-allowing).
 */
function navigationOrigin(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return url;
	}
}

/**
 * What the call aims at, for grant scoping and the elicitation message:
 * the shell command, the eval expression, the file path, the pid/name
 * being killed, the navigation origin. `undefined` for calls outside the
 * confirm set (nothing to scope) and for set members whose identifying
 * argument is missing.
 */
export function confirmTarget(tool: string, action: string | undefined, args: Readonly<Record<string, unknown>> | undefined): string | undefined {
	switch (tool.toLowerCase()) {
		case 'run_powershell':
			return stringArg(args, 'command');
		case 'browser_eval':
			return stringArg(args, 'expression');
		case 'browser_navigate': {
			const url = stringArg(args, 'url');
			return url === undefined ? undefined : navigationOrigin(url);
		}

		case 'file_system':
			return action !== undefined && action.toLowerCase() === 'write' ? stringArg(args, 'path') : undefined;
		case 'manage_process': {
			if (action === undefined || action.toLowerCase() !== 'kill') {
				return undefined;
			}

			const pid: unknown = args?.pid;
			return typeof pid === 'number' ? String(pid) : stringArg(args, 'name');
		}

		default:
			return undefined;
	}
}

/** Cap a display-only string so a long command cannot flood the dialog. */
function truncateForDisplay(text: string): string {
	return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

/**
 * The default elicitation message: what runs, and what it runs at.
 * A caller-supplied message ({@link ConfirmCall.message}) replaces it
 * verbatim.
 */
export function confirmMessage(tool: string, action: string | undefined, target: string | undefined): string {
	const what = action === undefined ? `'${tool}'` : `'${tool}:${action}'`;
	return `Allow computer-use-mcp to run ${what}?${
		target === undefined ? '' : `\nTarget: ${truncateForDisplay(target)}`}`;
}

// ─── Grant store ───────────────────────────────────────────────────────────────

/**
 * Remembered user grants, scoped to `tool:action` + target for the
 * server process. Pure in-memory: a restart forgets everything, and
 * nothing here is persisted anywhere.
 */
export type ConfirmGrants = {
	/** Was this exact tool:action + target already granted? */
	has: (tool: string, action: string | undefined, target: string | undefined) => boolean;
	/** Remember a grant for this exact tool:action + target. */
	remember: (tool: string, action: string | undefined, target: string | undefined) => void;
	/** Number of remembered grants (diagnostics and tests). */
	size: () => number;
};

/**
 * Build an empty grant store. Tool and action match case-insensitively
 * (they are enum-ish values); the target is compared VERBATIM — two
 * spellings of one path are two grants, which can only over-prompt.
 * `undefined` target never matches a granted concrete target and vice
 * versa: a wildcard would be an over-allow.
 */
export function createConfirmGrants(): ConfirmGrants {
	const grants = new Set<string>();
	const key = (tool: string, action: string | undefined, target: string | undefined): string => {
		const actionKey = action === undefined ? '*' : action.toLowerCase();
		const targetKey = target === undefined ? '*' : JSON.stringify(target);
		return `${tool.toLowerCase()}:${actionKey}@${targetKey}`;
	};

	return {
		has(tool, action, target) {
			return grants.has(key(tool, action, target));
		},
		remember(tool, action, target) {
			grants.add(key(tool, action, target));
		},
		size() {
			return grants.size;
		},
	};
}

// ─── The core decision ──────────────────────────────────────────────────────────

/** One confirmation request to the core {@link confirm} decision. */
export type ConfirmCall = {
	/** Elicitation surface; absent means the client cannot be asked. */
	server?: ElicitationSurface | undefined;
	/** Tool being called (any case; classification lowercases). */
	tool: string;
	/** The call's `action` argument, when the tool has one. */
	action?: string | undefined;
	/** What the call aims at (see {@link confirmTarget}); grant scope. */
	target?: string | undefined;
	/** Message override for the elicitation; default from {@link confirmMessage}. */
	message?: string | undefined;
	/** Effective policy; `confirmMode` drives the mode branch. */
	policy: PolicyConfig;
	/** Grant store consulted before eliciting and written on remembered allows. */
	grants: ConfirmGrants;
	/** Caller-level opt-in: remember the grant once allowed. */
	remember?: boolean | undefined;
	/** Elicitation request timeout in ms; the SDK default (60 s) applies when absent. */
	timeoutMs?: number | undefined;
};

/**
 * The confirm-set elicitation form: approve (default true) and an
 * opt-in remember checkbox. Clients that only render Accept/Decline
 * return `action` without content, which the decision maps correctly;
 * form-capable clients can also uncheck approve.
 */
const CONFIRM_FORM: ElicitRequestFormParams['requestedSchema'] = {
	type: 'object',
	properties: {
		approve: {
			type: 'boolean',
			title: 'Approve',
			description: 'Allow this action to run.',
			default: true,
		},
		remember: {
			type: 'boolean',
			title: 'Remember this grant',
			description: 'Do not ask again for this tool and target in this server process.',
			default: false,
		},
	},
	required: ['approve'],
};

/** Build a denial verdict. */
function deny(code: ConfirmDenialCode, reason: string): ConfirmVerdict {
	return {allow: false, code, reason};
}

/**
 * Decide one destructive call. Order matters:
 *
 * 1. Outside the confirm set → allow (nothing to ask about).
 * 2. `confirmMode: 'allow'` → allow (v1 behaviour; `unrestricted`).
 * 3. `confirmMode: 'deny'` → `POLICY_DENIED` — the policy refuses the
 *    set outright, and a remembered grant never overrides it.
 * 4. `elicit`: a remembered grant for this exact tool:action + target →
 *    allow; otherwise elicit. Anything but an explicit accept (decline,
 *    cancel, unchecked approve, unsupported client, timeout, elicitation
 *    error, junk response) denies — fail closed, never allow on error.
 *
 * An allowed call remembers its grant when the user ticked remember, the
 * caller asked to remember, or the call is a browser navigation (the
 * allowed origin is known from now on — that is the "new-origin" rule).
 */
export async function confirm(call: ConfirmCall): Promise<ConfirmVerdict> {
	const {tool, action, target, policy, grants} = call;
	if (!isConfirmRequired(tool, action)) {
		return {allow: true};
	}

	switch (policy.confirmMode) {
		case 'allow':
			return {allow: true};
		case 'deny':
			return deny(
				'POLICY_DENIED',
				'the effective policy sets confirmMode \'deny\', which refuses this destructive action without asking.'
				+ ' Enable it via the policy file (confirmMode elicit on an elicitation-capable client), or run a profile that permits it.',
			);
		case 'elicit':
			break;
	}

	if (grants.has(tool, action, target)) {
		return {allow: true};
	}

	const surface = call.server;
	if (surface === undefined || !clientCanElicit(surface)) {
		return deny(
			'CONFIRM_REQUIRED',
			'the connected client cannot be asked for confirmation (no elicitation support), and confirmMode \'elicit\' denies instead of assuming consent.'
			+ ' Use an elicitation-capable client, or set confirmMode \'allow\' only if unattended destructive actions are acceptable.',
		);
	}

	let result: ElicitResult;
	try {
		result = await surface.elicitInput(
			{
				// No `mode` field on purpose: older clients validate params
				// strictly and new ones default to 'form'.
				message: call.message ?? confirmMessage(tool, action, target),
				requestedSchema: CONFIRM_FORM,
			},
			call.timeoutMs === undefined ? undefined : {timeout: call.timeoutMs},
		);
	} catch {
		// Fail closed: a timed-out, cancelled or errored elicitation is a
		// denial. The thrown value is deliberately unread — no error text
		// from the transport reaches the verdict.
		return deny('CONFIRM_REQUIRED', 'the confirmation request failed or timed out; consent was not granted, so the action is refused.');
	}

	// The SDK validates ElicitResult against the schema, so `action` is
	// always one of the three literals here; no defensive default branch.
	if (result.action === 'decline') {
		return deny('CONFIRM_REQUIRED', 'the user declined the confirmation.');
	}

	if (result.action === 'cancel') {
		return deny('CONFIRM_REQUIRED', 'the user dismissed the confirmation without deciding.');
	}

	if (result.content?.approve === false) {
		return deny('CONFIRM_REQUIRED', 'the user left the approval unchecked.');
	}

	const remember = call.remember === true || result.content?.remember === true;
	if (remember || tool.toLowerCase() === 'browser_navigate') {
		grants.remember(tool, action, target);
	}

	return {allow: true};
}

// ─── The broker adapter ─────────────────────────────────────────────────────────

/** Options for {@link createConfirmBroker}. */
export type ConfirmBrokerOptions = {
	/** Elicitation surface; absent = the client cannot be asked. */
	server?: ElicitationSurface | undefined;
	/** Effective policy; its `confirmMode` drives every decision. */
	policy: PolicyConfig;
	/** Grant store; a fresh one per broker when absent. Pass one shared store to share grants across tools. */
	grants?: ConfirmGrants | undefined;
	/** Elicitation timeout in ms; the SDK default (60 s) applies when absent. */
	timeoutMs?: number | undefined;
};

/**
 * Adapt the core {@link confirm} decision to the registration wrapper's
 * `ConfirmFn` contract: derive the target from the raw args, forward an
 * optional caller-level `args.remember`, and let {@link confirm} build
 * the message. Every call goes through the same fail-closed path.
 */
export function createConfirmBroker(options: ConfirmBrokerOptions): ConfirmFn {
	const grants = options.grants ?? createConfirmGrants();
	return async (request: ConfirmRequest): Promise<ConfirmVerdict> => confirm({
		server: options.server,
		tool: request.tool,
		action: request.action,
		target: confirmTarget(request.tool, request.action, request.args),
		policy: options.policy,
		grants,
		remember: request.args?.remember === true,
		timeoutMs: options.timeoutMs,
	});
}
