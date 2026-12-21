/**
 * The `snapshot` tool (M5b): one sidecar enumeration → rendered text.
 *
 * The refs-first agent loop starts here: enumerate the foreground window
 * through the sidecar's `uia.snapshot`, mint a `snapshot_id` and `e1..eN`
 * refs over the FULL element set, render the compact listing via the
 * perception renderer, and record everything in the process-wide
 * {@link SnapshotStore} so `act` / `wait` can resolve the refs later.
 *
 * Contract:
 *
 * - **Sidecar-only.** A transport failure is a clear
 *   `BACKEND_UNAVAILABLE` — no PowerShell fallback, no faked snapshot.
 *   Data failures (the sidecar answered ok:false, or a malformed
 *   response) surface as typed errors too, with the sidecar's own code in
 *   the message.
 * - **Display shaping never renumbers refs.** `control_types` filters the
 *   sidecar enumeration (before any cap); `max_elements` caps the LINES
 *   listed and `query` filters them — refs still cover the full
 *   enumeration, exactly what renderSnapshot guarantees. `truncated`
 *   reports both the sidecar's own cap and dropped listing lines.
 * - **Untrusted text stays fenced.** Names, values and titles are
 *   sanitised by the renderer (bidi/zero-width stripped, quotes
 *   normalised, `[eN]` spoofs neutralised) and secret fields render as
 *   `[secret]` with no value; this tool never bypasses the renderer. The
 *   rendered listing is additionally wrapped in the M6 untrusted fence
 *   (`safety/untrusted.ts`) so the model sees one explicit data
 *   boundary; the structuredContent carries only server-made metadata.
 * - **`since` diffs against the registry.** A previous snapshot_id's
 *   recorded elements feed the renderer's Added/Removed/Changed sections;
 *   an unknown/expired id is an INVALID_INPUT, never a silent no-diff.
 *
 * This module also owns the shared M5b sidecar surface (the
 * {@link M5bSidecarClient} type, the process-wide lazy client and the
 * {@link sidecarFailureToToolError} mapper) because `act` and `wait`
 * already import it for the registry; tool modules are wired by a later
 * milestone (index.ts is frozen), so the registration functions accept an
 * injectable client and store for tests and future wiring.
 */
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {
	SidecarClient,
	SidecarError,
	type SidecarUiaElement,
	type SidecarUiaSnapshotResult,
} from '../platform/win/sidecarClient.js';
import {isSidecarTransportFailure} from '../platform/win/perceptionClient.js';
import {fenceUntrusted} from '../safety/untrusted.js';
import {auditLog} from '../utils/guard.js';
import {toolError, type ToolError} from '../core/errors.js';
import {TAKE_FRESH_SNAPSHOT_NEXT, assignRefs, type PerceptionElement} from '../perception/refs.js';
import {renderSnapshot} from '../perception/snapshot.js';
import {snapshotStore, type SnapshotStore} from '../perception/registry.js';

// ─── Shared M5b sidecar surface ─────────────────────────────────────────────────

/**
 * The sidecar surface the M5b tools consume between them: enumeration,
 * the UIA act methods, focus verification and the raw input primitives.
 * Structural (`Pick`), so tests inject a fake without a child process
 * and each tool narrows it to the methods it actually calls.
 */
export type M5bSidecarClient = Pick<SidecarClient,
	| 'uiaSnapshot'
	| 'uiaWaitFor'
	| 'uiaFocused'
	| 'uiaInvoke'
	| 'uiaSetValue'
	| 'uiaGetProperty'
	| 'uiaFocus'
	| 'listWindows'
	| 'minimizeWindow'
	| 'restoreWindow'
	| 'move'
	| 'click'
	| 'typeText'
	| 'pressKey'
>;

/** Process-wide M5b sidecar client: created on first use, shared by every tool. */
let sharedSidecar: M5bSidecarClient | null = null;

/** The process-wide sidecar the M5b tools default to (lazy, never spawns on import). */
export function getSharedM5bSidecar(): M5bSidecarClient {
	if (sharedSidecar === null) {
		sharedSidecar = new SidecarClient();
	}

	return sharedSidecar;
}

