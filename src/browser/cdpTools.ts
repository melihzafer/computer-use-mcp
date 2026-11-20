/**
 * The M8.3 CDP tool adapter: cdpSnapshot / cdpAct / cdpWait (WS8.3).
 *
 * cdpSession.ts owns the persistent WebSocket and cdpRefs.ts owns ref
 * minting and the re-match ladder; this module is the pure, injectable
 * layer on top that the browser tools will call:
 *
 * - {@link cdpSnapshot} reads the page header and the interactive
 *   elements ({@link collectCdpElements}), assigns refs `c1..cN`,
 *   records the table in a {@link CdpRefStore} and renders the compact
 *   refs-first listing. Title, url and every element field pass
 *   through {@link sanitizeCdpUntrusted} — the CDP flavour of the
 *   perception sanitizer, which ALSO neutralises `[cN]` lookalikes (the
 *   shared one only rewrites e-refs, and a page-authored "Click [c9]"
 *   must never spoof a clickable ref). Redacted fields carry their
 *   marker and never a value — the in-page collector never reads one.
 *   The `COMPUTER_USE_ALLOWED_ORIGINS` allowlist gates the read itself:
 *   a page outside the allowlist (or one whose origin cannot be
 *   determined) is refused with POLICY_DENIED, fail closed.
 * - {@link cdpAct} resolves the ref against the LATEST recorded
 *   snapshot through the registry ladder backendNodeId → selector →
 *   text, then dispatches one action. The keyboard/mouse paths go
 *   through the session's own Input helpers (which re-enforce the
 *   dialog and origin gates); the DOM paths (focus, set_value) are
 *   adapter-side `Runtime.callFunctionOn` calls and therefore gated
 *   here. A stale or ambiguous ref throws the frozen STALE_REF shape
 *   with the registry's suggestedNext. The 'wait' action polls the
 *   resolved element until it re-matches and, with a value, until its
 *   text contains it — found:false is an answer there, not an error.
 * - {@link cdpWait} is the CDP wait tool: 'ref' polls the ladder until
 *   a recorded ref re-matches the live page; 'name' polls fresh
 *   collections until an element text contains the value. found:false
 *   is an answer; backend failures are typed errors.
 *
 * Error surface: malformed options throw INVALID_INPUT, allowlist
 * rejections POLICY_DENIED, ladder misses STALE_REF, and page/CDP
 * failures BACKEND_UNAVAILABLE — all frozen ToolError shapes with
 * hint/suggestedNext. A CdpError from the session (COMMAND_TIMEOUT,
 * DIALOG_OPEN, EVAL_ERROR, …) propagates unchanged: it is already a
 * typed, LLM-facing failure with a stable code and suggestedNext.
 *
 * Pure/injectable: everything above the registration seam is a
 * function of its arguments. The session, the ref store, the origin
 * allowlist and the poll clock are all injectable; defaults are the
 * process singletons, the real environment and wall time. The poll
 * loop is local (same contract as tools/waitfor.helpers) so the
 * adapters never import from src/tools.
 *
 * The seam at the bottom (the WS8.3 wiring layer) is the one place
 * with real I/O: {@link getSharedCdpSession} lazily attaches ONE
 * process-wide CdpSession — target discovery over /json/list on the
 * COMPUTER_USE_CDP_PORT port (default 9222), single-flight,
 * reuse/resume, and no I/O at import time — {@link sharedCdpStatus}
 * reports it without connecting, and {@link registerCdpTools}
 * registers cdp_snapshot / cdp_act / cdp_wait with strict zod schemas
 * and injectable session/refs. The seam mirrors registerWait /
 * registerWorkflowTools: NOT wired into registerAll; a registration
 * owner that owns the catalog calls it. Handlers guard through
 * assertActionAllowed, audit allowed calls, map a CdpError to a
 * BACKEND_UNAVAILABLE ToolError (adapter ToolErrors pass through
 * untouched) and fence every page-authored payload — the catalog's
 * untrustedOutput judgment for all three tools.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {setTimeout as sleep} from 'node:timers/promises';
import {z} from 'zod';
import {isToolError, toolError} from '../core/errors.js';
import {sanitizeUntrusted} from '../perception/refs.js';
import {fenceUntrusted, fencedJsonResult} from '../safety/untrusted.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {
	type CdpClickOptions,
	ALLOWED_ORIGINS_ENV,
	allowedOriginsFromEnv,
	CdpError,
	CdpSession,
	DEFAULT_CONNECT_TIMEOUT_MS,
	isCdpError,
	isOriginAllowed,
	originOfUrl,
	type CdpSessionStatus,
} from './cdpSession.js';
import {
	assignCdpRefs,
	collectCdpElements,
	CDP_DEFAULT_MAX_ELEMENTS,
	CDP_HARD_CAP_MAX_ELEMENTS,
	CDP_VERIFY_TEXT_FN,
	CdpRefRegistry,
	DEFAULT_MAX_CDP_SNAPSHOTS,
	TAKE_FRESH_CDP_SNAPSHOT_NEXT,
	type CdpCallFunctionOnResult,
	type CdpCommandPort,
	type CdpElementIdentity,
	type CdpEvaluateResult,
	type CdpMatchKind,
	type CdpRefAssignment,
	type CdpRefEntry,
	type CdpResolveNodeResult,
	type CdpResolveResult,
} from './cdpRefs.js';

// ─── Untrusted text (CDP flavour) ──────────────────────────────────────────────

/** CDP ref-token lookalikes: `[c12]`, `[C 12]` — anything that parses like a c-ref. */
const CDP_REF_TOKEN_PATTERN = /\[\s*[cC]\s*\d+\s*\]/gu;

/**
 * sanitizeUntrusted plus CDP ref-token neutralisation: the shared
 * perception sanitizer rewrites `[eN]` lookalikes but knows nothing
 * about `c` refs, so a page title or button label like "Click [c9]"
 * would otherwise smuggle a fake clickable ref into the listing. The
 * output keeps every shared guarantee (no bidi, no control characters,
 * no embedded double quotes, 200-code-point cap) and the only ASCII
 * `[cN]` tokens in a rendered snapshot are the refs the renderer itself
 * appended.
 */
export function sanitizeCdpUntrusted(text: string): string {
	return sanitizeUntrusted(text).replace(CDP_REF_TOKEN_PATTERN, (token) => token.replaceAll('[', '［').replaceAll(']', '］'));
}

// ─── The session surface ──────────────────────────────────────────────────────

/**
 * Everything the adapter needs from a live CDP connection: the narrow
 * command port (cdpRefs), the tracked page URL (kept warm by
 * `Page.frameNavigated` — the between-snapshots origin gate reads it)
 * and the Input-domain helpers the act mapping dispatches through (the
 * session re-enforces the dialog and origin gates on every call).
 * `CdpSession` satisfies this structurally; tests install a scripted
 * fake with zero I/O.
 */
export type CdpToolSession = CdpCommandPort & {
	/** Last known URL of the page; undefined until the first navigation/probe. */
	readonly currentUrl: string | undefined;
	/** Press and release a mouse button at a position (Input domain). */
	click(x: number, y: number, options?: CdpClickOptions): Promise<void>;
	/** Type text into the focused element over char key events. */
	typeText(text: string): Promise<void>;
};

// ─── Ref memory ───────────────────────────────────────────────────────────────

/**
 * The ref-memory surface the adapter functions share: the newest
 * recorded snapshot id plus resolve-through-the-ladder. {@link
 * createCdpRefStore} implements it over a bounded {@link CdpRefRegistry};
 * tests fake the surface directly.
 */
export type CdpRefStore = {
	/** Newest recorded snapshot id; null before the first cdpSnapshot. */
	latestSnapshotId: string | null;
	/** Remember a fresh ref assignment (copied away by the registry). */
	record(assignment: CdpRefAssignment): void;
	/**
	 * Resolve `(snapshotId, ref)` against the live page through the
	 * re-match ladder; `undefined` as the id means "the latest
	 * recorded snapshot". Staleness is data, never a throw.
	 */
	resolveRef(port: CdpCommandPort, snapshotId: string | undefined, ref: string): Promise<CdpResolveResult>;
};

/** Options accepted by {@link createCdpRefStore}. */
export type CdpRefStoreOptions = {
	/** Maximum snapshots kept, oldest evicted first. Default: {@link DEFAULT_MAX_CDP_SNAPSHOTS}. */
	maxSnapshots?: number;
};

/**
 * Build the bounded CDP ref store: a {@link CdpRefRegistry} wrapper
 * that remembers the newest snapshot id, so `ref: "c3"` without a
 * snapshot id resolves against the snapshot the model just saw. The
 * registry's eviction, per-snapshot numbering and ladder stay
 * authoritative; an empty store resolves as a stale ref, never a
 * crash.
 */
