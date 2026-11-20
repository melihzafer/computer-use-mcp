/**
 * Browser element refs over the CDP DOM domain (M8 / WS8.3).
 *
 * The v1 browser tools minted page-local indexes (`window.__cumcpEls`,
 * tools/browser.helpers.ts) that die on every navigation and cannot be
 * re-checked. This module is the M8.3 replacement core: refs `c1..cN`
 * minted per snapshot over elements identified by `backendNodeId` — the
 * DevTools node handle that survives Runtime context swaps — plus the
 * re-find keys the ladder needs:
 *
 * - {@link collectCdpElements} runs one in-page script (the same
 *   selector/visibility/secret rules as the v1 snapshot) that also derives
 *   a unique CSS path per element, then resolves every element to a
 *   `backendNodeId` through `DOM.getDocument` → `DOM.querySelector` →
 *   `DOM.describeNode`.
 * - {@link assignCdpRefs} assigns `c1..cN` in document order and mints a
 *   `cdp-<n>` snapshot id; {@link CdpRefRegistry} keeps the last few
 *   ref tables like the UIA registry in perception/refs.ts.
 * - {@link CdpRefRegistry.resolveRef} runs the re-match ladder
 *   **backendNodeId → selector → text**: the recorded node is checked
 *   live through `DOM.describeNode` + `DOM.resolveNode` +
 *   `Runtime.callFunctionOn` (`isConnected`); a rebuilt DOM re-finds the
 *   element by its recorded CSS path (tag- and text-verified); as the
 *   last rung a fresh collection matches by tag+text — and refuses when
 *   several current elements look alike. Every miss returns the frozen
 *   `STALE_REF` shape with a `suggestedNext`, so the tool layer can lift
 *   it without translation.
 *
 * The module talks to the browser through the narrow {@link CdpCommandPort}
 * — a `send(method, params)` function — which the persistent session
 * (cdpSession.ts) satisfies structurally and the unit tests fake. Model-
 * facing strings (text, role, type) pass through the same
 * `sanitizeUntrusted` the UIA refs use; CSS selectors stay functional and
 * are never sanitised — they only ever travel back into CDP, where a
 * malformed selector simply fails a rung.
 */

import {sanitizeUntrusted} from '../perception/refs.js';

// ─── CDP command port ───────────────────────────────────────────────────────────

/**
 * The narrow command surface this module needs: one correlated
 * `send(method, params) → response payload`. `CdpSession.send` satisfies
 * this structurally; tests install a scripted fake.
 */
export type CdpCommandPort = {
	send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
};

// ─── CDP payload views (validated at each read) ────────────────────────────────

/** `Runtime.evaluate` response view. */
export type CdpEvaluateResult = {result?: unknown; exceptionDetails?: unknown};

/** `DOM.getDocument` response view. */
export type CdpGetDocumentResult = {root?: unknown};

/** `DOM.querySelector` response view (nodeId 0 = not found). */
export type CdpQuerySelectorResult = {nodeId?: unknown};

/** `DOM.describeNode` response view. */
export type CdpDescribeNodeResult = {node?: unknown};

/** `DOM.resolveNode` response view. */
export type CdpResolveNodeResult = {object?: unknown};

/** `Runtime.callFunctionOn` response view. */
export type CdpCallFunctionOnResult = {result?: unknown};

/** Is `value` a plain object (not null, not an array)? */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ─── Element caps (same defaults as the v1 browser snapshot) ────────────────────

/** Default snapshot size; mirrors the v1 browser_snapshot default. */
export const CDP_DEFAULT_MAX_ELEMENTS = 80;

/** Hard snapshot ceiling; mirrors the v1 browser_snapshot cap. */
export const CDP_HARD_CAP_MAX_ELEMENTS = 200;

// ─── The in-page collection script ───────────────────────────────────────────────

/**
 * The interactive-element selector list, identical to the v1 snapshot's
 * (tools/browser.helpers.ts) so both sources list the same elements.
 */
const CDP_INTERACTIVE_SELECTOR = [
	'a[href]',
	'button',
	'input',
	'select',
	'textarea',
	'[role="button"]',
	'[role="link"]',
	'[role="tab"]',
	'[role="menuitem"]',
	'[role="checkbox"]',
	'[role="combobox"]',
	'[onclick]',
	'[contenteditable="true"]',
	'[contenteditable=""]',
].join(',');

