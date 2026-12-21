/**
 * The `act` tool (M5b): drive one element by its snapshot ref.
 *
 * Resolution is always verified against the LIVE window: the recorded
 * identity behind `(snapshot_id, ref)` is re-matched rung by rung
 * (runtimeId → automationId → role+name → path → bounds) against a fresh
 * sidecar enumeration of the same window, so a ref can never act on a
 * guessed lookalike. A stale ref throws `STALE_REF` with the fixed
 * `suggestedNext: take a fresh snapshot` — lifted verbatim from the
 * registry, per its frozen contract.
 *
 * Action ladder (pattern first, degraded gracefully):
 *
 * - `invoke` / `select` / `toggle` → `uia.invoke` with the mapped pattern;
 *   on `PATTERN_UNAVAILABLE` (and only then) the fallback runs: a
 *   coordinate click at the element bounds center, or — for elements
 *   with no on-screen bounds — focus plus Enter (invoke/select) / Space
 *   (toggle). The pattern attempt is preserved in the result's
 *   `fallback` field.
 * - `set_value` → `uia.setValue` then an `uia.getProperty('value')`
 *   readback; the action FAILS when the readback differs or cannot be
 *   read. No fallback: an unverified value must not report success.
 * - `focus` → `uia.focus`, verified by comparing the returned runtimeId
 *   (the OS can refuse a focus change silently).
 * - `type` → `uia.focus` (verified) + `type`; when focus lands elsewhere,
 *   the fallback clicks the bounds center, re-verifies focus via
 *   `uia.focused`, and only then types — typing into the wrong element
 *   is worse than failing.
 * - `click` → `move` + `click` at the element bounds center (no pattern
 *   attempt; this IS the coordinate path).
 *
 * Every sidecar failure is a typed {@link ToolError}: transport →
 * `BACKEND_UNAVAILABLE` (sidecar-only, no PowerShell fallback),
 * `ELEMENT_NOT_FOUND` after the re-match → `STALE_REF`, and focus/value
 * verification mismatches → `INVALID_INPUT` with an actionable hint.
 */
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {
	SidecarError,
	type SidecarRect,
	type SidecarUiaFocusResult,
	type SidecarUiaGetPropertyResult,
	type SidecarUiaPattern,
} from '../platform/win/sidecarClient.js';
import {auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {isToolError, toolError} from '../core/errors.js';
import {
	hasRealRect, runtimeIdKey, type PerceptionElement, type RefMatchKind,
} from '../perception/refs.js';
import {snapshotStore, type SnapshotStore} from '../perception/registry.js';
import {
	type M5bSidecarClient,
	enumerateLiveElements,
	getSharedM5bSidecar,
	sidecarFailureToToolError,
} from './snapshot.js';

/** The sidecar surface the act tool consumes. */
export type ActSidecarClient = Pick<M5bSidecarClient,
	| 'uiaSnapshot'
	| 'uiaInvoke'
	| 'uiaSetValue'
	| 'uiaGetProperty'
	| 'uiaFocus'
	| 'uiaFocused'
	| 'move'
	| 'click'
	| 'typeText'
	| 'pressKey'
>;

/** Actions the act tool can perform on one element. */
export type ActAction = 'click' | 'invoke' | 'toggle' | 'select' | 'set_value' | 'focus' | 'type';

/** Every accepted action, exactly as the input schema enumerates them. */
const ACT_ACTIONS: ReadonlySet<string> = new Set(['click', 'invoke', 'toggle', 'select', 'set_value', 'focus', 'type']);

/** Ref shape as the snapshot renderer mints it: `e1`, `e12`, … (no leading zeros). */
const REF_PATTERN = /^e[1-9]\d*$/u;

/** Pattern actions → the UIA pattern the sidecar drives. */
const PATTERN_BY_ACTION: Readonly<Record<'invoke' | 'select' | 'toggle', SidecarUiaPattern>> = {
	invoke: 'Invoke',
	select: 'Select',
	toggle: 'Toggle',
};

/** Input of the `act` tool. */
export type ActToolInput = {
	/** Element ref from a snapshot, e.g. 'e12' (the `[e12]` token in the listing). */
	ref: string;
	/** What to do with the element. */
	action: ActAction;
	/** The text to set (set_value) or type (type); required for those actions. */
	value?: string | undefined;
	/** Snapshot the ref belongs to; defaults to the latest snapshot. */
	snapshot_id?: string | undefined;
};

/** Dependencies of {@link runAct}; tests inject fakes, production defaults to the shared singletons. */
export type ActToolDeps = {
	/** Sidecar client (enumeration, act methods, input primitives). */
	client: ActSidecarClient;
	/** Snapshot/ref store the ref resolves against. */
	store: SnapshotStore;
};

/** How the fallback path ran, preserved in the result for the model. */
export type ActFallbackInfo = {
	/** Why the first attempt did not succeed: the sidecar code plus the pattern/error text. */
	reason: string;
	/** 'click' = coordinate click at the bounds center; 'focus_key' = focus + Enter/Space. */
	method: 'click' | 'focus_key';
	/** What the fallback did, phrased for the model. */
	detail: string;
};

/** The structured payload of a successful act call. */
export type ActResult = {
	ok: true;
	action: ActAction;
	ref: string;
	/** The snapshot the ref was resolved against. */
	snapshot_id: string;
	/** Which re-match rung re-found the element. */
	matched_by: RefMatchKind;
	/** set_value: the verified readback; type: the text that was typed. */
	value?: string;
	/** Present only when the pattern path failed and a fallback ran. */
	fallback?: ActFallbackInfo;
};

/** Result of {@link runAct}: the successful act payload as structured content. */
export type ActToolResult = CallToolResult & {structuredContent: ActResult};

/** Fail fast on malformed arguments, in the runner's INVALID_INPUT voice. */
function validateActInput(input: ActToolInput): void {
	if (typeof input !== 'object' || input === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'The act arguments must be an object.');
	}

	const {ref, action, value, snapshot_id} = input;
	if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `ref must be an element ref like "e12" from a snapshot; received ${JSON.stringify(ref)}.`, {hint: 'Copy the [eN] token from a snapshot element line.'});
	}

	if (typeof action !== 'string' || !ACT_ACTIONS.has(action)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `action must be one of click, invoke, toggle, select, set_value, focus, type; received ${JSON.stringify(action)}.`);
	}

	if (value !== undefined && typeof value !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'value must be a string when given.');
	}

	if ((action === 'set_value' || action === 'type') && typeof value !== 'string') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `The "${action}" action requires a value string (an empty string is allowed).`);
	}

	if (snapshot_id !== undefined && (typeof snapshot_id !== 'string' || snapshot_id.trim() === '')) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'snapshot_id must be a non-empty snapshot id when given.');
	}
}