export function createCdpRefStore(options: CdpRefStoreOptions = {}): CdpRefStore {
	const registry = new CdpRefRegistry({maxSnapshots: options.maxSnapshots ?? DEFAULT_MAX_CDP_SNAPSHOTS});
	const store: CdpRefStore = {
		latestSnapshotId: null,
		record(assignment) {
			registry.record(assignment);
			store.latestSnapshotId = assignment.snapshotId;
		},
		async resolveRef(port, snapshotId, ref) {
			const id = snapshotId ?? store.latestSnapshotId;
			if (id === null) {
				return Promise.resolve({
					ok: false,
					code: 'STALE_REF',
					message: 'No CDP snapshot has been taken yet, so no ref can be resolved.',
					hint: 'Refs are minted by cdpSnapshot; take one first.',
					suggestedNext: TAKE_FRESH_CDP_SNAPSHOT_NEXT,
				});
			}

			return registry.resolveRef(port, id, ref);
		},
	};

	return store;
}

/**
 * The process-wide ref store: the single registry every adapter call
 * shares when the caller does not inject one. Tests build their own
 * stores; the browser tool layer will pass its own or default here.
 */
export const cdpRefStore = createCdpRefStore();

// ─── Shared constants ─────────────────────────────────────────────────────────

/** Ref shape the snapshot renderer mints: `c1`, `c12`, … (no leading zeros). */
export const CDP_REF_PATTERN = /^c[1-9]\d*$/u;

/** Default wait budget in milliseconds (v1 wait_for / wait tool parity). */
export const CDP_WAIT_DEFAULT_TIMEOUT_MS = 10_000;

/** Maximum accepted wait budget in milliseconds. */
export const CDP_WAIT_MAX_TIMEOUT_MS = 60_000;

/** Interval between ladder/collection polls. */
const CDP_WAIT_POLL_INTERVAL_MS = 500;

// ─── Clock and the poll loop ──────────────────────────────────────────────────

/** Injectable time source for the poll loops; tests fake it, production is wall time. */
export type CdpClock = {
	/** Current time in milliseconds (monotonic enough for deadlines). */
	now(): number;
	/** Wait roughly `ms` milliseconds. */
	sleep(ms: number): Promise<void>;
};

const wallClock: CdpClock = {
	now: () => Date.now(),
	async sleep(ms) {
		await sleep(ms);
	},
};

/** One poll loop outcome: the matched value, or the attempt count when the budget ran out. */
type PollHit<T> = {matched: true; value: T; attempts: number} | {matched: false; attempts: number};

/**
 * Poll `check` until it hits or the budget runs out. Same contract as
 * the tools/waitfor.helpers loop, kept local so src/browser never
 * imports from src/tools: the deadline is checked BEFORE every poll, a
 * poll that started within budget always finishes, and sleeps clamp
 * to the remaining budget.
 */
async function pollUntilDeadline<T>(
	check: () => Promise<T>,
	matches: (value: T) => boolean,
	options: {timeoutMs: number; intervalMs: number; clock: CdpClock},
): Promise<PollHit<T>> {
	const startMs = options.clock.now();
	const deadlineMs = startMs + Math.max(0, options.timeoutMs);
	let attempts = 0;
	while (true) {
		if (options.clock.now() >= deadlineMs) {
			return {matched: false, attempts};
		}

		attempts += 1;
		// eslint-disable-next-line no-await-in-loop
		const value = await check();
		if (matches(value)) {
			return {matched: true, value, attempts};
		}

		const remaining = deadlineMs - options.clock.now();
		if (remaining > 0) {
			// eslint-disable-next-line no-await-in-loop
			await options.clock.sleep(Math.min(options.intervalMs, remaining));
		}
	}
}

// ─── Small helpers ─────────────────────────────────────────────────────────────

/** Is `value` a plain object (not null, not an array)? */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Fail fast when the session is not the command-port shape the adapter needs. */
function assertSessionShape(session: CdpToolSession, tool: string): void {
	if (typeof session !== 'object' || session === null || typeof session.send !== 'function') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `${tool}: session must be a connected CDP session (a CdpSession satisfies this); received ${typeof session === 'object' && session !== null ? 'an object without a send method' : String(typeof session)}.`);
	}
}

/**
 * Wrap a non-CdpError failure as BACKEND_UNAVAILABLE. A CdpError
 * passes through untouched — it is already typed, LLM-facing failure
 * data. Any page-authored text embedded in the reason is sanitised so
 * the wrapper never smuggles untrusted content into an error payload.
 */
function backendUnavailable(error: unknown, action: string): never {
	if (isCdpError(error)) {
		throw error;
	}

	const reason = error instanceof Error ? error.message : String(error);
	// eslint-disable-next-line @typescript-eslint/only-throw-error
	throw toolError('BACKEND_UNAVAILABLE', `Could not ${action}: ${sanitizeCdpUntrusted(reason)}.`, {
		hint: 'The CDP command or the page payload failed on the browser side.',
		suggestedNext: 'Check that the browser and its debug socket are alive, then retry once.',
	});
}

/**
 * Parse a `{ok, …}` JSON envelope an in-page function returned via
 * `Runtime.callFunctionOn`; null when the payload is malformed.
 */
function parseInPageOutcome(value: unknown): {ok: boolean; value?: unknown; error?: unknown} | null {
	if (typeof value !== 'string' || value === '') {
		return null;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return null;
	}

	if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
		return null;
	}

	return parsed as {ok: boolean; value?: unknown; error?: unknown};
}

// ─── Allowed-origin enforcement ───────────────────────────────────────────────

/**
 * The adapter-side origin gate. The session already enforces
 * navigation and raw input; this gate covers the adapter's own page
 * reads and DOM calls, which the session cannot see. An active
 * allowlist plus an origin that is not in it (or cannot be determined)
 * refuses the whole call — fail closed, never silently dropped.
 */
function assertPageOriginAllowed(pageUrl: string | undefined, allowedOrigins: readonly string[] | undefined, context: string): void {
	const list = allowedOrigins ?? allowedOriginsFromEnv();
	if (list === undefined || list.length === 0) {
		return; // No allowlist configured — the default origin policy.
	}

	const origin = originOfUrl(pageUrl);
	if (isOriginAllowed(origin, list)) {
		return;
	}

	if (origin === undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('POLICY_DENIED', `${context} refused: the current page origin cannot be determined and an origin allowlist is active.`, {
			hint: `${ALLOWED_ORIGINS_ENV} is set, so only listed origins may be read or driven.`,
			suggestedNext: 'Navigate to an allowed origin first.',
		});
	}

	// eslint-disable-next-line @typescript-eslint/only-throw-error
	throw toolError('POLICY_DENIED', `${context} refused: the current page origin ${origin} is not in the ${ALLOWED_ORIGINS_ENV} allowlist.`, {
		hint: 'The allowlist is active; only listed origins may be read or driven.',
		suggestedNext: 'Navigate back to an allowed origin, or ask the user to extend the allowlist.',
	});
}

// ─── The page header ──────────────────────────────────────────────────────────

/**
 * The one header expression: title and url in a single round trip. A
 * page exception degrades to empty strings rather than failing the
 * snapshot — the header is cosmetic; origin enforcement only uses
 * `location.href` when it actually parsed.
 */
const PAGE_HEADER_EXPRESSION = '(function(){try{return JSON.stringify({title: document.title, url: location.href});}catch(e){return JSON.stringify({title: \'\', url: \'\'});}})()';

/** A validated page header: sanitised display copies plus the raw url for origin math. */
type PageHeader = {
	title: string;
	url: string;
	rawUrl: string;
};

/** Read and validate the page header in one `Runtime.evaluate`. */
async function readPageHeader(session: CdpToolSession): Promise<PageHeader> {
	let evaluation: CdpEvaluateResult;
	try {
		evaluation = await session.send<CdpEvaluateResult>('Runtime.evaluate', {
			expression: PAGE_HEADER_EXPRESSION,
			returnByValue: true,
			awaitPromise: true,
		});
	} catch (error) {
		backendUnavailable(error, 'read the page title and url');
	}

	if (isRecord(evaluation.exceptionDetails)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', 'Reading the page header failed: the page evaluation threw.', {
			hint: 'The page may be mid-navigation or its context may be gone.',
			suggestedNext: 'Retry once; if it keeps failing, re-attach or snapshot again after the page settles.',
		});
	}

	const value = isRecord(evaluation.result) ? evaluation.result.value : undefined;
	if (typeof value !== 'string' || value === '') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', 'Reading the page header failed: the page returned no payload.');
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', 'Reading the page header failed: the page payload is not valid JSON.');
	}

	if (!isRecord(parsed) || typeof parsed.title !== 'string' || typeof parsed.url !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', 'Reading the page header failed: the page payload is not a {title, url} object.');
	}

	return {
		title: sanitizeCdpUntrusted(parsed.title),
		url: sanitizeCdpUntrusted(parsed.url),
		rawUrl: parsed.url,
	};
}