/**
 * The one text-extraction expression, shared verbatim by the collection
 * script (as `textOf`) and the ladder's text-verify function
 * ({@link CDP_VERIFY_TEXT_FN}) so a recorded text and a re-read text can
 * never disagree about how text is derived. Text is capped at 80 code
 * points on both paths.
 */
const RAW_TEXT_EXPRESSION = '(el.innerText || el.textContent || el.value || el.getAttribute(\'aria-label\') || el.getAttribute(\'placeholder\') || el.getAttribute(\'title\') || \'\').trim()';

/**
 * `Runtime.callFunctionOn` declaration that reads an element's text with
 * the shared extraction (receiver = the node).
 */
export const CDP_VERIFY_TEXT_FN = `function () { var el = this; var t = ${RAW_TEXT_EXPRESSION}; return t.length > 80 ? t.slice(0, 80) + '…' : t; }`;

/** `Runtime.callFunctionOn` declaration: is the receiver still connected to the DOM? */
export const CDP_IS_CONNECTED_FN = 'function () { return this.isConnected === true; }';

/**
 * Build the in-page collection script. It returns a JSON string
 * `{elements: [...]}` (or `{error, elements: []}` on failure — the v1
 * convention) where each element carries:
 *
 * - `tag`, `text`, `selector` — a unique CSS path (id anchor when present,
 *   otherwise a `tag:nth-of-type(...)` chain, depth-capped),
 * - `redacted` for password/OTP/secret-looking fields, whose values are
 *   never read — only static label attributes, exactly like the v1 rules,
 * - optional `role` / `type` / `disabled`.
 *
 * Visibility filtering matches the v1 snapshot (connected, non-empty box,
 * not display:none / visibility:hidden / opacity:0).
 */
export function buildCdpCollectScript(maxElements: number): string {
	const capped = Math.min(Math.max(1, maxElements), CDP_HARD_CAP_MAX_ELEMENTS);
	return `(function () {
  try {
    var MAX = ${capped};
    var SELECTOR = ${JSON.stringify(CDP_INTERACTIVE_SELECTOR)};
    var SECRET_RE = /otp|one[\\s_-]?time[\\s_-]?code|pass(word|phrase)|secret|token|api[\\s_-]?key|credential|private[\\s_-]?key/i;

    function isSecretEl(el) {
      try {
        var type = (el.getAttribute('type') || '').toLowerCase();
        if (type === 'password') return true;
        var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        if (ac.indexOf('cc-') === 0) return true;
        if (ac === 'one-time-code') return true;
        var hints = [el.getAttribute('name') || '', el.getAttribute('id') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', ac].join(' ').toLowerCase();
        if (SECRET_RE.test(hints)) return true;
        return false;
      } catch (e) { return false; }
    }

    function textOf(el) {
      try {
        if (isSecretEl(el)) {
          // Değeri ASLA okuma — yalnızca statik label attribute'ları
          var label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim();
          return label.length > 80 ? label.slice(0, 80) + '…' : label;
        }
        var t = ${RAW_TEXT_EXPRESSION};
        return t.length > 80 ? t.slice(0, 80) + '…' : t;
      } catch (e) { return ''; }
    }

    function visible(el) {
      try {
        if (!el.isConnected) return false;
        var r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        var style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        return true;
      } catch (e) { return true; }
    }

    function cssEscape(value) {
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
      return String(value).replace(/([^\\w-])/g, '\\\\$1');
    }

    function buildSelector(el) {
      var parts = [];
      var node = el;
      var depth = 0;
      while (node && node.nodeType === 1 && depth < 8) {
        var tag = node.tagName.toLowerCase();
        if (node.id) { parts.unshift(tag + '#' + cssEscape(node.id)); break; }
        var nth = 1;
        var sib = node;
        while ((sib = sib.previousElementSibling)) { if (sib.tagName === node.tagName) nth++; }
        parts.unshift(tag + ':nth-of-type(' + nth + ')');
        node = node.parentElement;
        depth++;
      }
      return parts.join(' > ');
    }

    var all = Array.prototype.slice.call(document.querySelectorAll(SELECTOR), 0, MAX);
    var elements = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!visible(el)) continue;
      var entry = {
        tag: el.tagName.toLowerCase(),
        text: textOf(el),
        selector: buildSelector(el)
      };
      if (isSecretEl(el)) entry.redacted = true;
      var role = el.getAttribute('role');
      if (role) entry.role = role;
      if (el.type) entry.type = el.type;
      if (el.disabled) entry.disabled = true;
      elements.push(entry);
    }
    return JSON.stringify({elements: elements});
  } catch (e) {
    return JSON.stringify({error: String(e), elements: []});
  }
})()`;
}