/** Center of a real bounding rectangle, rounded to whole physical pixels; null when the rect is degenerate. */
function boundsCenter(bounds: SidecarRect): {x: number; y: number} | null {
	if (!hasRealRect(bounds)) {
		return null;
	}

	return {
		x: Math.round(bounds.x + (bounds.width / 2)),
		y: Math.round(bounds.y + (bounds.height / 2)),
	};
}

/** Set keyboard focus and verify it landed on the requested element (the OS can refuse silently). */
async function focusElement(deps: ActToolDeps, runtimeId: readonly number[]): Promise<SidecarUiaFocusResult> {
	let focused: SidecarUiaFocusResult;
	try {
		focused = await deps.client.uiaFocus(runtimeId);
	} catch (error) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw sidecarFailureToToolError(error, 'set keyboard focus to the element', {staleOnElementNotFound: true});
	}

	if (runtimeIdKey(focused.runtimeId) !== runtimeIdKey(runtimeId)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`Keyboard focus did not land on the requested element: it ended on runtimeId [${focused.runtimeId.join(', ')}] instead of [${runtimeId.join(', ')}].`,
			{hint: 'The OS can refuse a focus change silently; try act click on the element, or drive it with the computer tool.'},
		);
	}

	return focused;
}

/** Click the element bounds center via move + click. */
async function clickElement(deps: ActToolDeps, element: PerceptionElement, ref: string): Promise<void> {
	const center = boundsCenter(element.bounds);
	if (center === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`Ref ${ref} has no on-screen bounds to click (the element is off-screen or invisible).`,
			{hint: 'Try act invoke (the UIA pattern path) or act focus instead.'},
		);
	}

	try {
		await deps.client.move(center.x, center.y);
		await deps.client.click();
	} catch (error) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw sidecarFailureToToolError(error, 'click the element bounds center');
	}
}