/**
 * Enumeration cap handed to the sidecar. Matches the client's own result
 * sanity cap (MAX_SNAPSHOT_ELEMENTS in sidecarClient.ts): the registry
 * wants the FULL window, and a tree beyond this cap reports
 * `truncated:true` instead of tripping the protocol guard.
 */
export const SNAPSHOT_ENUMERATION_CAP = 5_000;

/** Default listing cap (v1 list_ui_elements parity: bounded output). */
export const DEFAULT_SNAPSHOT_MAX_ELEMENTS = 200;

/**
 * Map one sidecar enumeration into the perception element shape. The
 * shapes are compatible by design (PerceptionElement extends the sidecar
 * row with optional extras such as `value` or `isPassword`), so this is
 * a defensive copy — the caller's array is never handed on directly.
 */
export function toPerceptionElements(elements: readonly SidecarUiaElement[]): PerceptionElement[] {
	// The sidecar emits `runtimeId:null` / `bounds:null` for elements UIA cannot
	// identify or place; normalise them to the perception core's "unknown"
	// sentinels (`[]` never matches, a zero rect is never a real rect).
	return elements.map((element): PerceptionElement => ({
		...element,
		runtimeId: element.runtimeId === null ? [] : [...element.runtimeId],
		bounds: element.bounds === null
			? {
				x: 0, y: 0, width: 0, height: 0,
			}
			: {...element.bounds},
	}));
}

/** Options accepted by {@link sidecarFailureToToolError}. */
export type SidecarFailureOptions = {
	/**
	 * Map a remote `ELEMENT_NOT_FOUND` to `STALE_REF`: the live element
	 * vanished between the re-match and the act call. The `act` tool sets
	 * this for every element-addressed call.
	 */
	staleOnElementNotFound?: boolean;
};

/**
 * Map any sidecar rejection to a typed {@link ToolError}. M5b is
 * sidecar-only, so a transport failure is a clear BACKEND_UNAVAILABLE —
 * never a silent PowerShell fallback. Sidecar data failures (remote
 * ok:false, malformed responses) also map to BACKEND_UNAVAILABLE with the
 * sidecar's own code carried in the message; the platform gate keeps its
 * PLATFORM_UNSUPPORTED code. `PATTERN_UNAVAILABLE` never reaches this
 * mapper: `act` handles it as the fallback trigger first.
 */
export function sidecarFailureToToolError(error: unknown, context: string, options: SidecarFailureOptions = {}): ToolError {
	if (error instanceof SidecarError) {
		if (error.code === 'PLATFORM_UNSUPPORTED') {
			return toolError(
				'PLATFORM_UNSUPPORTED',
				`The Windows sidecar does not run on this platform, so the ${context} is unavailable: ${error.message}`,
			);
		}

		if (options.staleOnElementNotFound === true && error.kind === 'remote' && error.code === 'ELEMENT_NOT_FOUND') {
			return toolError(
				'STALE_REF',
				`The element disappeared from the live window before the ${context} reached it: ${error.message}`,
				{
					hint: 'The ref re-match verified the element moments earlier; the window changed underneath the action.',
					suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
				},
			);
		}

		const cause = isSidecarTransportFailure(error)
			? 'The Windows sidecar is unavailable'
			: `The Windows sidecar reported ${error.code}`;
		return toolError(
			'BACKEND_UNAVAILABLE',
			`${cause}, so the ${context} could not be completed: ${error.message}. The M5b tools are sidecar-only — there is no PowerShell fallback. The sidecar respawns automatically; retry, or use the screenshot + computer tools instead.`,
			{hint: 'If this keeps failing, check the sidecar binary path and the server logs.'},
		);
	}

	const message = error instanceof Error ? error.message : String(error);
	return toolError('INTERNAL', `The ${context} failed unexpectedly: ${message}`);
}

/**
 * Enumerate the live window with the same control-type filter a recorded
 * snapshot used. The enumeration always runs at the full cap: a re-match
 * must never miss an element because a display cap dropped it.
 */
export async function enumerateLiveElements(
	client: Pick<M5bSidecarClient, 'uiaSnapshot'>,
	controlTypes: readonly string[],
	context: string,
): Promise<PerceptionElement[]> {
	const snapshot = await fetchLiveSnapshot(client, controlTypes, context);
	return toPerceptionElements(snapshot.elements);
}