// ─── Identities ────────────────────────────────────────────────────────────────

/**
 * Everything needed to re-find one page element, without keeping a live
 * JS handle to it: the DevTools `backendNodeId` (strongest, survives
 * context recreation while the node lives), a unique CSS path, and the
 * sanitised tag/text pair. `text`/`role`/`type` are sanitised
 * untrusted text; `selector` deliberately is not (it only ever travels
 * back into CDP, where a broken selector simply fails a rung).
 */
export type CdpElementIdentity = {
	/** DevTools DOM agent node handle; 0 = unknown (never recorded). */
	backendNodeId: number;
	/** Unique CSS path derived at snapshot time ('' when derivation failed). */
	selector: string;
	/** Sanitised tag name, e.g. 'button'. */
	tag: string;
	/** Sanitised visible text (label-only for redacted fields; '' when none). */
	text: string;
	/** Sanitised ARIA role, when the element had one. */
	role?: string | undefined;
	/** Sanitised input type, when the element had one. */
	type?: string | undefined;
	/** True for password/OTP/secret-looking fields; their values are never read. */
	redacted?: boolean | undefined;
};

/** One collected element as the in-page script reports it (pre-validation). */
type RawCollectedElement = {
	tag: string;
	text: string;
	selector: string;
	redacted?: boolean;
	role?: string;
	type?: string;
};

// ─── Collection ─────────────────────────────────────────────────────────────────

/**
 * Parse and validate the collection script's JSON envelope. Entries
 * without a tag and a selector are dropped rather than trusted.
 */
function parseCollectedPayload(value: unknown): readonly RawCollectedElement[] {
	if (typeof value !== 'string' || value === '') {
		throw new Error('CDP snapshot: the page payload is not a string.');
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error('CDP snapshot: the page payload is not valid JSON.');
	}

	if (!isRecord(parsed)) {
		throw new Error('CDP snapshot: the page payload is not an object.');
	}

	if (typeof parsed.error === 'string' && parsed.error !== '') {
		throw new Error(`CDP snapshot failed inside the page: ${parsed.error}`);
	}

	const list = parsed.elements as unknown[] | undefined;
	if (!Array.isArray(list)) {
		throw new Error('CDP snapshot: the page payload has no elements array.');
	}

	const elements: RawCollectedElement[] = [];
	for (const item of list) {
		if (!isRecord(item)) {
			continue;
		}

		const tag = typeof item.tag === 'string' ? item.tag : '';
		const text = typeof item.text === 'string' ? item.text : '';
		const selector = typeof item.selector === 'string' ? item.selector : '';
		if (tag === '' || selector === '') {
			continue;
		}

		const element: RawCollectedElement = {tag, text, selector};
		if (item.redacted === true) {
			element.redacted = true;
		}

		if (typeof item.role === 'string' && item.role !== '') {
			element.role = item.role;
		}

		if (typeof item.type === 'string' && item.type !== '') {
			element.type = item.type;
		}

		elements.push(element);
	}

	return elements;
}

/** Build a stored identity from a validated raw entry. */
function buildIdentity(element: RawCollectedElement, backendNodeId: number): CdpElementIdentity {
	const identity: CdpElementIdentity = {
		backendNodeId,
		selector: element.selector,
		tag: sanitizeUntrusted(element.tag),
		text: sanitizeUntrusted(element.text),
	};
	if (element.redacted === true) {
		identity.redacted = true;
	}

	if (element.role !== undefined) {
		identity.role = sanitizeUntrusted(element.role);
	}

	if (element.type !== undefined) {
		identity.type = sanitizeUntrusted(element.type);
	}

	return identity;
}