/**
 * Drive one pattern action: the UIA pattern first, and — only on a remote
 * `PATTERN_UNAVAILABLE` — a fallback. Null when the pattern succeeded
 * (no fallback to report).
 */
async function runPatternWithFallback(
	deps: ActToolDeps,
	action: 'invoke' | 'select' | 'toggle',
	pattern: SidecarUiaPattern,
	element: PerceptionElement,
): Promise<ActFallbackInfo | null> {
	try {
		await deps.client.uiaInvoke(element.runtimeId, pattern);
		return null;
	} catch (error) {
		if (!(error instanceof SidecarError) || error.kind !== 'remote' || error.code !== 'PATTERN_UNAVAILABLE') {
			// ELEMENT_NOT_FOUND → STALE_REF (dünya değişti); geri kalan her şey
			// BACKEND_UNAVAILABLE olarak yüzeye çıkar — fallback yalnızca
			// 'deseni yok' cevabına çalışır.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw sidecarFailureToToolError(error, `drive the element via the ${pattern} pattern`, {staleOnElementNotFound: true});
		}

		// Sebep model'e gider: sidecar'ın kararlı kodu + insan-okur açıklama,
		// böylece 'deseni yok' fallback'i günlüklerde aranabilir kalır.
		const reason = `PATTERN_UNAVAILABLE: the ${pattern} pattern is unavailable on this element (${error.message})`;
		const center = boundsCenter(element.bounds);
		if (center !== null) {
			try {
				await deps.client.move(center.x, center.y);
				await deps.client.click();
			} catch (clickError) {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw sidecarFailureToToolError(clickError, 'click the element bounds center after the pattern failed');
			}

			return {reason, method: 'click', detail: `clicked the element bounds center (${center.x}, ${center.y})`};
		}

		// Dörtgen yoksa koordinat tıklaması imkânsız: odak + aktivasyon tuşu.
		const key = action === 'toggle' ? 'space' : 'enter';
		await focusElement(deps, element.runtimeId);
		try {
			await deps.client.pressKey([key]);
		} catch (keyError) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw sidecarFailureToToolError(keyError, `press ${key} on the focused element`);
		}

		return {reason, method: 'focus_key', detail: `focused the element and pressed ${key}`};
	}
}

/**
 * Set the value through the Value pattern, then read it back through
 * `uia.getProperty('value')`. The readback is the contract: a target that
 * coerces, refuses or drops the value FAILS the action — an unverified
 * value must never report success.
 */