// ─── Snapshot rows and the listing renderer ───────────────────────────────────

/** One compact, model-facing row of a CDP snapshot. */
export type CdpSnapshotElement = {
	/** Ref within this snapshot: `c1`…`cN`. */
	ref: string;
	/** Sanitised tag name, e.g. 'button'. */
	tag: string;
	/** Sanitised ARIA role, when the element had one. */
	role?: string | undefined;
	/** Sanitised input type, when the element had one. */
	type?: string | undefined;
	/** Sanitised visible text (label-only for redacted fields; '' when none). */
	text: string;
	/** Secret-looking field: the marker, never a value. */
	redacted?: boolean | undefined;
};

/**
 * The compact row of one entry: sanitised once (the CDP flavour —
 * `[cN]` lookalikes neutralised), DOM handles dropped.
 */
function snapshotRow(entry: CdpRefEntry): CdpSnapshotElement {
	const {identity, ref} = entry;
	const row: CdpSnapshotElement = {
		ref,
		tag: sanitizeCdpUntrusted(identity.tag),
		text: sanitizeCdpUntrusted(identity.text),
	};
	if (identity.redacted === true) {
		row.redacted = true;
	}

	if (identity.role !== undefined) {
		row.role = sanitizeCdpUntrusted(identity.role);
	}

	if (identity.type !== undefined) {
		row.type = sanitizeCdpUntrusted(identity.type);
	}

	return row;
}

/** One listing line: `- tag role=… type=… [secret — value redacted] "text" [cN]`. */
function renderElementLine(element: CdpSnapshotElement): string {
	const parts: string[] = [`- ${element.tag}`];
	if (element.role !== undefined) {
		parts.push(`role=${element.role}`);
	}

	if (element.type !== undefined) {
		parts.push(`type=${element.type}`);
	}

	if (element.redacted === true) {
		parts.push('[secret — value redacted]');
	}

	parts.push(`"${element.text}"`);
	parts.push(`[${element.ref}]`);
	return parts.join(' ');
}

/** Human-readable field changes between a matched baseline/current identity pair. */
function identityChangeDetails(previous: CdpElementIdentity, current: CdpElementIdentity): readonly string[] {
	const details: string[] = [];
	if (previous.text !== current.text) {
		details.push(`text "${previous.text}" -> "${current.text}"`);
	}

	if (previous.role !== current.role) {
		details.push(`role ${previous.role ?? '(none)'} -> ${current.role ?? '(none)'}`);
	}

	if (previous.type !== current.type) {
		details.push(`type ${previous.type ?? '(none)'} -> ${current.type ?? '(none)'}`);
	}

	if ((previous.redacted === true) !== (current.redacted === true)) {
		details.push(current.redacted === true ? 'now redacted' : 'no longer redacted');
	}

	return details;
}

/** The three-way outcome of comparing a fresh assignment with a `since` baseline. */
type CdpSnapshotDiff = {
	added: readonly CdpSnapshotElement[];
	removed: readonly {identity: CdpElementIdentity}[];
	changed: readonly {element: CdpSnapshotElement; details: readonly string[]}[];
};

/**
 * Match fresh entries against the baseline greedily by rung — the
 * recorded CSS path first, then tag+text — so two unnamed lookalikes
 * cannot steal each other's pairing (the same discipline as the
 * perception diff). backendNodeId is deliberately excluded: it is a
 * live handle, and a rebuilt DOM hands out new ids for the same
 * element. Matched pairs report field changes; leftovers are added,
 * unconsumed baseline entries removed.
 */
function diffAgainstBaseline(current: readonly CdpRefEntry[], baseline: readonly CdpRefEntry[]): CdpSnapshotDiff {
	type Candidate = {entry: CdpRefEntry; previous: CdpRefEntry | null};
	const candidates: Candidate[] = current.map((entry) => ({entry, previous: null}));
	const slots = baseline.map((entry) => ({entry, consumed: false}));

	for (const candidate of candidates) {
		const {selector} = candidate.entry.identity;
		if (selector === '') {
			continue;
		}

		const slot = slots.find((candidateSlot) => !candidateSlot.consumed && candidateSlot.entry.identity.selector === selector);
		if (slot !== undefined) {
			slot.consumed = true;
			candidate.previous = slot.entry;
		}
	}

	for (const candidate of candidates) {
		if (candidate.previous !== null) {
			continue;
		}

		const {tag, text} = candidate.entry.identity;
		if (text === '') {
			continue;
		}

		const slot = slots.find((candidateSlot) => !candidateSlot.consumed && candidateSlot.entry.identity.tag === tag && candidateSlot.entry.identity.text === text);
		if (slot !== undefined) {
			slot.consumed = true;
			candidate.previous = slot.entry;
		}
	}

	const added = candidates.filter((candidate) => candidate.previous === null).map((candidate) => snapshotRow(candidate.entry));
	const removed = slots.filter((slot) => !slot.consumed).map((slot) => ({identity: slot.entry.identity}));
	const changed: {element: CdpSnapshotElement; details: readonly string[]}[] = [];
	for (const candidate of candidates) {
		if (candidate.previous === null) {
			continue;
		}

		const details = identityChangeDetails(candidate.previous.identity, candidate.entry.identity);
		if (details.length > 0) {
			changed.push({element: snapshotRow(candidate.entry), details});
		}
	}

	return {added, removed, changed};
}

/**
 * The compact listing: a header with the snapshot id, the optional
 * since-diff sections, then one refs-first line per element. The only
 * ASCII `[cN]` tokens in the output are the refs this renderer
 * appended.
 */
function renderSnapshotText(snapshotId: string, header: PageHeader, rows: readonly CdpSnapshotElement[], diff: CdpSnapshotDiff | null): string {
	const lines: string[] = [];
	const title = header.title === '' ? '(no title)' : `"${header.title}"`;
	lines.push(`cdp snapshot ${snapshotId}: ${rows.length} element${rows.length === 1 ? '' : 's'} — ${title} ${header.url}`);

	if (diff !== null) {
		const sections: string[] = [];
		if (diff.added.length > 0) {
			sections.push(`Added (${diff.added.length}):`);
			for (const element of diff.added) {
				sections.push(renderElementLine(element));
			}
		}

		if (diff.removed.length > 0) {
			sections.push(`Removed (${diff.removed.length}):`);
			for (const removed of diff.removed) {
				sections.push(`- ${removed.identity.tag} "${removed.identity.text}" (gone)`);
			}
		}

		if (diff.changed.length > 0) {
			sections.push(`Changed (${diff.changed.length}):`);
			for (const change of diff.changed) {
				sections.push(`${renderElementLine(change.element)} changed: ${change.details.join(', ')}`);
			}
		}

		if (sections.length === 0) {
			sections.push('No elements added, removed or changed since the previous snapshot.');
		}

		lines.push(...sections);
		lines.push('Elements:');
	}

	if (rows.length === 0) {
		lines.push('(no interactive elements found)');
	} else {
		for (const row of rows) {
			lines.push(renderElementLine(row));
		}
	}

	return lines.join('\n');
}

// ─── cdpSnapshot ──────────────────────────────────────────────────────────────

/** Options accepted by {@link cdpSnapshot}. */
export type CdpSnapshotOptions = {
	/** Live CDP session (`CdpSession` satisfies this structurally). */
	session: CdpToolSession;
	/** Ref memory the fresh assignment is recorded into; default: {@link cdpRefStore}. */
	refs?: CdpRefStore | undefined;
	/**
	 * Max interactive elements; default {@link CDP_DEFAULT_MAX_ELEMENTS},
	 * ceiling {@link CDP_HARD_CAP_MAX_ELEMENTS}.
	 */
	maxElements?: number | undefined;
	/** Previous snapshot's `entries`: renders Added/Removed/Changed sections. */
	since?: readonly CdpRefEntry[] | undefined;
	/** Explicit snapshot id; a fresh `cdp-<n>` is minted when omitted. */
	snapshotId?: string | undefined;
	/** Origin allowlist; default: the `COMPUTER_USE_ALLOWED_ORIGINS` env value. */
	allowedOrigins?: readonly string[] | undefined;
};

/** Result of {@link cdpSnapshot}. */
export type CdpSnapshotResult = {
	/** Snapshot id (`cdp-<n>`) — the key the refs resolve against. */
	snapshotId: string;
	/** Sanitised page title ('' when the page has none). */
	title: string;
	/** Sanitised page URL. */
	url: string;
	/** Compact, sanitised rows in document order — the structured payload. */
	elements: readonly CdpSnapshotElement[];
	/** The full recorded ref table — feeds a later `since` diff. */
	entries: readonly CdpRefEntry[];
	/** The compact refs-first listing — the text block the model reads. */
	text: string;
};