/**
 * Collect the page's interactive elements as identities. The flow is
 * pipelined (the per-element DOM commands all run concurrently over the
 * persistent session): one `Runtime.evaluate` for the in-page metadata,
 * one `DOM.getDocument` for the document root, then
 * `DOM.querySelector(selector)` + `DOM.describeNode` per element to mint
 * the `backendNodeId`. Elements whose described node name disagrees with
 * the in-page tag (the page changed mid-snapshot) are dropped rather than
 * recorded with a wrong handle.
 *
 * @throws on a failed evaluation, a failed envelope, or a missing DOM root.
 */
export async function collectCdpElements(port: CdpCommandPort, options: {maxElements?: number | undefined} = {}): Promise<readonly CdpElementIdentity[]> {
	const maxElements = Math.min(Math.max(1, options.maxElements ?? CDP_DEFAULT_MAX_ELEMENTS), CDP_HARD_CAP_MAX_ELEMENTS);

	const evaluation = await port.send<CdpEvaluateResult>('Runtime.evaluate', {
		expression: buildCdpCollectScript(maxElements),
		returnByValue: true,
		awaitPromise: true,
	});
	if (isRecord(evaluation.exceptionDetails)) {
		throw new Error('CDP snapshot: the in-page evaluation threw an exception.');
	}

	const value = isRecord(evaluation.result) ? evaluation.result.value : undefined;
	const raw = parseCollectedPayload(value).slice(0, maxElements);

	const document = await port.send<CdpGetDocumentResult>('DOM.getDocument', {depth: 0});
	const rootId = isRecord(document.root) && typeof document.root.nodeId === 'number' ? document.root.nodeId : 0;
	if (rootId === 0) {
		throw new Error('CDP snapshot: DOM.getDocument returned no root node id.');
	}

	const found = await Promise.all(raw.map(async (element) => port.send<CdpQuerySelectorResult>('DOM.querySelector', {nodeId: rootId, selector: element.selector})));
	const described = await Promise.all(found.map(async (result) => {
		const nodeId = isRecord(result) && typeof result.nodeId === 'number' ? result.nodeId : 0;
		if (nodeId === 0) {
			return undefined;
		}

		return port.send<CdpDescribeNodeResult>('DOM.describeNode', {nodeId});
	}));

	const identities: CdpElementIdentity[] = [];
	for (const [index, response] of described.entries()) {
		const element = raw[index];
		if (element === undefined || response === undefined) {
			continue;
		}

		const node = isRecord(response.node) ? response.node : undefined;
		const nodeName = node !== undefined && typeof node.nodeName === 'string' ? node.nodeName.toLowerCase() : '';
		if (node === undefined || nodeName !== element.tag) {
			continue; // sayfa anlık değişti — kaydı güvenli bırak
		}

		const backendNodeId = typeof node.backendNodeId === 'number' ? node.backendNodeId : 0;
		if (backendNodeId === 0) {
			continue;
		}

		identities.push(buildIdentity(element, backendNodeId));
	}

	return identities;
}

// ─── Ref assignment ─────────────────────────────────────────────────────────────

/** Process-global CDP snapshot id sequence; unique per server process. */
let nextCdpSnapshotSequence = 1;

/** Mint the next snapshot id: `cdp-<n>`. */
export function mintCdpSnapshotId(): string {
	const snapshotId = `cdp-${nextCdpSnapshotSequence}`;
	nextCdpSnapshotSequence += 1;
	return snapshotId;
}

/** Options accepted by {@link assignCdpRefs}. */
export type AssignCdpRefsOptions = {
	/** Explicit snapshot id; minted from the shared sequence when omitted. */
	snapshotId?: string;
};

/** One element with its ref: a row of a CDP snapshot. */
export type CdpRefEntry = {
	/** Stable ref within the snapshot: `c1`…`cN`. */
	ref: string;
	/** Re-find data for later resolution (copied away from the caller). */
	identity: CdpElementIdentity;
};

/** A whole CDP snapshot: its id plus the entries in document order. */
export type CdpRefAssignment = {
	snapshotId: string;
	entries: readonly CdpRefEntry[];
};