/** Fetch one full-cap enumeration, mapping failures through {@link sidecarFailureToToolError}. */
export async function fetchLiveSnapshot(
	client: Pick<M5bSidecarClient, 'uiaSnapshot'>,
	controlTypes: readonly string[],
	context: string,
): Promise<SidecarUiaSnapshotResult> {
	try {
		return await client.uiaSnapshot({
			maxElements: SNAPSHOT_ENUMERATION_CAP,
			...(controlTypes.length > 0 ? {controlTypes} : {}),
		});
	} catch (error) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw sidecarFailureToToolError(error, context);
	}
}

// ─── The snapshot tool ──────────────────────────────────────────────────────────

/** Input of the `snapshot` tool. */
export type SnapshotToolInput = {
	/** Previous snapshot_id to diff against (Added/Removed/Changed sections). */
	since?: string | undefined;
	/** Maximum element LINES to list; refs still cover the full enumeration. Default: {@link DEFAULT_SNAPSHOT_MAX_ELEMENTS}. */
	max_elements?: number | undefined;
	/** Control-type filter applied by the sidecar during enumeration, e.g. ['Button', 'Edit']. */
	control_types?: string[] | undefined;
	/** Case-insensitive name substring; only matching elements are listed. */
	query?: string | undefined;
};

/** Dependencies of {@link runSnapshot}; tests inject fakes, production defaults to the shared singletons. */
export type SnapshotToolDeps = {
	/** Sidecar client (enumeration only). */
	client: Pick<M5bSidecarClient, 'uiaSnapshot'>;
	/** Snapshot/ref store the result is registered in. */
	store: SnapshotStore;
};

/** Result of {@link runSnapshot}: rendered text plus the machine-readable metadata. */
export type SnapshotToolResult = CallToolResult & {
	structuredContent: {
		snapshot_id: string;
		count: number;
		truncated: boolean;
		/** The fenced element listing (same text as `content`), for clients that only surface structuredContent. */
		listing: string;
	};
};

/** Fail fast on malformed arguments, in the runner's INVALID_INPUT voice. */
function validateSnapshotInput(input: SnapshotToolInput): void {
	if (typeof input !== 'object' || input === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'The snapshot arguments must be an object.');
	}

	const {since, max_elements, control_types, query} = input;
	if (since !== undefined && (typeof since !== 'string' || since.trim() === '')) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `since must be a non-empty snapshot_id when given; received ${JSON.stringify(since)}.`);
	}

	if (max_elements !== undefined && (!Number.isInteger(max_elements) || max_elements < 1 || max_elements > SNAPSHOT_ENUMERATION_CAP)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `max_elements must be an integer between 1 and ${SNAPSHOT_ENUMERATION_CAP} when given; received ${JSON.stringify(max_elements)}.`);
	}

	if (control_types !== undefined && (!Array.isArray(control_types) || control_types.some((controlType) => typeof controlType !== 'string'))) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'control_types must be an array of control-type names when given.');
	}

	if (query !== undefined && typeof query !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'query must be a string when given.');
	}
}

/**
 * Run one snapshot: enumerate the foreground window through the sidecar,
 * mint refs over the full element set, register the snapshot in the
 * store, render the listing (with an optional `since` diff) and return
 * the text plus `{snapshot_id, count, truncated}` — truncated covers
 * both the sidecar's own enumeration cap and dropped listing lines.
 *
 * Throws a typed {@link ToolError} on any failure: BACKEND_UNAVAILABLE /
 * PLATFORM_UNSUPPORTED from the sidecar, INVALID_INPUT for malformed
 * arguments or an unknown `since` snapshot.
 */