/** Fail fast on malformed options, in the INVALID_INPUT voice. */
function validateSnapshotOptions(options: CdpSnapshotOptions): void {
	assertSessionShape(options.session, 'cdpSnapshot');
	if (options.maxElements !== undefined
		&& (!Number.isInteger(options.maxElements) || options.maxElements < 1 || options.maxElements > CDP_HARD_CAP_MAX_ELEMENTS)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `maxElements must be an integer between 1 and ${CDP_HARD_CAP_MAX_ELEMENTS}; received ${JSON.stringify(options.maxElements)}.`);
	}

	if (options.since !== undefined && !Array.isArray(options.since)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'since must be the entries array of a previous cdpSnapshot result when given.');
	}

	if (options.snapshotId !== undefined && (typeof options.snapshotId !== 'string' || options.snapshotId.trim() === '')) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `snapshotId must be a non-empty string when given; received ${JSON.stringify(options.snapshotId)}.`);
	}
}

/**
 * Take one CDP snapshot: read the header, collect the interactive
 * elements, assign `c1..cN`, record the table and render the compact
 * listing. The origin gate runs on the LIVE url before any element is
 * read. Element collection failures (a broken page envelope, a
 * missing DOM root, an evaluation exception) surface as
 * BACKEND_UNAVAILABLE; the allowlist as POLICY_DENIED.
 */
export async function cdpSnapshot(options: CdpSnapshotOptions): Promise<CdpSnapshotResult> {
	validateSnapshotOptions(options);
	const {session} = options;

	const header = await readPageHeader(session);
	assertPageOriginAllowed(header.rawUrl, options.allowedOrigins, 'Taking a CDP snapshot');

	const maxElements = options.maxElements ?? CDP_DEFAULT_MAX_ELEMENTS;
	let identities: readonly CdpElementIdentity[];
	try {
		identities = await collectCdpElements(session, {maxElements});
	} catch (error) {
		backendUnavailable(error, 'collect the page elements');
	}

	const assignment = assignCdpRefs(identities, {
		...(options.snapshotId !== undefined ? {snapshotId: options.snapshotId} : {}),
	});

	const rows = assignment.entries.map((entry) => snapshotRow(entry));
	const diff = options.since !== undefined ? diffAgainstBaseline(assignment.entries, options.since) : null;
	const text = renderSnapshotText(assignment.snapshotId, header, rows, diff);

	// Kayıt her koşulda yapılır: act/wait ref'leri bu tablayla çözer.
	const refs = options.refs ?? cdpRefStore;
	refs.record(assignment);

	return {
		snapshotId: assignment.snapshotId,
		title: header.title,
		url: header.url,
		elements: rows,
		entries: assignment.entries,
		text,
	};
}

// ─── Node handles and in-page functions ────────────────────────────────────────

/** `DOM.resolveNode` for a backendNodeId → RemoteObject id ('' on a miss). */
async function resolveBackendNodeObjectId(session: CdpToolSession, backendNodeId: number): Promise<string> {
	const resolved = await session.send<CdpResolveNodeResult>('DOM.resolveNode', {backendNodeId});
	return isRecord(resolved.object) && typeof resolved.object.objectId === 'string' ? resolved.object.objectId : '';
}

/**
 * Resolve a backendNodeId the ladder JUST proved live to a
 * RemoteObject id. A miss here means the element vanished between the
 * resolve and the act — the world changed, so STALE_REF is the honest
 * code, exactly like a ladder miss.
 */
async function requireObjectId(session: CdpToolSession, backendNodeId: number, ref: string): Promise<string> {
	const objectId = await resolveBackendNodeObjectId(session, backendNodeId);
	if (objectId === '') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('STALE_REF', `Ref ${ref} vanished while acting on it (DOM.resolveNode returned no object for the resolved node).`, {
			hint: 'The page changed between resolving the ref and acting on it.',
			suggestedNext: TAKE_FRESH_CDP_SNAPSHOT_NEXT,
		});
	}

	return objectId;
}

/**
 * Scroll the receiver into view (instant, centered). Clicks and focus
 * both go through it: a box outside the viewport dispatches nothing
 * the page can see.
 */
export const CDP_SCROLL_INTO_VIEW_FN = 'function(){try{this.scrollIntoView({block:\'center\',behavior:\'instant\'});}catch(e){}return true;}';

/**
 * Focus the receiver (after scrolling it into view) and verify the
 * focus landed: pages can refuse focus silently, and typing into
 * whatever happens to be focused would be worse than failing.
 */
export const CDP_FOCUS_FN = 'function(){var el=this;try{el.scrollIntoView({block:\'center\',behavior:\'instant\'});}catch(e){}try{el.focus();return JSON.stringify({ok:document.activeElement===el});}catch(e){return JSON.stringify({ok:false,error:String(e)});}}';

/**
 * Set the receiver's value the React-safe way — the native value
 * setter from the element's own prototype, falling back to a plain
 * assign — then report the readback. Inputs and textareas dispatch
 * input and change; a contenteditable host gets the text and an input
 * event. Anything else refuses: setting a value on a button is a
 * caller bug, not a page state.
 */
export const CDP_SET_VALUE_FN = 'function(value){var el=this;var tag=el.tagName.toLowerCase();var out;try{if(tag===\'input\'||tag===\'textarea\'){var proto=(tag===\'textarea\')?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;var desc=Object.getOwnPropertyDescriptor(proto,\'value\');var applied=false;if(desc&&desc.set){try{desc.set.call(el,value);applied=true;}catch(e){applied=false;}}if(!applied){el.value=value;}el.dispatchEvent(new Event(\'input\',{bubbles:true}));el.dispatchEvent(new Event(\'change\',{bubbles:true}));out=(el.value===null||el.value===undefined)?\'\':String(el.value);}else if(el.isContentEditable){el.textContent=value;el.dispatchEvent(new Event(\'input\',{bubbles:true}));out=(el.textContent===null||el.textContent===undefined)?\'\':String(el.textContent);}else{return JSON.stringify({ok:false,error:\'the element is not an input, textarea or contenteditable host\'});}}catch(e){return JSON.stringify({ok:false,error:String(e)});}return JSON.stringify({ok:true,value:out});}';

/**
 * Re-read an element's current text through the shared extractor
 * (label-only for redacted fields, exactly like the ladder's text
 * verify). Read failures count as empty text — a wait condition, not
 * an error.
 */
async function readNodeText(session: CdpToolSession, backendNodeId: number): Promise<string> {
	try {
		const objectId = await resolveBackendNodeObjectId(session, backendNodeId);
		if (objectId === '') {
			return '';
		}

		const call = await session.send<CdpCallFunctionOnResult>('Runtime.callFunctionOn', {
			objectId,
			functionDeclaration: CDP_VERIFY_TEXT_FN,
			returnByValue: true,
		});
		return isRecord(call.result) && typeof call.result.value === 'string' ? call.result.value : '';
	} catch {
		return ''; // Okuma yoklaması 'bulunamadı' sayılır — bekleme koşulu, hata değil.
	}
}

// ─── Click geometry ───────────────────────────────────────────────────────────

/** A CDP quad (8 finite numbers, four corners) as `DOM.getBoxModel` reports it. */
function isQuad(value: unknown): value is number[] {
	return Array.isArray(value) && value.length === 8 && value.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate));
}

/** Center of a content quad, rounded to whole pixels; null when the quad has no area. */
function quadCenter(quad: number[]): {x: number; y: number} | null {
	const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0, x4 = 0, y4 = 0] = quad;
	const minX = Math.min(x1, x2, x3, x4);
	const maxX = Math.max(x1, x2, x3, x4);
	const minY = Math.min(y1, y2, y3, y4);
	const maxY = Math.max(y1, y2, y3, y4);
	if (maxX - minX <= 0 || maxY - minY <= 0) {
		return null;
	}

	return {x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2)};
}

/** Read the element's content box and return its click center; null when there is no box to click. */
async function elementClickCenter(session: CdpToolSession, backendNodeId: number): Promise<{x: number; y: number} | null> {
	const box = await session.send<{model?: {content?: unknown}}>('DOM.getBoxModel', {backendNodeId});
	const quad = isRecord(box.model) ? box.model.content : undefined;
	if (!isQuad(quad)) {
		return null;
	}

	return quadCenter(quad);
}

// ─── cdpAct ───────────────────────────────────────────────────────────────────

/** Actions {@link cdpAct} can perform on one resolved element. */
export type CdpActAction = 'click' | 'type' | 'set_value' | 'focus' | 'wait';

const CDP_ACT_ACTIONS: ReadonlySet<string> = new Set(['click', 'type', 'set_value', 'focus', 'wait']);