/**
 * Assign refs `c1..cN` over the identities in document order and mint
 * (or take) a snapshot id. Refs cover the FULL collected set — display
 * truncation never renumbers them, so a rendered line's `[cN]` always
 * agrees with the registry's `cN`.
 */
export function assignCdpRefs(identities: readonly CdpElementIdentity[], options: AssignCdpRefsOptions = {}): CdpRefAssignment {
	if (options.snapshotId !== undefined && (typeof options.snapshotId !== 'string' || options.snapshotId.trim() === '')) {
		throw new TypeError(`assignCdpRefs: snapshotId must be a non-empty string when given; received ${JSON.stringify(options.snapshotId)}.`);
	}

	const snapshotId = options.snapshotId ?? mintCdpSnapshotId();
	const entries = identities.map((identity, index) => ({
		ref: `c${index + 1}`,
		identity: {...identity},
	}));
	return {snapshotId, entries};
}

// ─── The re-match ladder ─────────────────────────────────────────────────────────

/** Which ladder rung re-found an element. */
export type CdpMatchKind = 'backendNodeId' | 'selector' | 'text';

/** Outcome of the final (text) rung: a hit, an ambiguity, or nothing. */
type TextRungOutcome =
	| {kind: 'matched'; identity: CdpElementIdentity}
	| {kind: 'ambiguous'; count: number}
	| {kind: 'miss'};

/**
 * Rung 1 — the recorded `backendNodeId` is still the same node:
 * `DOM.describeNode` proves the handle resolves, `DOM.resolveNode` hands
 * back a RemoteObject and `Runtime.callFunctionOn` checks
 * `isConnected`. A detached node (the usual post-navigation state) is
 * not connected and falls to the next rung. Any port error falls too —
 * rung failures are routine staleness, not fatal errors.
 */
async function tryMatchByBackendNodeId(port: CdpCommandPort, identity: CdpElementIdentity): Promise<boolean> {
	try {
		const described = await port.send<CdpDescribeNodeResult>('DOM.describeNode', {backendNodeId: identity.backendNodeId});
		if (!isRecord(described.node)) {
			return false;
		}

		const objectId = await resolveNodeId(port, identity.backendNodeId, 'backendNodeId');
		if (objectId === '') {
			return false;
		}

		const call = await port.send<CdpCallFunctionOnResult>('Runtime.callFunctionOn', {
			objectId,
			functionDeclaration: CDP_IS_CONNECTED_FN,
			returnByValue: true,
		});
		return isRecord(call.result) && call.result.value === true;
	} catch {
		// Tanıtıcı artık yok / DOM ajanı sıfırlandı → alt basamağa in.
		return false;
	}
}

/**
 * Rung 2 — the recorded CSS path finds exactly one node again:
 * `DOM.querySelector` → `DOM.describeNode`, tag verified against the
 * described node name. For non-redacted elements the current text is
 * re-read with the shared extractor and must still agree; a rebuilt page
 * that parked something different at the old position falls through
 * instead of clicking a lookalike. Redacted fields keep their label-only
 * text, so they verify by position + tag alone.
 */
async function tryMatchBySelector(port: CdpCommandPort, identity: CdpElementIdentity): Promise<number | null> {
	if (identity.selector === '') {
		return null;
	}

	try {
		const nodeId = await querySelectorByPath(port, identity.selector);
		if (nodeId === 0) {
			return null;
		}

		const described = await port.send<CdpDescribeNodeResult>('DOM.describeNode', {nodeId});
		const node = isRecord(described.node) ? described.node : undefined;
		const nodeName = node !== undefined && typeof node.nodeName === 'string' ? node.nodeName.toLowerCase() : '';
		if (node === undefined || nodeName !== identity.tag) {
			return null;
		}

		const backendNodeId = typeof node.backendNodeId === 'number' ? node.backendNodeId : 0;
		if (backendNodeId === 0) {
			return null;
		}

		if (identity.redacted === true || identity.text === '') {
			return backendNodeId;
		}

		const textAgrees = await verifyNodeText(port, nodeId, identity.text);
		return textAgrees ? backendNodeId : null;
	} catch {
		return null;
	}
}

/**
 * Rung 3 — a fresh collection finds the element by tag + text. Exactly
 * one match resolves through its own fresh backendNodeId; several
 * lookalikes report an ambiguity the caller must surface.
 */