async function setValueWithReadback(deps: ActToolDeps, runtimeId: readonly number[], requested: string): Promise<string> {
	let property: SidecarUiaGetPropertyResult;
	try {
		await deps.client.uiaSetValue(runtimeId, requested);
		property = await deps.client.uiaGetProperty(runtimeId, 'value');
	} catch (error) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw sidecarFailureToToolError(error, 'set the element value', {staleOnElementNotFound: true});
	}

	if (property.property !== 'value') {
		// İstemci istenen özelliği doğrulayıp yankılar; buraya yalnızca bir
		// istemci regresyonu düşer. Fail closed.
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INTERNAL', 'The sidecar getProperty response did not echo the requested "value" property.');
	}

	if (property.value === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			'The value could not be verified after setting: the element reports no value now (no Value pattern).',
			{hint: 'The set call itself returned; the element may drop programmatic values. Try act type (focus + keyboard) instead.'},
		);
	}

	if (property.value !== requested) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`The element did not accept the value: requested ${JSON.stringify(requested)}, but it now reports ${JSON.stringify(property.value)}.`,
			{hint: 'The element may coerce or refuse programmatic value setting; try act type, or act click the field first.'},
		);
	}

	return property.value;
}

/**
 * Focus the element and type. When direct focus lands elsewhere, the
 * fallback clicks the bounds center, verifies the element REALLY took
 * focus via `uia.focused`, and only then types — typing into whatever
 * happens to be focused would be worse than failing.
 */
async function typeIntoElement(deps: ActToolDeps, element: PerceptionElement, text: string): Promise<ActFallbackInfo | null> {
	let focus: SidecarUiaFocusResult;
	try {
		focus = await deps.client.uiaFocus(element.runtimeId);
	} catch (error) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw sidecarFailureToToolError(error, 'focus the element before typing', {staleOnElementNotFound: true});
	}

	if (runtimeIdKey(focus.runtimeId) === runtimeIdKey(element.runtimeId)) {
		try {
			await deps.client.typeText(text);
		} catch (error) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw sidecarFailureToToolError(error, 'type into the focused element');
		}

		return null;
	}

	const center = boundsCenter(element.bounds);
	if (center === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			'Keyboard focus did not land on the element, and it has no on-screen bounds to click, so typing was skipped.',
			{hint: 'The OS refused the focus change; try clicking the element with the computer tool first.'},
		);
	}

	try {
		await deps.client.move(center.x, center.y);
		await deps.client.click();
		const focused = await deps.client.uiaFocused();
		if (runtimeIdKey(focused.element?.runtimeId ?? []) !== runtimeIdKey(element.runtimeId)) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError(
				'INVALID_INPUT',
				'Focus still did not reach the element after clicking its bounds center; typing was skipped to avoid typing into the wrong element.',
				{hint: 'Take a fresh snapshot and act on the element that actually holds focus.'},
			);
		}

		await deps.client.typeText(text);
	} catch (error) {
		if (isToolError(error)) {
			throw error;
		}

		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw sidecarFailureToToolError(error, 'click and type into the element');
	}

	return {reason: 'keyboard focus did not land on the element directly', method: 'click', detail: `clicked the element bounds center (${center.x}, ${center.y}), verified focus, and typed`};
}

/**
 * Run one act call: validate, resolve the ref against a fresh
 * enumeration of the same window (re-match ladder), then dispatch the
 * action. Throws a typed {@link ToolError} on every failure path —
 * STALE_REF for stale refs, INVALID_INPUT for malformed arguments and
 * verification mismatches, BACKEND_UNAVAILABLE for sidecar failures.
 */