/** Options accepted by {@link cdpAct}. */
export type CdpActOptions = {
	/** Live CDP session (`CdpSession` satisfies this structurally). */
	session: CdpToolSession;
	/** Ref memory the ref resolves through; default: {@link cdpRefStore}. */
	refs?: CdpRefStore | undefined;
	/** Target ref, e.g. 'c3' — resolved against the store's latest snapshot. */
	ref: string;
	/** What to do with the element. */
	action: CdpActAction;
	/**
	 * type: the text to type into the focused element (the keyboard
	 * path — it appends; use set_value to replace). set_value: the
	 * value to set ('' clears). wait: the case-insensitive substring
	 * to await in the element text.
	 */
	value?: string | undefined;
	/**
	 * wait only: poll budget in milliseconds (default
	 * {@link CDP_WAIT_DEFAULT_TIMEOUT_MS}); rejected for the instant
	 * actions.
	 */
	timeout_ms?: number | undefined;
	/** Origin allowlist; default: the `COMPUTER_USE_ALLOWED_ORIGINS` env value. */
	allowedOrigins?: readonly string[] | undefined;
	/** Injectable poll clock for the wait action (tests). */
	clock?: CdpClock | undefined;
};

/** Result of {@link cdpAct}. */
export type CdpActResult = {
	ok: true;
	action: CdpActAction;
	ref: string;
	/** The snapshot the ref was resolved against. */
	snapshot_id: string;
	/**
	 * Which re-match rung re-found the element (absent when a wait
	 * action never found it).
	 */
	matched_by?: CdpMatchKind;
	/** click: the dispatched coordinates. */
	detail?: string;
	/** set_value: the verified readback (never echoed for redacted fields). */
	value?: string;
	/** wait only: whether the awaited state was reached. */
	found?: boolean;
	/** wait with a value: the element text the condition matched on (sanitised). */
	matched_text?: string;
	/** wait only: poll attempts made. */
	attempts?: number;
	/** wait only, found:false: the why, phrased for the model. */
	hint?: string;
};

/** One validated act request, narrowed per action. */
type ValidatedAct =
	| {action: 'click'; ref: string; value: undefined; timeoutMs: undefined}
	| {action: 'type'; ref: string; value: string; timeoutMs: undefined}
	| {action: 'set_value'; ref: string; value: string; timeoutMs: undefined}
	| {action: 'focus'; ref: string; value: undefined; timeoutMs: undefined}
	| {action: 'wait'; ref: string; value: string | undefined; timeoutMs: number};

/** Fail fast on malformed options, in the INVALID_INPUT voice; returns the narrowed request. */
function validateActOptions(options: CdpActOptions): ValidatedAct {
	assertSessionShape(options.session, 'cdpAct');
	const {ref, action, value, timeout_ms} = options;
	if (typeof ref !== 'string' || !CDP_REF_PATTERN.test(ref)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `ref must be a CDP element ref like "c3"; received ${JSON.stringify(ref)}.`, {hint: 'Copy the [cN] token from a cdpSnapshot element line.'});
	}

	if (typeof action !== 'string' || !CDP_ACT_ACTIONS.has(action)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `action must be one of click, type, set_value, focus, wait; received ${JSON.stringify(action)}.`);
	}

	if (value !== undefined && typeof value !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'value must be a string when given.');
	}

	if (timeout_ms !== undefined && (!Number.isInteger(timeout_ms) || timeout_ms < 0 || timeout_ms > CDP_WAIT_MAX_TIMEOUT_MS)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `timeout_ms must be an integer between 0 and ${CDP_WAIT_MAX_TIMEOUT_MS} when given; received ${JSON.stringify(timeout_ms)}.`);
	}

	if (action !== 'wait' && timeout_ms !== undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `timeout_ms pairs with action "wait" only; action "${action}" is instant.`);
	}

	switch (action) {
		case 'click':
		case 'focus': {
			if (value !== undefined) {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('INVALID_INPUT', `The "${action}" action takes no value.`);
			}

			return {
				action, ref, value: undefined, timeoutMs: undefined,
			};
		}

		case 'type': {
			if (typeof value !== 'string') {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('INVALID_INPUT', 'The "type" action requires a value string (an empty string is allowed — it only focuses).');
			}

			return {
				action, ref, value, timeoutMs: undefined,
			};
		}

		case 'set_value': {
			if (typeof value !== 'string') {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('INVALID_INPUT', 'The "set_value" action requires a value string (an empty string clears the field).');
			}

			return {
				action, ref, value, timeoutMs: undefined,
			};
		}

		case 'wait': {
			return {
				action, ref, value, timeoutMs: timeout_ms ?? CDP_WAIT_DEFAULT_TIMEOUT_MS,
			};
		}
	}
}

/** Focus the element in-page and verify focus landed; refuse otherwise. */
async function focusViaNode(session: CdpToolSession, backendNodeId: number, ref: string): Promise<void> {
	const objectId = await requireObjectId(session, backendNodeId, ref);
	const call = await session.send<CdpCallFunctionOnResult>('Runtime.callFunctionOn', {
		objectId,
		functionDeclaration: CDP_FOCUS_FN,
		returnByValue: true,
	});

	const outcome = parseInPageOutcome(isRecord(call.result) ? call.result.value : undefined);
	if (outcome === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INTERNAL', 'The focus verification response was malformed.');
	}

	if (!outcome.ok) {
		const reason = typeof outcome.error === 'string' && outcome.error !== ''
			? ` Page error: ${sanitizeCdpUntrusted(outcome.error)}.`
			: '';
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `The page refused the focus change on ref ${ref}.${reason}`, {
			hint: 'The element or the page may be inert; clicking it first usually helps.',
			suggestedNext: 'Try action "click" on the element first, or take a fresh snapshot.',
		});
	}
}

/**
 * Set the value in-page. The readback is the contract — an element
 * that coerces, refuses or drops the value fails the action; an
 * unverified value must never report success (the same discipline as
 * the desktop act tool's set_value).
 */
async function setValueOnNode(session: CdpToolSession, backendNodeId: number, ref: string, requested: string): Promise<string> {
	const objectId = await requireObjectId(session, backendNodeId, ref);
	const call = await session.send<CdpCallFunctionOnResult>('Runtime.callFunctionOn', {
		objectId,
		functionDeclaration: CDP_SET_VALUE_FN,
		arguments: [{value: requested}],
		returnByValue: true,
	});

	const outcome = parseInPageOutcome(isRecord(call.result) ? call.result.value : undefined);
	if (outcome === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INTERNAL', 'The set-value response was malformed.');
	}

	if (!outcome.ok) {
		const reason = typeof outcome.error === 'string' && outcome.error !== ''
			? ` ${sanitizeCdpUntrusted(outcome.error)}.`
			: ' an unknown page error.';
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `The element refused the value:${reason}`, {
			hint: 'Not every element takes a programmatic value; try action "type" (the keyboard path) instead.',
		});
	}

	if (typeof outcome.value !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INTERNAL', 'The set-value response carried no readback.');
	}

	if (outcome.value !== requested) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `The element did not accept the value: requested ${JSON.stringify(requested)}, but it now reports ${JSON.stringify(outcome.value)}.`, {
			hint: 'The element may coerce or refuse programmatic value setting; try action "type".',
		});
	}

	return outcome.value;
}

/** One wait-action poll: re-resolve the ref, then (with a needle) read its current text. */
async function pollElementState(session: CdpToolSession, refs: CdpRefStore, ref: string, allowedOrigins: readonly string[] | undefined, needle: string | undefined): Promise<{found: boolean; matchedBy: CdpMatchKind | undefined; text: string | undefined}> {
	// Köken kapısı yoklama başına: sayfa beklerken izin listesi
	// dışına kayabilir ve okuma o zaman da reddedilmeli.
	assertPageOriginAllowed(session.currentUrl, allowedOrigins, `Waiting on ref ${ref}`);
	const resolved = await refs.resolveRef(session, undefined, ref);
	if (!resolved.ok) {
		return {found: false, matchedBy: undefined, text: undefined};
	}

	if (needle === undefined) {
		return {found: true, matchedBy: resolved.matchedBy, text: undefined};
	}

	const text = await readNodeText(session, resolved.backendNodeId);
	return {found: text.toLowerCase().includes(needle), matchedBy: resolved.matchedBy, text};
}

/**
 * Drive one element by its CDP ref. The ref resolves against the
 * LATEST recorded snapshot through the ladder backendNodeId →
 * selector → text; a stale or ambiguous ref throws the frozen
 * STALE_REF shape with the registry's suggestedNext — except for the
 * 'wait' action, where an element that has not appeared yet is the
 * thing being awaited, so it polls instead of failing. The origin
 * gate runs before anything touches the page; the session's own
 * dialog and origin enforcement additionally guards every dispatched
 * Input event.
 */