async function tryMatchByText(port: CdpCommandPort, identity: CdpElementIdentity): Promise<TextRungOutcome> {
	if (identity.text === '') {
		return {kind: 'miss'};
	}

	let fresh: readonly CdpElementIdentity[];
	try {
		fresh = await collectCdpElements(port, {maxElements: CDP_HARD_CAP_MAX_ELEMENTS});
	} catch {
		return {kind: 'miss'};
	}

	const matches = fresh.filter((candidate) => candidate.tag === identity.tag && candidate.text === identity.text);
	if (matches.length === 0) {
		return {kind: 'miss'};
	}

	if (matches.length > 1) {
		return {kind: 'ambiguous', count: matches.length};
	}

	const match = matches[0];
	return match === undefined ? {kind: 'miss'} : {kind: 'matched', identity: match};
}

/** `DOM.querySelector` for a recorded CSS path; 0 = not found. */
async function querySelectorByPath(port: CdpCommandPort, selector: string): Promise<number> {
	const document = await port.send<CdpGetDocumentResult>('DOM.getDocument', {depth: 0});
	const rootId = isRecord(document.root) && typeof document.root.nodeId === 'number' ? document.root.nodeId : 0;
	if (rootId === 0) {
		return 0;
	}

	const found = await port.send<CdpQuerySelectorResult>('DOM.querySelector', {nodeId: rootId, selector});
	return isRecord(found) && typeof found.nodeId === 'number' ? found.nodeId : 0;
}

/** `DOM.resolveNode` for a nodeId/backendNodeId → RemoteObject id ('' on failure). */
async function resolveNodeId(port: CdpCommandPort, nodeId: number, key: 'nodeId' | 'backendNodeId'): Promise<string> {
	const resolved = await port.send<CdpResolveNodeResult>('DOM.resolveNode', {[key]: nodeId});
	return isRecord(resolved.object) && typeof resolved.object.objectId === 'string' ? resolved.object.objectId : '';
}

/** Re-read an element's text through the shared extractor and compare sanitised. */
async function verifyNodeText(port: CdpCommandPort, nodeId: number, expected: string): Promise<boolean> {
	const objectId = await resolveNodeId(port, nodeId, 'nodeId');
	if (objectId === '') {
		return false;
	}

	const call = await port.send<CdpCallFunctionOnResult>('Runtime.callFunctionOn', {
		objectId,
		functionDeclaration: CDP_VERIFY_TEXT_FN,
		returnByValue: true,
	});
	const value = isRecord(call.result) && typeof call.result.value === 'string' ? call.result.value : '';
	return sanitizeUntrusted(value) === expected;
}

// ─── The registry ───────────────────────────────────────────────────────────────

/** Default registry capacity; mirrors the UIA registry. */
export const DEFAULT_MAX_CDP_SNAPSHOTS = 8;

/** Options accepted by the {@link CdpRefRegistry} constructor. */
export type CdpRefRegistryOptions = {
	/** Maximum snapshots kept; the oldest are evicted first. Default: {@link DEFAULT_MAX_CDP_SNAPSHOTS}. */
	maxSnapshots?: number;
};

/** One recorded snapshot: ref → identity, copied away from the caller. */
type SnapshotRecord = {
	snapshotId: string;
	byRef: ReadonlyMap<string, CdpElementIdentity>;
};

/**
 * Result of {@link CdpRefRegistry.resolveRef}: the re-found element, or
 * the typed stale failure. The stale shape mirrors the frozen `ToolError`
 * contract (`STALE_REF` carries `suggestedNext`), so the tool layer can
 * lift it without translation.
 */
export type CdpResolveResult =
	| {ok: true; backendNodeId: number; matchedBy: CdpMatchKind; identity: CdpElementIdentity}
	| {ok: false; code: 'STALE_REF'; message: string; hint: string; suggestedNext: string};

/** Fixed next-step copy every stale result carries. */
export const TAKE_FRESH_CDP_SNAPSHOT_NEXT = 'Take a fresh CDP snapshot and use its new refs.';

