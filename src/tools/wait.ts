/**
 * The `wait` tool (M5b): wait until a UI condition holds.
 *
 * Three conditions, two mechanisms:
 *
 * - `name` — the sidecar's server-side `uia.waitFor` does the waiting in
 *   one round trip: the whole budget is handed over, so a punctual match
 *   costs a single call instead of a poll per interval.
 * - `value` — the sidecar's waitFor matches names only, so this condition
 *   polls `uia.snapshot` and scans element values (case-insensitive
 *   substring). The enumeration's value field is an optional enrichment;
 *   elements without one simply never match.
 * - `exists` (the default when a ref is given) — poll `uia.snapshot`
 *   until the registry re-match ladder re-finds the ref's recorded
 *   identity in a live enumeration. The ref resolves against the LATEST
 *   recorded snapshot; a ref that was never minted (or a store with no
 *   snapshot at all) is an immediate not-found, not a poll.
 *
 * `found:false` is an answer, never an error — a stale ref is simply
 * not-found here. Backend failures ARE errors (BACKEND_UNAVAILABLE):
 * "the sidecar died" must never masquerade as "the condition was not
 * met", the same F4 separation the wait_for tool enforces.
 *
 * No real timers anywhere on the test path: the poll loop is
 * `pollUntilDeadline` with an injectable clock.
 */
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import type {SidecarUiaWaitForResult} from '../platform/win/sidecarClient.js';
import {auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {isToolError, toolError} from '../core/errors.js';
import type {PerceptionElement} from '../perception/refs.js';
import {snapshotStore, type SnapshotStore} from '../perception/registry.js';
import {
	type M5bSidecarClient, enumerateLiveElements, getSharedM5bSidecar, sidecarFailureToToolError,
} from './snapshot.js';
import {pollUntilDeadline, type DeadlineClock, type PollOutcome} from './waitfor.helpers.js';

/** The sidecar surface the wait tool consumes. */
export type WaitSidecarClient = Pick<M5bSidecarClient, 'uiaSnapshot' | 'uiaWaitFor'> & Partial<Pick<M5bSidecarClient, 'listWindows'>>;

/** Conditions the wait tool can await. */
export type WaitCondition = 'exists' | 'name' | 'value';

/** Every accepted condition, exactly as the input schema enumerates them. */
const WAIT_CONDITIONS: ReadonlySet<string> = new Set(['exists', 'name', 'value']);

/** Ref shape as the snapshot renderer mints it: `e1`, `e12`, … (no leading zeros). */
const REF_PATTERN = /^e[1-9]\d*$/u;

/** Default wait budget in milliseconds (v1 wait_for parity). */
export const WAIT_DEFAULT_TIMEOUT_MS = 10_000;

/** Maximum accepted wait budget in milliseconds. */
export const WAIT_MAX_TIMEOUT_MS = 60_000;

/** Interval between ref/value polls; the name condition waits server-side instead. */
const WAIT_POLL_INTERVAL_MS = 500;

/** Input of the `wait` tool. */
export type WaitToolInput = {
	/** Element ref to await (pairs with condition "exists"). */
	ref?: string | undefined;
	/** exists | name | value; defaults to "exists" with a ref, "name" with only a value. */
	condition?: WaitCondition | undefined;
	/** Name/value substring to await (required for name/value conditions). */
	value?: string | undefined;
	/** Wait budget in milliseconds; default {@link WAIT_DEFAULT_TIMEOUT_MS}. */
	timeout_ms?: number | undefined;
};

/** Dependencies of {@link runWait}; tests inject fakes and a fake clock, production defaults to the shared singletons. */
export type WaitToolDeps = {
	/** Sidecar client (enumeration + server-side name wait). */
	client: WaitSidecarClient;
	/** Snapshot/ref store the ref resolves against. */
	store: SnapshotStore;
	/** Injectable clock for the poll loop; defaults to wall time + real sleeps. */
	clock?: DeadlineClock | undefined;
};

/** Result of {@link runWait}: found plus, when found via the ref path, the snapshot_id the ref resolved against. */
export type WaitToolResult = CallToolResult & {
	structuredContent: {
		found: boolean;
		snapshot_id?: string;
		matched?: string;
		hint?: string;
	};
};

/** One validated wait request, narrowed per condition. */
type ValidatedWait =
	| {condition: 'exists'; ref: string; value: undefined; timeoutMs: number}
	| {condition: 'name'; ref: undefined; value: string; timeoutMs: number}
	| {condition: 'value'; ref: undefined; value: string; timeoutMs: number};

/** Fail fast on malformed arguments, in the runner's INVALID_INPUT voice. */
function validateWaitInput(input: WaitToolInput): ValidatedWait {
	if (typeof input !== 'object' || input === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'The wait arguments must be an object.');
	}

	const {ref, condition, value, timeout_ms} = input;
	if (ref !== undefined && (typeof ref !== 'string' || !REF_PATTERN.test(ref))) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `ref must be an element ref like "e12" from a snapshot; received ${JSON.stringify(ref)}.`);
	}

	if (value !== undefined && typeof value !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'value must be a string when given.');
	}

	if (condition !== undefined && !WAIT_CONDITIONS.has(condition)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `condition must be one of exists, name, value; received ${JSON.stringify(condition)}.`);
	}

	if (timeout_ms !== undefined && (!Number.isInteger(timeout_ms) || timeout_ms < 0 || timeout_ms > WAIT_MAX_TIMEOUT_MS)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `timeout_ms must be an integer between 0 and ${WAIT_MAX_TIMEOUT_MS} when given; received ${JSON.stringify(timeout_ms)}.`);
	}

	const timeoutMs = timeout_ms ?? WAIT_DEFAULT_TIMEOUT_MS;
	const effective: WaitCondition = condition ?? (ref !== undefined ? 'exists' : 'name');
	if (effective === 'exists') {
		if (ref === undefined) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('INVALID_INPUT', 'The "exists" condition requires a ref from a snapshot.');
		}

		if (value !== undefined) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('INVALID_INPUT', 'value is only valid with condition "name" or "value"; ref pairs with "exists".');
		}

		return {
			condition: 'exists', ref, value: undefined, timeoutMs,
		};
	}

	if (typeof value !== 'string' || value === '') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `The "${effective}" condition requires a non-empty value string.`);
	}

	if (ref !== undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `ref pairs with condition "exists"; condition "${effective}" waits on value.`);
	}

	return {
		condition: effective, ref: undefined, value, timeoutMs,
	};
}