export async function cdpAct(options: CdpActOptions): Promise<CdpActResult> {
	const act = validateActOptions(options);
	const {session} = options;
	const refs = options.refs ?? cdpRefStore;

	// Oturum kendi Input yardımcılarında kökeni yeniden denetler; burada
	// DOM yollarını (focus, set_value, bekleme okumaları) kapatıyoruz.
	assertPageOriginAllowed(session.currentUrl, options.allowedOrigins, `Acting on ref ${act.ref} (${act.action})`);

	// Boş mağaza asla ok döndürmez; null yalnızca bozuk bir sahte ile olur.
	const snapshotId = refs.latestSnapshotId ?? '(no snapshot)';

	// 'wait' bir yoklama döngüsüdür: öğe henüz yoksa bu bir cevaptır
	// (found:false), hata değil — çözüm her yoklamada yinelenir.
	if (act.action === 'wait') {
		const needle = act.value !== undefined ? act.value.toLowerCase() : undefined;
		const poll = await pollUntilDeadline(
			async () => pollElementState(session, refs, act.ref, options.allowedOrigins, needle),
			(state) => state.found,
			{timeoutMs: act.timeoutMs, intervalMs: CDP_WAIT_POLL_INTERVAL_MS, clock: options.clock ?? wallClock},
		);

		const result: CdpActResult = {
			ok: true,
			action: 'wait',
			ref: act.ref,
			snapshot_id: snapshotId,
			found: poll.matched,
			attempts: poll.attempts,
		};
		if (poll.matched) {
			if (poll.value.matchedBy !== undefined) {
				result.matched_by = poll.value.matchedBy;
			}

			if (poll.value.text !== undefined) {
				result.matched_text = sanitizeCdpUntrusted(poll.value.text);
			}
		} else {
			result.hint = act.value !== undefined
				? `Ref ${act.ref} did not show text containing ${JSON.stringify(act.value)} within ${act.timeoutMs} ms. Take a fresh CDP snapshot to see what changed, or raise timeout_ms.`
				: `Ref ${act.ref} did not re-match a live element within ${act.timeoutMs} ms. Take a fresh CDP snapshot to see what changed, or raise timeout_ms.`;
		}

		return result;
	}

	const resolved = await refs.resolveRef(session, undefined, act.ref);
	if (!resolved.ok) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('STALE_REF', resolved.message, {hint: resolved.hint, suggestedNext: resolved.suggestedNext});
	}

	const {backendNodeId, matchedBy, identity} = resolved;
	const result: CdpActResult = {
		ok: true,
		action: act.action,
		ref: act.ref,
		snapshot_id: snapshotId,
		matched_by: matchedBy,
	};

	switch (act.action) {
		case 'click': {
			// Önce görünüm al: görünüm dışı kutu sayfaya hiçbir şey düşürmez.
			const scrollObjectId = await requireObjectId(session, backendNodeId, act.ref);
			await session.send<CdpCallFunctionOnResult>('Runtime.callFunctionOn', {
				objectId: scrollObjectId,
				functionDeclaration: CDP_SCROLL_INTO_VIEW_FN,
				returnByValue: true,
			});

			const center = await elementClickCenter(session, backendNodeId);
			if (center === null) {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('INVALID_INPUT', `Ref ${act.ref} (${identity.tag}) has no on-screen box to click — the element is hidden or zero-size.`, {
					hint: 'The element may live in a collapsed container or be clipped away.',
					suggestedNext: 'Try action "focus", or take a fresh snapshot and pick a visible element.',
				});
			}

			await session.click(center.x, center.y);
			result.detail = `clicked (${center.x}, ${center.y})`;
			break;
		}

		case 'type': {
			await focusViaNode(session, backendNodeId, act.ref);
			await session.typeText(act.value);
			result.value = act.value;
			break;
		}

		case 'set_value': {
			const readback = await setValueOnNode(session, backendNodeId, act.ref, act.value);
			if (identity.redacted === true) {
				// Gizli alan: doğrulama yapıldı, ama değer asla yankılanmaz.
				result.detail = 'value set on a secret field — readback verified, not echoed';
			} else {
				result.value = readback;
			}

			break;
		}

		case 'focus': {
			await focusViaNode(session, backendNodeId, act.ref);
			break;
		}
	}

	return result;
}

// ─── cdpWait ──────────────────────────────────────────────────────────────────

/** Conditions {@link cdpWait} can await. */
export type CdpWaitCondition = 'ref' | 'name';

const CDP_WAIT_CONDITIONS: ReadonlySet<string> = new Set(['ref', 'name']);

/** Options accepted by {@link cdpWait}. */
export type CdpWaitOptions = {
	/** Live CDP session (`CdpSession` satisfies this structurally). */
	session: CdpToolSession;
	/** Ref memory the ref condition resolves through; default: {@link cdpRefStore}. */
	refs?: CdpRefStore | undefined;
	/** 'ref' = wait until a recorded ref re-matches the live page; 'name' = wait until an element text contains value. */
	condition: CdpWaitCondition;
	/** ref: the ref like 'c3'. name: the case-insensitive text substring. */
	value?: string | undefined;
	/** Wait budget in milliseconds; default {@link CDP_WAIT_DEFAULT_TIMEOUT_MS}. */
	timeout_ms?: number | undefined;
	/** Origin allowlist; default: the `COMPUTER_USE_ALLOWED_ORIGINS` env value. */
	allowedOrigins?: readonly string[] | undefined;
	/** Injectable poll clock (tests). */
	clock?: CdpClock | undefined;
};

/** Result of {@link cdpWait}: found:false is an answer, never an error. */
export type CdpWaitResult = {
	/** Whether the condition held within the budget. */
	found: boolean;
	/** Poll attempts made. */
	attempts: number;
	/** ref condition, found: the ladder rung that re-found the element. */
	matched_by?: CdpMatchKind;
	/** name condition, found: the element text that matched. */
	matched?: string;
	/** found:false: the why, phrased for the model. */
	hint?: string;
};

/** One validated wait request, narrowed per condition. */
type ValidatedWait =
	| {condition: 'ref'; value: string; timeoutMs: number}
	| {condition: 'name'; value: string; timeoutMs: number};

/** Fail fast on malformed options, in the INVALID_INPUT voice; returns the narrowed request. */
function validateWaitOptions(options: CdpWaitOptions): ValidatedWait {
	assertSessionShape(options.session, 'cdpWait');
	const {condition, value, timeout_ms} = options;
	if (typeof condition !== 'string' || !CDP_WAIT_CONDITIONS.has(condition)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `condition must be "ref" or "name"; received ${JSON.stringify(condition)}.`);
	}

	if (value !== undefined && typeof value !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'value must be a string when given.');
	}

	if (timeout_ms !== undefined && (!Number.isInteger(timeout_ms) || timeout_ms < 0 || timeout_ms > CDP_WAIT_MAX_TIMEOUT_MS)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `timeout_ms must be an integer between 0 and ${CDP_WAIT_MAX_TIMEOUT_MS} when given; received ${JSON.stringify(timeout_ms)}.`);
	}

	const timeoutMs = timeout_ms ?? CDP_WAIT_DEFAULT_TIMEOUT_MS;
	if (condition === 'ref') {
		if (typeof value !== 'string' || !CDP_REF_PATTERN.test(value)) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('INVALID_INPUT', `The "ref" condition requires a CDP ref like "c3"; received ${JSON.stringify(value)}.`, {hint: 'Copy the [cN] token from a cdpSnapshot element line.'});
		}

		return {condition, value, timeoutMs};
	}

	if (typeof value !== 'string' || value === '') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'The "name" condition requires a non-empty value string.');
	}

	return {condition, value, timeoutMs};
}

/**
 * Wait until a CDP condition holds. 'ref' polls the re-match ladder
 * until the recorded ref re-finds a live element; 'name' polls fresh
 * collections until some element text contains the value
 * (case-insensitive). found:false is an answer with a hint — a stale
 * ref is simply not-found here; backend failures (a broken page
 * envelope, a dead session surfaced by the collector) are typed
 * BACKEND_UNAVAILABLE errors, and the allowlist rejects with
 * POLICY_DENIED before any page read.
 */