/** The stale result builder, so every rung reports the same shape. */
function staleRef(message: string, hint: string): CdpResolveResult {
	return {
		ok: false, code: 'STALE_REF', message, hint, suggestedNext: TAKE_FRESH_CDP_SNAPSHOT_NEXT,
	};
}

/**
 * The process-side CDP ref memory: at most {@link DEFAULT_MAX_CDP_SNAPSHOTS}
 * snapshot tables, oldest evicted first, re-resolved against the live DOM
 * through the port on every lookup. Resolution never throws for a stale
 * ref — staleness is data, not a failure.
 */
export class CdpRefRegistry {
	private readonly snapshots = new Map<string, SnapshotRecord>();
	private readonly maxSnapshots: number;

	constructor(options: CdpRefRegistryOptions = {}) {
		if (options.maxSnapshots !== undefined && (!Number.isInteger(options.maxSnapshots) || options.maxSnapshots < 1)) {
			throw new TypeError(`CdpRefRegistry: maxSnapshots must be a positive integer when given; received ${options.maxSnapshots}.`);
		}

		this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_CDP_SNAPSHOTS;
	}

	/**
	 * Remember a snapshot's ref table. Identities are copied, so the
	 * caller cannot mutate what the registry trusts. Re-recording an id
	 * refreshes its recency.
	 */
	record(assignment: CdpRefAssignment): void {
		const byRef = new Map<string, CdpElementIdentity>();
		for (const {ref, identity} of assignment.entries) {
			byRef.set(ref, {...identity});
		}

		this.snapshots.delete(assignment.snapshotId);
		this.snapshots.set(assignment.snapshotId, {snapshotId: assignment.snapshotId, byRef});
		while (this.snapshots.size > this.maxSnapshots) {
			const oldest = this.snapshots.keys().next().value;
			if (oldest === undefined) {
				break;
			}

			this.snapshots.delete(oldest);
		}
	}

	/**
	 * Resolve a `(snapshotId, ref)` pair against the live page through the
	 * re-match ladder backendNodeId → selector → text. The ref is looked
	 * up only in its own snapshot's table — refs minted by another
	 * snapshot's numbering are rejected — and the returned
	 * `backendNodeId`/`identity` describe the CURRENT node (a re-found
	 * element may have a different backendNodeId than the recorded one).
	 */
	async resolveRef(port: CdpCommandPort, snapshotId: string, ref: string): Promise<CdpResolveResult> {
		const record = this.snapshots.get(snapshotId);
		if (record === undefined) {
			return staleRef(
				`Snapshot ${snapshotId} is not in the CDP ref registry (expired or never recorded).`,
				'The registry keeps only the most recent snapshots; refs never survive a server restart.',
			);
		}

		const identity = record.byRef.get(ref);
		if (identity === undefined) {
			return staleRef(
				`Ref ${ref} is not part of snapshot ${snapshotId}; refs are minted per snapshot and cannot be borrowed from another one.`,
				'Check the ref against the element listing the model last received.',
			);
		}

		const backendLive = await tryMatchByBackendNodeId(port, identity);
		if (backendLive) {
			return {
				ok: true, backendNodeId: identity.backendNodeId, matchedBy: 'backendNodeId', identity,
			};
		}

		const selectorBackendNodeId = await tryMatchBySelector(port, identity);
		if (selectorBackendNodeId !== null) {
			return {
				ok: true, backendNodeId: selectorBackendNodeId, matchedBy: 'selector', identity: {...identity, backendNodeId: selectorBackendNodeId},
			};
		}

		const textOutcome = await tryMatchByText(port, identity);
		if (textOutcome.kind === 'matched') {
			return {
				ok: true, backendNodeId: textOutcome.identity.backendNodeId, matchedBy: 'text', identity: textOutcome.identity,
			};
		}

		if (textOutcome.kind === 'ambiguous') {
			return staleRef(
				`Ref ${ref} (snapshot ${snapshotId}) matched ${textOutcome.count} current elements ambiguously by text.`,
				'The page now contains several lookalike elements; acting on a guess would be unsafe.',
			);
		}

		return staleRef(
			`Element "${identity.text}" (ref ${ref}, snapshot ${snapshotId}) is no longer present on the page.`,
			'The re-match ladder (backendNodeId, selector, text) found no counterpart.',
		);
	}
}