/** One poll hit: the value the condition matched on, or the attempt count when the deadline passed. */
type PollHit<T> = {found: true; value: T} | {found: false; attempts: number};

/**
 * Poll live enumerations until `matches` reports a hit, or the budget
 * runs out. The deadline is checked before every poll and sleeps are
 * clamped to the remaining budget (pollUntilDeadline's contract); a
 * sidecar failure aborts the wait as a typed error instead of counting
 * as a miss.
 */
async function pollLiveElements<T>(
	deps: WaitToolDeps,
	controlTypes: readonly string[],
	matches: (elements: readonly PerceptionElement[]) => T | null,
	options: {timeoutMs: number; context: string},
): Promise<PollHit<T>> {
	let lastHit: T | undefined;
	let outcome: PollOutcome<readonly PerceptionElement[]>;
	try {
		outcome = await pollUntilDeadline(
			async () => enumerateLiveElements(deps.client, controlTypes, options.context),
			(elements) => {
				const hit = matches(elements);
				if (hit !== null) {
					lastHit = hit;
					return true;
				}

				return false;
			},
			{timeoutMs: options.timeoutMs, intervalMs: WAIT_POLL_INTERVAL_MS, clock: deps.clock},
		);
	} catch (error) {
		// enumerateLiveElements (fetchLiveSnapshot) sidecar hatasını ZATEN
		// tipli bir ToolError'a çevirir; onu ikinci kez sarmalamak
		// 'sidecar rejection değil' sayıp INTERNAL'a düşürür. ToolError
		// aynen taşınır (act.ts'teki typeIntoElement ile aynı deyim).
		if (isToolError(error)) {
			throw error;
		}

		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw sidecarFailureToToolError(error, options.context);
	}

	if (outcome.status === 'matched') {
		return {found: true, value: lastHit!};
	}

	return {found: false, attempts: outcome.attempts};
}

/**
 * Run one wait. `found:false` is a normal answer (with a hint); backend
 * failures throw a typed {@link ToolError} (BACKEND_UNAVAILABLE /
 * PLATFORM_UNSUPPORTED); malformed combinations throw INVALID_INPUT.
 */