export async function cdpWait(options: CdpWaitOptions): Promise<CdpWaitResult> {
	const wait = validateWaitOptions(options);
	const {session} = options;
	const refs = options.refs ?? cdpRefStore;
	const clock = options.clock ?? wallClock;
	const pollOptions = {timeoutMs: wait.timeoutMs, intervalMs: CDP_WAIT_POLL_INTERVAL_MS, clock};

	if (wait.condition === 'ref') {
		const poll = await pollUntilDeadline(
			async (): Promise<{found: boolean; matchedBy: CdpMatchKind | undefined}> => {
				assertPageOriginAllowed(session.currentUrl, options.allowedOrigins, `Waiting on ref ${wait.value}`);
				const resolved = await refs.resolveRef(session, undefined, wait.value);
				return resolved.ok ? {found: true, matchedBy: resolved.matchedBy} : {found: false, matchedBy: undefined};
			},
			(state) => state.found,
			pollOptions,
		);

		if (poll.matched) {
			return {
				found: true,
				attempts: poll.attempts,
				...(poll.value.matchedBy !== undefined ? {matched_by: poll.value.matchedBy} : {}),
			};
		}

		return {
			found: false,
			attempts: poll.attempts,
			hint: `Ref ${wait.value} (latest snapshot) did not re-match any live element within ${wait.timeoutMs} ms. Take a fresh CDP snapshot to see what changed, or raise timeout_ms.`,
		};
	}

	// condition === 'name': her yoklamada taze toplama, metin araması.
	const needle = wait.value.toLowerCase();
	const poll = await pollUntilDeadline(
		async (): Promise<{found: boolean; matched: string | undefined}> => {
			assertPageOriginAllowed(session.currentUrl, options.allowedOrigins, 'Waiting for an element text');
			let identities: readonly CdpElementIdentity[];
			try {
				identities = await collectCdpElements(session, {maxElements: CDP_HARD_CAP_MAX_ELEMENTS});
			} catch (error) {
				backendUnavailable(error, 'collect the page elements while waiting');
			}

			const hit = identities.find((identity) => identity.text.toLowerCase().includes(needle));
			return {found: hit !== undefined, matched: hit?.text};
		},
		(state) => state.found,
		pollOptions,
	);

	if (poll.matched) {
		return {
			found: true,
			attempts: poll.attempts,
			...(poll.value.matched !== undefined ? {matched: sanitizeCdpUntrusted(poll.value.matched)} : {}),
		};
	}

	return {
		found: false,
		attempts: poll.attempts,
		hint: `No element text containing ${JSON.stringify(wait.value)} appeared within ${wait.timeoutMs} ms. Take a fresh CDP snapshot to see the current state, or raise timeout_ms.`,
	};
}

// ─── The shared CDP session (lazy, single-flight) ──────────────────────────────

/** Default CDP debug port when COMPUTER_USE_CDP_PORT is unset or unusable. */
export const DEFAULT_CDP_PORT = 9222;

/** Highest port a debug endpoint can sit on. */
const MAX_CDP_PORT = 65_535;

/** Launch guidance attached to every discovery/connect failure. */
const CDP_LAUNCH_HINT
	= 'Launch a CDP-enabled browser first, e.g. chrome or msedge with '
		+ '--remote-debugging-port=9222 (and a separate --user-data-dir when an everyday Chrome is already running), then retry.';

/**
 * The debug port for the shared session: `COMPUTER_USE_CDP_PORT` when it
 * parses as an integer in 1-65535, otherwise the default 9222 — the same
 * fallback the legacy env layer applies: an invalid value defaults rather
 * than breaking the discovery URL.
 */
function cdpPortFromEnv(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.COMPUTER_USE_CDP_PORT;
	if (raw === undefined || raw.trim() === '') {
		return DEFAULT_CDP_PORT;
	}

	const port = Number(raw.trim());
	return Number.isInteger(port) && port >= 1 && port <= MAX_CDP_PORT ? port : DEFAULT_CDP_PORT;
}

/**
 * Discover the first page target's webSocketDebuggerUrl over
 * `GET /json/list`. Every failure mode — socket unreachable, HTTP
 * error, a non-JSON body, no page target — is a CdpError CONNECT_FAILED
 * carrying launch guidance, so the tool layer maps one uniform
 * BACKEND_UNAVAILABLE instead of a raw transport error.
 */
async function discoverFirstPageWsUrl(port: number): Promise<string> {
	const endpoint = `http://127.0.0.1:${port}/json/list`;
	let response: Response;
	try {
		response = await fetch(endpoint, {signal: AbortSignal.timeout(DEFAULT_CONNECT_TIMEOUT_MS)});
	} catch (error) {
		throw new CdpError('CONNECT_FAILED', `Could not reach the browser debug endpoint ${endpoint}: ${error instanceof Error ? error.message : String(error)}.`, {suggestedNext: CDP_LAUNCH_HINT});
	}

	if (!response.ok) {
		throw new CdpError('CONNECT_FAILED', `The browser debug endpoint ${endpoint} answered HTTP ${response.status}.`, {suggestedNext: CDP_LAUNCH_HINT});
	}

	let listings: unknown;
	try {
		listings = await response.json();
	} catch {
		throw new CdpError('CONNECT_FAILED', `The browser debug endpoint ${endpoint} returned a body that is not JSON.`, {suggestedNext: CDP_LAUNCH_HINT});
	}

	if (!Array.isArray(listings)) {
		throw new CdpError('CONNECT_FAILED', `The browser debug endpoint ${endpoint} returned a non-array target listing.`, {suggestedNext: CDP_LAUNCH_HINT});
	}

	for (const listing of listings) {
		if (!isRecord(listing) || listing.type !== 'page') {
			continue;
		}

		const wsUrl = listing.webSocketDebuggerUrl;
		if (typeof wsUrl === 'string' && wsUrl !== '') {
			return wsUrl;
		}
	}

	throw new CdpError('CONNECT_FAILED', 'No open page target was found on the browser debug endpoint. Open a tab in the CDP-enabled browser first.', {suggestedNext: 'Open or focus a page in the CDP-enabled browser, then retry.'});
}

/** The process-wide CDP session; null until the first tool call. No I/O happens at import. */
let sharedCdpSession: CdpSession | null = null;

/** The in-flight attach; concurrent callers share it instead of racing a second connect. */
let sharedCdpSessionPromise: Promise<CdpSession> | null = null;

/**
 * Attach the shared session: resume a dropped one when possible, else
 * discover the first page target and connect fresh. A session that
 * cannot resume (the browser restarted, so its target id is gone) is
 * closed and replaced within the same call — a resume failure is never
 * the final answer while a fresh discovery might still succeed.
 */
async function attachSharedCdpSession(): Promise<CdpSession> {
	const existing = sharedCdpSession;
	if (existing !== null && existing.status !== 'closed') {
		try {
			await existing.resume();
			return existing;
		} catch {
			// Yeniden bağlanılamadı: hedef gitmiştir (tarayıcı yeniden
			// başladı); eski oturumu kapat, aynı çağrıda taze keşifle devam.
			existing.close();
			if (sharedCdpSession === existing) {
				sharedCdpSession = null;
			}
		}
	}

	const wsUrl = await discoverFirstPageWsUrl(cdpPortFromEnv());
	const allowedOrigins = allowedOriginsFromEnv();
	const session = await CdpSession.connect({
		wsUrl,
		...(allowedOrigins !== undefined ? {allowedOrigins} : {}),
	});
	sharedCdpSession = session;
	return session;
}

/**
 * The process-wide CDP session: attach on first call, reuse the
 * connected one afterwards, resume a dropped one, replace a closed one.
 * Single-flight — concurrent callers share one in-flight attach — and a
 * failed attach clears the in-flight promise, so the NEXT call retries
 * instead of caching the rejection. Rejects with a CdpError on failure.
 */
export async function getSharedCdpSession(): Promise<CdpSession> {
	const existing = sharedCdpSession;
	if (existing !== null && existing.status === 'connected') {
		return existing;
	}

	if (sharedCdpSessionPromise === null) {
		sharedCdpSessionPromise = attachSharedCdpSession().finally(() => {
			sharedCdpSessionPromise = null;
		});
	}

	return sharedCdpSessionPromise;
}

/** The shared session's observable state — a pure read, never connects. */
export type SharedCdpStatus =
	| {state: 'idle'}
	| {
		state: CdpSessionStatus;
		/** The target's webSocketDebuggerUrl the session is attached to. */
		target: string;
		/** Last known page URL (undefined until the first probe/navigation). */
		currentUrl: string | undefined;
		/** Whether a JavaScript dialog is currently open on the page. */
		dialogOpen: boolean;
	};

/**
 * Report the shared CDP session without connecting: {state:'idle'}
 * before the first use, otherwise the session's lifecycle state, its
 * target, the last known page URL and whether a JavaScript dialog is
 * open. Pure and synchronous — safe for status surfaces at any time.
 */
export function sharedCdpStatus(): SharedCdpStatus {
	const session = sharedCdpSession;
	if (session === null) {
		return {state: 'idle'};
	}

	return {
		state: session.status,
		target: session.targetWebSocketUrl,
		currentUrl: session.currentUrl,
		dialogOpen: session.pendingDialog !== null,
	};
}

// ─── Registration seam: registerCdpTools ───────────────────────────────────────

/**
 * Map a seam-layer failure to the thrown-ToolError voice: adapter
 * ToolErrors (INVALID_INPUT, STALE_REF, POLICY_DENIED, …) pass through
 * untouched — frozen shapes the registration wrapper already knows; a
 * CdpError becomes BACKEND_UNAVAILABLE carrying the session's own
 * LLM-facing message and guidance (the adapter contract above lets
 * CdpErrors propagate typed — this is where they become ToolErrors);
 * anything else rethrows for the wrapper's fixed INTERNAL copy. The
 * mirror of the adapters' {@link backendUnavailable}, from the other
 * side of the boundary.
 */