export async function runAct(input: ActToolInput, deps: ActToolDeps): Promise<ActToolResult> {
	validateActInput(input);

	// resolve(undefined) en son kaydı seçer; kayıt yoksa STALE_REF üretir.
	const record = deps.store.get(input.snapshot_id);
	if (record === null) {
		// Kimlik kayıtta yok: yoklamaya (uiaSnapshot) harcama yapmadan STALE_REF.
		const stale = deps.store.resolve(input.snapshot_id, input.ref, []);
		if (stale.ok) {
			// Kayıt yokken resolve başarılı OLAMAZ (eviction kilidi kademeli);
			// yine de fail closed.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('INTERNAL', 'Ref resolution unexpectedly succeeded for an unrecorded snapshot id.');
		}

		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('STALE_REF', stale.message, {hint: stale.hint, suggestedNext: stale.suggestedNext});
	}

	const targetSnapshotId = record.snapshotId;
	const current = await enumerateLiveElements(deps.client, record.controlTypes, 're-match the ref against the live window');
	const resolved = deps.store.resolve(targetSnapshotId, input.ref, current);
	if (!resolved.ok) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('STALE_REF', resolved.message, {hint: resolved.hint, suggestedNext: resolved.suggestedNext});
	}

	const {element, matchedBy} = resolved;
	let valueOut: string | undefined;
	let fallback: ActFallbackInfo | null = null;
	switch (input.action) {
		case 'focus': {
			await focusElement(deps, element.runtimeId);
			break;
		}

		case 'click': {
			await clickElement(deps, element, input.ref);
			break;
		}

		case 'invoke':
		case 'select':
		case 'toggle': {
			const pattern = PATTERN_BY_ACTION[input.action];
			fallback = await runPatternWithFallback(deps, input.action, pattern, element);
			break;
		}

		case 'set_value': {
			const requested = input.value;
			if (requested === undefined) {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('INVALID_INPUT', 'The "set_value" action requires a value string.');
			}

			valueOut = await setValueWithReadback(deps, element.runtimeId, requested);
			break;
		}

		case 'type': {
			const text = input.value;
			if (text === undefined) {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('INVALID_INPUT', 'The "type" action requires a value string.');
			}

			valueOut = text;
			fallback = await typeIntoElement(deps, element, text);
			break;
		}
	}

	const result: ActResult = {
		ok: true,
		action: input.action,
		ref: input.ref,
		snapshot_id: targetSnapshotId,
		matched_by: matchedBy,
	};
	if (valueOut !== undefined) {
		result.value = valueOut;
	}

	if (fallback !== null) {
		result.fallback = fallback;
	}

	auditLog({tool: 'act', action: input.action, outcome: 'allowed'});
	return jsonResult(result);
}

/** Options accepted by {@link registerAct}. */
export type ActRegisterOptions = {
	/** Injectable sidecar client; defaults to the process-wide shared client. */
	client?: ActSidecarClient;
	/** Injectable snapshot store; defaults to the process-wide store. */
	store?: SnapshotStore;
};

/**
 * Register the `act` tool on an MCP server. Not wired into `registerAll`
 * yet (the tool catalog is frozen until the M7 surface flip); call this
 * directly, or through a registration owner that owns the catalog/policy
 * integration.
 */
export function registerAct(server: McpServer, options: ActRegisterOptions = {}): void {
	server.registerTool(
		'act',
		{
			title: 'Act',
			description: 'Drive one UI element by its ref from a snapshot (act {ref: "e12", action: "click"}). The ref is re-verified against the live window before anything runs — a stale ref returns STALE_REF, so take a fresh snapshot and re-select. Actions: click (coordinate click at the element bounds center), invoke/select/toggle (UIA pattern first, coordinate/keyboard fallback preserved in the result), set_value (Value pattern with a verified readback — fails if the element coerces or refuses), focus (verified), type (focus + keyboard, with a click-and-verify fallback). Sidecar-only; no screenshot fallback.',
			inputSchema: z.object({
				ref: z.string()
					.regex(REF_PATTERN)
					.describe('Element ref from a snapshot, e.g. "e12".'),
				action: z.enum(['click', 'invoke', 'toggle', 'select', 'set_value', 'focus', 'type'])
					.describe('What to do with the element.'),
				value: z.string()
					.optional()
					.describe('The text to set (set_value) or type (type). Required for those actions.'),
				snapshot_id: z.string()
					.optional()
					.describe('Snapshot the ref belongs to; defaults to the latest snapshot.'),
			}).strict(),
			annotations: {
				readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false,
			},
		},
		async (args) => {
			return runAct(args as ActToolInput, {
				client: options.client ?? getSharedM5bSidecar(),
				store: options.store ?? snapshotStore,
			});
		},
	);
}