export async function runWait(input: WaitToolInput, deps: WaitToolDeps): Promise<WaitToolResult> {
	const wait = validateWaitInput(input);
	const {timeoutMs} = wait;

	if (wait.condition === 'name') {
		// Sunucu taraflı bekleme: bütün bütçe tek gidiş-dönüşte sidecar'a.
		// 'name containing value' substring semantiği → yerel sorgunun
		// nameContains alanı; düz string {name} (tam eşleşme) olurdu.
		let waited: SidecarUiaWaitForResult;
		try {
			// hwnd verilmez: sidecar her yoklamada GERÇEK ön plan penceresini izler
			// (Z sırası/always-on-top tahmini yok; yeni açılan diyaloglar da bulunur).
			waited = await deps.client.uiaWaitFor({nameContains: wait.value}, timeoutMs);
		} catch (error) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw sidecarFailureToToolError(error, 'wait for an element name');
		}

		auditLog({tool: 'wait', action: wait.condition, outcome: 'allowed'});
		if (waited.found) {
			return jsonResult(waited.matchName !== null ? {found: true, matched: waited.matchName} : {found: true});
		}

		return jsonResult({found: false, hint: `No element name containing ${JSON.stringify(wait.value)} appeared within ${timeoutMs} ms. Take a snapshot to see the current state, or raise timeout_ms.`});
	}

	if (wait.condition === 'value') {
		const needle = wait.value.toLowerCase();
		const hit = await pollLiveElements(deps, [], (elements) => {
			const match = elements.find((element) => typeof element.value === 'string' && element.value.toLowerCase().includes(needle));
			return match === undefined ? null : match.name;
		}, {timeoutMs, context: 'scan the live window for the value'});

		auditLog({tool: 'wait', action: wait.condition, outcome: 'allowed'});
		if (hit.found) {
			return jsonResult(hit.value !== '' ? {found: true, matched: hit.value} : {found: true});
		}

		return jsonResult({found: false, hint: `No element value containing ${JSON.stringify(wait.value)} appeared within ${timeoutMs} ms. Take a snapshot to see the current state, or raise timeout_ms.`});
	}

	// condition === 'exists': ref, en son kayıtlı snapshot'ın kimliğiyle
	// yeniden eşleşene dek yoklanır. STALE_REF burada hata değil, bulunamadı.
	const record = deps.store.get(undefined);
	if (record === null) {
		return jsonResult({found: false, hint: 'No snapshot has been taken yet, so the ref cannot be awaited. Take a snapshot first.'});
	}

	const targetSnapshotId = record.snapshotId;
	const minted = record.assignment.entries.some((entry) => entry.ref === wait.ref);
	if (!minted) {
		return jsonResult({found: false, hint: `Ref ${wait.ref} is not part of snapshot ${targetSnapshotId}; refs are minted per snapshot. Check the ref against the element listing the last snapshot returned.`});
	}

	const hit = await pollLiveElements(deps, record.controlTypes, (elements) => {
		const resolved = deps.store.resolve(targetSnapshotId, wait.ref, elements);
		return resolved.ok ? resolved.matchedBy : null;
	}, {timeoutMs, context: 're-match the ref against the live window'});

	auditLog({tool: 'wait', action: wait.condition, outcome: 'allowed'});
	if (hit.found) {
		return jsonResult({found: true, snapshot_id: targetSnapshotId});
	}

	return jsonResult({found: false, hint: `Ref ${wait.ref} (snapshot ${targetSnapshotId}) did not re-match any live element within ${timeoutMs} ms. Take a fresh snapshot to see what changed.`});
}

/** Options accepted by {@link registerWait}. */
export type WaitRegisterOptions = {
	/** Injectable sidecar client; defaults to the process-wide shared client. */
	client?: WaitSidecarClient;
	/** Injectable snapshot store; defaults to the process-wide store. */
	store?: SnapshotStore;
	/** Injectable poll clock (tests); defaults to wall time + real sleeps. */
	clock?: DeadlineClock | undefined;
};

/**
 * Register the `wait` tool on an MCP server. Not wired into `registerAll`
 * yet (the tool catalog is frozen until the M7 surface flip); call this
 * directly, or through a registration owner that owns the catalog/policy
 * integration.
 */
export function registerWait(server: McpServer, options: WaitRegisterOptions = {}): void {
	server.registerTool(
		'wait',
		{
			title: 'Wait',
			description: 'Wait until a UI condition holds — cheaper and more reliable than sleeping between actions. Conditions: exists (a snapshot ref re-matches a live element; resolves against the LATEST snapshot), name (an element name containing value appears; waited server-side), value (an element value containing value appears; polled). Returns {found, snapshot_id? when found via a ref, hint? when not found}. A stale or unknown ref is not an error here, just found:false — take a fresh snapshot. Backend failures are reported as BACKEND_UNAVAILABLE errors, distinct from a condition not being met.',
			inputSchema: z.object({
				ref: z.string()
					.regex(REF_PATTERN)
					.optional()
					.describe('Element ref to await (pairs with condition "exists").'),
				condition: z.enum(['exists', 'name', 'value'])
					.optional()
					.describe('exists = wait until the ref re-matches a live element; name = wait until an element name contains value; value = wait until an element value contains value. Defaults to "exists" with a ref, else "name".'),
				value: z.string()
					.optional()
					.describe('The name/value substring to await (required for name/value conditions).'),
				timeout_ms: z.number()
					.int()
					.min(0)
					.max(WAIT_MAX_TIMEOUT_MS)
					.optional()
					.describe('Wait budget in milliseconds (default 10000).'),
			}).strict(),
			annotations: {
				readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: false,
			},
		},
		async (args) => {
			return runWait(args as WaitToolInput, {
				client: options.client ?? getSharedM5bSidecar(),
				store: options.store ?? snapshotStore,
				...(options.clock !== undefined ? {clock: options.clock} : {}),
			});
		},
	);
}