function cdpFailureToToolError(error: unknown, context: string): never {
	if (isToolError(error)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw error;
	}

	if (isCdpError(error)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', `${context} failed: ${sanitizeCdpUntrusted(error.message)}.`, {
			...(error.hint !== undefined ? {hint: error.hint} : {}),
			...(error.suggestedNext !== undefined ? {suggestedNext: error.suggestedNext} : {}),
		});
	}

	throw error;
}

/** Options accepted by {@link registerCdpTools}. */
export type CdpToolRegistrationOptions = {
	/**
	 * A live session every call uses directly (tests, or a registration
	 * owner that manages its own connection). Takes precedence over
	 * {@link CdpToolRegistrationOptions.getSession}.
	 */
	session?: CdpToolSession | undefined;
	/** Async session provider; default: the lazy {@link getSharedCdpSession}. */
	getSession?: (() => Promise<CdpToolSession>) | undefined;
	/** Ref memory the tools resolve through; default: {@link cdpRefStore}. */
	refs?: CdpRefStore | undefined;
};

/**
 * Register the CDP tool trio on an MCP server — the WS8.3 seam, with
 * the same contract as registerWait / registerWorkflowTools: NOT wired
 * into registerAll; a registration owner that owns the catalog calls
 * this directly. The three entries already live in the tool catalog;
 * titles, descriptions and annotations below repeat it verbatim so the
 * seam never drifts from the published copy. Handlers guard through
 * assertActionAllowed (cdp_act passes its action so the per-action
 * tiers apply), audit allowed calls, map a CdpError to
 * BACKEND_UNAVAILABLE through {@link cdpFailureToToolError}, and fence
 * every page-authored payload — the cdp_snapshot listing through
 * {@link fenceUntrusted}, the cdp_act / cdp_wait results through
 * {@link fencedJsonResult} (the adapters already sanitise every
 * untrusted field those results carry).
 */
export function registerCdpTools(server: McpServer, options: CdpToolRegistrationOptions = {}): void {
	const {session} = options;
	const refs = options.refs ?? cdpRefStore;
	const getSession: () => Promise<CdpToolSession> = session !== undefined
		? async () => session
		: options.getSession ?? getSharedCdpSession;

	// ── cdp_snapshot ──────────────────────────────────────────────────────────
	server.registerTool(
		'cdp_snapshot',
		{
			title: 'CDP Snapshot',
			description: 'Capture a compact, ref-addressable snapshot of the current page through a persistent CDP session: indexed interactive elements, a stable snapshot_id and sanitised untrusted DOM text. Use the refs with cdp_act and cdp_wait. Windows-only; requires a CDP-enabled Chrome/Edge browser.',
			inputSchema: z.object({
				max_elements: z
					.number()
					.int()
					.min(1)
					.max(CDP_HARD_CAP_MAX_ELEMENTS)
					.optional()
					.describe(`Max interactive elements to return (default ${CDP_DEFAULT_MAX_ELEMENTS}, cap ${CDP_HARD_CAP_MAX_ELEMENTS})`),
			}).strict(),
			annotations: {
				readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: true,
			},
		},
		async (args) => {
			const {max_elements} = args as {max_elements?: number};
			assertActionAllowed('cdp_snapshot');
			try {
				const result = await cdpSnapshot({
					session: await getSession(),
					refs,
					...(max_elements !== undefined ? {maxElements: max_elements} : {}),
				});

				auditLog({tool: 'cdp_snapshot', outcome: 'allowed', detail: result.url});
				// Sayfa metni fence içinde döner; structuredContent kopyası
				// adapter'in zaten sanitise ettiği alanları taşır (entries
				// bilinçli olarak dışlanır — ham DOM tutamaçları ve sanitise
				// edilmemiş metin içerirler).
				return {
					content: [{type: 'text' as const, text: fenceUntrusted(result.text, 'cdp_snapshot')}],
					structuredContent: {
						snapshotId: result.snapshotId,
						title: result.title,
						url: result.url,
						elements: [...result.elements],
					},
				};
			} catch (error) {
				cdpFailureToToolError(error, 'Taking a CDP snapshot');
			}
		},
	);

	// ── cdp_act ───────────────────────────────────────────────────────────────
	server.registerTool(
		'cdp_act',
		{
			title: 'CDP Act',
			description: 'Drive one CDP element by its cdp_snapshot ref: click, type, set_value or focus, or wait for a condition. The ref is re-verified against the live page before anything runs — a stale ref returns STALE_REF, so take a fresh cdp_snapshot and re-select. Windows-only; requires a CDP-enabled Chrome/Edge browser.',
			inputSchema: z.object({
				ref: z.string()
					.regex(CDP_REF_PATTERN)
					.describe('Element ref from the last cdp_snapshot, e.g. "c3".'),
				action: z.enum(['click', 'type', 'set_value', 'focus', 'wait'])
					.describe('click = real mouse event at the element centre; type = focus then type (appends); set_value = replace the value and verify the readback; focus = in-page focus; wait = poll the element until it re-matches (and, with value, until its text contains value).'),
				value: z.string()
					.optional()
					.describe('type: the text to type; set_value: the replacement value ("" clears); wait: the case-insensitive substring to await in the element text.'),
				timeout_ms: z.number()
					.int()
					.min(0)
					.max(CDP_WAIT_MAX_TIMEOUT_MS)
					.optional()
					.describe(`Wait budget in milliseconds for action "wait" only (default ${CDP_WAIT_DEFAULT_TIMEOUT_MS}).`),
			}).strict(),
			annotations: {
				readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: true,
			},
		},
		async (args) => {
			const {ref, action, value, timeout_ms} = args as {ref: string; action: CdpActAction; value?: string; timeout_ms?: number};
			assertActionAllowed('cdp_act', action);
			try {
				const result = await cdpAct({
					session: await getSession(),
					refs,
					ref,
					action,
					...(value !== undefined ? {value} : {}),
					...(timeout_ms !== undefined ? {timeout_ms} : {}),
				});

				// Girilen metin denetim kaydına asla yazılmaz — parola olabilir.
				auditLog({
					tool: 'cdp_act', action, outcome: 'allowed', detail: `ref=${ref}`,
				});
				return fencedJsonResult(result, 'cdp_act');
			} catch (error) {
				cdpFailureToToolError(error, `Acting on ref ${ref} (${action})`);
			}
		},
	);

	// ── cdp_wait ──────────────────────────────────────────────────────────────
	server.registerTool(
		'cdp_wait',
		{
			title: 'CDP Wait',
			description: 'Wait until a CDP page condition holds — cheaper and more reliable than sleeping between cdp_act calls. Returns {found, snapshot_id? when found via a ref, hint? when not found}; a stale or unknown ref is not an error, just found:false — take a fresh cdp_snapshot. Windows-only; requires a CDP-enabled Chrome/Edge browser.',
			inputSchema: z.object({
				condition: z.enum(['ref', 'name'])
					.describe('ref = wait until a recorded ref from the last cdp_snapshot re-matches a live element; name = wait until some element text contains value (case-insensitive).'),
				value: z.string()
					.optional()
					.describe('ref: the ref like "c3"; name: the case-insensitive text substring to await.'),
				timeout_ms: z.number()
					.int()
					.min(0)
					.max(CDP_WAIT_MAX_TIMEOUT_MS)
					.optional()
					.describe(`Wait budget in milliseconds (default ${CDP_WAIT_DEFAULT_TIMEOUT_MS}).`),
			}).strict(),
			annotations: {
				readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: true,
			},
		},
		async (args) => {
			const {condition, value, timeout_ms} = args as {condition: CdpWaitCondition; value?: string; timeout_ms?: number};
			assertActionAllowed('cdp_wait', condition);
			try {
				const result = await cdpWait({
					session: await getSession(),
					refs,
					condition,
					...(value !== undefined ? {value} : {}),
					...(timeout_ms !== undefined ? {timeout_ms} : {}),
				});

				auditLog({
					tool: 'cdp_wait', action: condition, outcome: 'allowed', detail: value,
				});
				// Katalog, ref koşuluyla bulununca snapshot_id sözü verir;
				// adapter bu alanı taşımaz, seam ekler — ref koşulu her
				// zaman en son kayıtlı anlık görüntüye çözülür.
				const refSnapshotId = condition === 'ref' && result.found ? refs.latestSnapshotId : null;
				return fencedJsonResult({
					found: result.found,
					attempts: result.attempts,
					...(refSnapshotId !== null ? {snapshot_id: refSnapshotId} : {}),
					...(result.matched_by !== undefined ? {matched_by: result.matched_by} : {}),
					...(result.matched !== undefined ? {matched: result.matched} : {}),
					...(result.hint !== undefined ? {hint: result.hint} : {}),
				}, 'cdp_wait');
			} catch (error) {
				cdpFailureToToolError(error, `Waiting on the CDP ${condition} condition`);
			}
		},
	);
}