export async function runSnapshot(input: SnapshotToolInput, deps: SnapshotToolDeps): Promise<SnapshotToolResult> {
	validateSnapshotInput(input);

	const sinceRecord = input.since !== undefined ? deps.store.get(input.since) : null;
	if (input.since !== undefined && sinceRecord === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`since: snapshot ${input.since} is not in the registry (expired or never taken).`,
			{hint: 'The registry keeps only the most recent snapshots. Diff against the snapshot_id your last snapshot returned.'},
		);
	}

	const controlTypes = (input.control_types ?? [])
		.map((controlType) => controlType.trim())
		.filter((controlType) => controlType !== '');
	const snapshot = await fetchLiveSnapshot(deps.client, controlTypes, 'snapshot of the foreground window');
	const elements = toPerceptionElements(snapshot.elements);

	const assignment = assignRefs(elements);
	deps.store.record(assignment, {controlTypes});

	const total = assignment.entries.length;
	const cap = input.max_elements ?? DEFAULT_SNAPSHOT_MAX_ELEMENTS;
	const {query} = input;
	const needle = query !== undefined && query !== '' ? query.toLowerCase() : null;
	const matchedCount = needle === null
		? total
		: elements.filter((element) => element.name.toLowerCase().includes(needle)).length;
	// RenderSnapshot'un filtre/cap mantığının aynısı: listing satır sayısı.
	// Farklışırsa footer ile bayrak birbirini yalanlar; testler ikisini birden sabitler.
	const shown = Math.min(matchedCount, cap);
	const truncated = snapshot.truncated || shown < total;

	const text = renderSnapshot(elements, {
		snapshotId: assignment.snapshotId,
		maxElements: cap,
		...(sinceRecord !== null ? {since: sinceRecord.elements} : {}),
		...(query !== undefined && query !== '' ? {query} : {}),
	});

	auditLog({tool: 'snapshot', outcome: 'allowed'});
	// Listing structuredContent'te de döner (aynı fence'li metin): yalnızca
	// structuredContent gösteren istemciler de ref'leri görebilsin.
	const fenced = fenceUntrusted(text, 'snapshot');
	// M6: listing ekranı kontrol eden uygulamanın yazdığı metindir — render
	// sonrası TEK bir untrusted fence'e sarılır; structuredContent yalnızca
	// sunucu üretimli metadata taşır (snapshot_id/count/truncated).
	return {
		content: [{type: 'text', text: fenced}],
		structuredContent: {
			snapshot_id: assignment.snapshotId,
			count: total,
			truncated,
			listing: fenced,
		},
	};
}

/** Options accepted by {@link registerSnapshot}. */
export type SnapshotRegisterOptions = {
	/** Injectable sidecar client; defaults to the process-wide shared client. */
	client?: Pick<M5bSidecarClient, 'uiaSnapshot'>;
	/** Injectable snapshot store; defaults to the process-wide {@link snapshotStore}. */
	store?: SnapshotStore;
};

/**
 * Register the `snapshot` tool on an MCP server. Not wired into
 * `registerAll` yet (the tool catalog is frozen until the M7 surface
 * flip); call this directly, or through a registration owner that owns
 * the catalog/policy integration.
 */
export function registerSnapshot(server: McpServer, options: SnapshotRegisterOptions = {}): void {
	server.registerTool(
		'snapshot',
		{
			title: 'Snapshot',
			description: 'Take a compact, ref-addressable snapshot of the foreground window: one line per element (e.g. "- button \'Save\' [e12] disabled"), a stable snapshot_id, secret fields redacted to [secret], untrusted text sanitised, an optional since diff against an earlier snapshot_id, and a truncation footer when lines are dropped. Refs cover the FULL enumeration even when listing is capped. Then drive elements by ref with the act tool. Windows sidecar only: no screenshot or PowerShell fallback.',
			inputSchema: z.object({
				since: z.string()
					.optional()
					.describe('Previous snapshot_id to diff against; the listing gains Added/Removed/Changed sections.'),
				max_elements: z.number()
					.int()
					.min(1)
					.max(SNAPSHOT_ENUMERATION_CAP)
					.optional()
					.describe('Maximum element LINES to list (default 200). Refs still cover the full enumeration.'),
				control_types: z.array(z.string())
					.optional()
					.describe('Control-type filter applied during enumeration, e.g. [\'Button\',\'Edit\'].'),
				query: z.string()
					.optional()
					.describe('Case-insensitive name substring; only matching elements are listed.'),
			}).strict(),
			annotations: {
				readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: false,
			},
		},
		async (args) => {
			return runSnapshot(args as SnapshotToolInput, {
				client: options.client ?? getSharedM5bSidecar(),
				store: options.store ?? snapshotStore,
			});
		},
	);
}
