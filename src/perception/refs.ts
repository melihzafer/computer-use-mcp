/**
 * Element identity, ref assignment and the snapshot ref registry (M5b).
 *
 * The M5a sidecar enumerates a window as a flat list of UIA elements
 * (`SidecarUiaElement`: runtimeId, name, controlType, automationId,
 * bounds, enabled, hwnd). This module turns such a list into the
 * model-facing ref space:
 *
 * - {@link assignRefs} mints one `snapshot_id` (`snap-<n>`, a process-global
 *   sequence like the frame ids in core/session.ts) and assigns `e1..eN`
 *   over the elements in {@link deterministicOrder} — reading position
 *   first, identity keys as tiebreaks — so the same window state always
 *   produces the same refs no matter how the enumeration happened to walk
 *   the tree. Pure: identical elements + id → identical assignment, which
 *   is what lets the renderer and the registry derive the same refs
 *   independently.
 * - An {@link ElementIdentity} records what makes an element re-findable:
 *   runtimeId (the sidecar's raw `number[]`, compared through
 *   {@link runtimeIdKey} — never numeric assumptions), automationId, role,
 *   sanitised name, optional tree path and bounds. Secret fields never
 *   store their real name — the registry keeps only the `[secret]`
 *   marker, and no value is ever recorded at all.
 * - The re-match ladder (runtimeId → automationId → role+name → path →
 *   bounds) bridges two enumerations: UIA runtime ids change when a
 *   subtree is rebuilt, so a recorded ref re-resolves by the strongest key
 *   that still agrees with the live window. A rung that matches MORE than
 *   one current element refuses with `STALE_REF` — clicking a guessed
 *   lookalike is worse than asking for a fresh snapshot.
 * - {@link RefRegistry} is the process-side memory: snapshot_id →
 *   (ref → identity) tables, refs minted by another snapshot's numbering
 *   rejected, at most {@link DEFAULT_MAX_SNAPSHOTS} snapshots kept with
 *   the oldest evicted first.
 *
 * Pure and framework-free: no I/O, no clock, no crypto. Untrusted element
 * text (names, automation ids, paths) passes through
 * {@link sanitizeUntrusted} before it is stored or compared, so registry
 * entries are inert by construction.
 */
import type {SidecarRect, SidecarUiaElement} from '../platform/win/sidecarClient.js';

// ─── Element shape ─────────────────────────────────────────────────────────────

/**
 * One UIA element as the perception core consumes it: the sidecar's
 * validated {@link SidecarUiaElement} with `runtimeId` pinned to the
 * sidecar's raw array shape (`number[]`, e.g. `[42, 2363836]` — UIA
 * RuntimeIds are id sequences, and the perception core never assumes a
 * flattened number), plus the optional fields a richer enumeration (or a
 * test fixture) may attach. Every extra is optional, so a plain sidecar
 * result feeds straight in. The runtime also tolerates a PascalCase
 * `IsPassword` payload field, mirroring UIA's `IsPasswordProperty`, for
 * enumerations that serialise property names verbatim.
 */
export type PerceptionElement = Omit<SidecarUiaElement, 'runtimeId' | 'bounds'> & {
	/** Screen rect; the all-zero rect (never a real rect, see hasRealRect) when the sidecar reported `bounds:null`. */
	bounds: SidecarRect;
	/** UIA RuntimeId as the sidecar emits it — an array of numbers (e.g. `[42, 2363836]`); `[]` when unknown. */
	runtimeId: number[];
	/** UIA `IsPasswordProperty` — true for password/secret text fields. */
	isPassword?: boolean;
	/** True when the element holds keyboard focus. */
	focused?: boolean;
	/** True when selected (SelectionItemPattern.IsSelected). */
	selected?: boolean;
	/** True when expanded (ExpandCollapsePattern). */
	expanded?: boolean;
	/** Current value (ValuePattern.Value); never rendered for secret fields. */
	value?: string;
	/** Tree path of the element, when the enumeration can report one ('' when not). */
	path?: string;
};

// ─── RuntimeId comparison key ───────────────────────────────────────────────────

/**
 * Canonical comparison key for a RuntimeId array: the numbers joined with
 * `|`, a separator that can never occur inside a number, so distinct
 * arrays always produce distinct keys. `''` (an empty array) means
 * unknown — it never matches, the way a flattened `0` never did.
 */
export function runtimeIdKey(runtimeId: readonly number[]): string {
	return runtimeId.join('|');
}

// ─── Untrusted-text sanitisation ───────────────────────────────────────────────

/**
 * Bidi controls and zero-width characters that an element name never
 * legitimately needs: directional marks that disguise spoofed text and
 * invisible joiners that smuggle content past a reader. Stripped, never
 * replaced.
 */
const INVISIBLE_CHARACTERS = /[\u061C\u200B-\u200D\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/gu;

/**
 * C0 controls and DEL: newlines, tabs and friends become one space.
 * Stripping control characters is this module's purpose, so the class
 * necessarily names them.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/gu;

/** Ref-token lookalikes: `[e12]`, `[E 12]` — anything that parses like a ref. */
const REF_TOKEN_PATTERN = /\[\s*[eE]\s*\d+\s*\]/gu;

/** Names, titles and values are capped to this many code points per line. */
export const MAX_UNTRUSTED_TEXT_LENGTH = 200;

/**
 * Make untrusted element text inert for the snapshot format:
 *
 * - bidi controls and zero-width characters are stripped;
 * - newlines, tabs and other control characters collapse into single
 *   spaces, so a name can never inject fake lines;
 * - embedded double quotes become single quotes, so the quoted span stays
 *   unambiguous (the renderer always prints untrusted text inside `"…"`);
 * - `[eN]`-like tokens switch to fullwidth brackets `［eN］`, so a window
 *   title or button label can never spoof a clickable ref;
 * - the result is capped at {@link MAX_UNTRUSTED_TEXT_LENGTH} code points.
 *
 * The output is therefore safe to embed inside quotes: no control
 * characters, no embedded `"`, and the only ASCII `[eN]` tokens in a
 * rendered snapshot are the refs the renderer itself appended.
 */
export function sanitizeUntrusted(text: string): string {
	const stripped = text
		.replace(INVISIBLE_CHARACTERS, '')
		.replace(CONTROL_CHARACTERS, ' ')
		.replace(/\s+/gu, ' ')
		.trim()
		.replaceAll('"', '\'');
	const neutralised = stripped.replace(REF_TOKEN_PATTERN, (token) => token.replaceAll('[', '［').replaceAll(']', '］'));
	if (neutralised.length <= MAX_UNTRUSTED_TEXT_LENGTH) {
		return neutralised;
	}

	return `${[...neutralised].slice(0, MAX_UNTRUSTED_TEXT_LENGTH).join('')}…`;
}

// ─── Secret-field detection ────────────────────────────────────────────────────

/**
 * Name fragments that mark a field as secret when no `IsPassword` flag
 * exists. Scoped to text-entry roles (or any element carrying a value) so
 * a pane or a button that merely mentions a secret word keeps its name.
 */
const SECRET_NAME_PATTERN = /(password|passcode|passphrase|one[-\s_]?time[-\s_]?code|otp|secret|token|credential|api[-\s_]?key|private[-\s_]?key)/iu;

/** Roles that can hold typed text. */
const TEXT_ENTRY_ROLES: ReadonlySet<string> = new Set(['edit', 'custom']);

/** Marker substituted for the name of a secret field; its value is never shown. */
export const SECRET_MARKER = '[secret]';

/**
 * Minimal structural view of an enumeration that serialises UIA property
 * names verbatim: `IsPasswordProperty` arrives as PascalCase `IsPassword`.
 */
type PascalCasePasswordPayload = {IsPassword?: boolean};

/**
 * True when the element is a password/secret field. Trust the payload
 * flag first (`isPassword`, tolerated as PascalCase `IsPassword`); without
 * a flag, fall back to role/name heuristics for text-entry controls and
 * value-carrying elements.
 */
export function isSecretField(element: PerceptionElement): boolean {
	if (element.isPassword === true || (element as PascalCasePasswordPayload).IsPassword === true) {
		return true;
	}

	if (!SECRET_NAME_PATTERN.test(element.name)) {
		return false;
	}

	// İsim ipucu bulundu: yalnızca metin girişi rolleri veya değerli alanlar redakte.
	const role = shortControlType(element.controlType, element.localizedControlType);
	return TEXT_ENTRY_ROLES.has(role) || typeof element.value === 'string';
}

// ─── Roles and identity ─────────────────────────────────────────────────────────

/**
 * Compact role for rendering and matching: `ControlType.Button` and
 * `Button` both become `button`; an empty control type falls back to the
 * localized label; a fully empty element reports `element`. The result is
 * sanitised — a role is printed unquoted in the snapshot format, so it
 * must be inert too.
 */
export function shortControlType(controlType: string, localizedControlType = ''): string {
	const base = controlType.replace(/^ControlType\./u, '').trim();
	const fallback = localizedControlType.trim();
	const role = (base !== '' ? base : fallback).toLowerCase();
	return role === '' ? 'element' : sanitizeUntrusted(role);
}

/**
 * Everything needed to re-find an element later, without keeping a live
 * reference to it: the ladder keys plus bounds. `name` is sanitised and —
 * for secret fields — is the {@link SECRET_MARKER}; no element value is
 * ever part of an identity.
 */
export type ElementIdentity = {
	/** UIA RuntimeId as the sidecar emits it (a `number[]`), copied away from the caller. */
	runtimeId: number[];
	/** Sanitised AutomationId ('' when UIA reported none). */
	automationId: string;
	/** Compact role, e.g. 'button' or 'edit'. */
	role: string;
	/** Sanitised name, or {@link SECRET_MARKER} for secret fields. */
	name: string;
	/** Sanitised tree path ('' when the enumeration has no paths). */
	path: string;
	/** BoundingRectangle in physical screen pixels, copied away from the caller. */
	bounds: SidecarRect;
};

/** Derive the identity of one element; pure, copies nested bounds and the runtimeId array. */
export function buildIdentity(element: PerceptionElement): ElementIdentity {
	return {
		runtimeId: [...element.runtimeId],
		automationId: sanitizeUntrusted(element.automationId),
		role: shortControlType(element.controlType, element.localizedControlType),
		name: isSecretField(element) ? SECRET_MARKER : sanitizeUntrusted(element.name),
		path: sanitizeUntrusted(element.path ?? ''),
		bounds: {
			x: element.bounds.x,
			y: element.bounds.y,
			width: element.bounds.width,
			height: element.bounds.height,
		},
	};
}

// ─── Deterministic ordering ─────────────────────────────────────────────────────

/** True when bounds form a real, finite, non-empty rectangle. */
export function hasRealRect(bounds: SidecarRect): boolean {
	return Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
		&& Number.isFinite(bounds.width) && Number.isFinite(bounds.height)
		&& bounds.width > 0 && bounds.height > 0;
}

/** Non-finite axes sort to the end of their group instead of producing NaN. */
const axisKey = (value: number): number => (Number.isFinite(value) ? value : Number.POSITIVE_INFINITY);

/** Full tiebreak chain: the same element set orders identically regardless of input order. */
function compareElements(a: PerceptionElement, b: PerceptionElement): number {
	const aReal = hasRealRect(a.bounds);
	const bReal = hasRealRect(b.bounds);
	if (aReal !== bReal) {
		return aReal ? -1 : 1;
	}

	const ay = axisKey(a.bounds.y);
	const by = axisKey(b.bounds.y);
	if (ay !== by) {
		return ay < by ? -1 : 1;
	}

	const ax = axisKey(a.bounds.x);
	const bx = axisKey(b.bounds.x);
	if (ax !== bx) {
		return ax < bx ? -1 : 1;
	}

	const aRuntime = runtimeIdKey(a.runtimeId);
	const bRuntime = runtimeIdKey(b.runtimeId);
	if (aRuntime !== bRuntime) {
		return aRuntime < bRuntime ? -1 : 1;
	}

	if (a.automationId !== b.automationId) {
		return a.automationId < b.automationId ? -1 : 1;
	}

	if (a.name !== b.name) {
		return a.name < b.name ? -1 : 1;
	}

	if (a.controlType !== b.controlType) {
		return a.controlType < b.controlType ? -1 : 1;
	}

	return 0;
}

/**
 * One total, content-determined order for a snapshot: reading position
 * (top to bottom, left to right), degenerate/empty bounds last, identity
 * keys as tiebreaks. Refs are assigned in this order, so the model reads
 * the element list the way it would read the screen.
 */
export function deterministicOrder(elements: readonly PerceptionElement[]): PerceptionElement[] {
	return [...elements].sort(compareElements);
}

// ─── Ref assignment ─────────────────────────────────────────────────────────────

/** Process-global snapshot id sequence; unique per server process, like frame ids. */
let nextSnapshotSequence = 1;

/** Mint the next snapshot id: `snap-<n>`. */
export function mintSnapshotId(): string {
	const snapshotId = `snap-${nextSnapshotSequence}`;
	nextSnapshotSequence += 1;
	return snapshotId;
}

/** Options accepted by {@link assignRefs}. */
export type AssignRefsOptions = {
	/** Explicit snapshot id; minted from the shared sequence when omitted. */
	snapshotId?: string;
};

/** One element with its ref and identity: a row of a snapshot. */
export type RefEntry = {
	/** Stable ref within the snapshot: `e1`…`eN`. */
	ref: string;
	/** The element itself (aliased, never copied — the caller owns mutation). */
	element: PerceptionElement;
	/** Re-find data for later resolution. */
	identity: ElementIdentity;
};

/** A whole snapshot: its id plus the deterministically ordered entries. */
export type RefAssignment = {
	snapshotId: string;
	entries: readonly RefEntry[];
};

/**
 * Assign refs `e1..eN` over the elements in {@link deterministicOrder}
 * and mint (or take) a snapshot id. Refs cover the FULL element set —
 * display truncation or filtering never renumbers them, so a rendered
 * line's `[eN]` always agrees with the registry's `eN`.
 */
export function assignRefs(elements: readonly PerceptionElement[], options: AssignRefsOptions = {}): RefAssignment {
	if (options.snapshotId !== undefined && (typeof options.snapshotId !== 'string' || options.snapshotId.trim() === '')) {
		throw new TypeError(`assignRefs: snapshotId must be a non-empty string when given; received ${JSON.stringify(options.snapshotId)}.`);
	}

	const snapshotId = options.snapshotId ?? mintSnapshotId();
	const entries: RefEntry[] = deterministicOrder(elements).map((element, index) => ({
		ref: `e${index + 1}`,
		element,
		identity: buildIdentity(element),
	}));
	return {snapshotId, entries};
}

// ─── The re-match ladder ────────────────────────────────────────────────────────

/** Which ladder rung re-found an element. */
export type RefMatchKind = 'runtimeId' | 'automationId' | 'roleName' | 'path' | 'bounds';

/** One rung: a predicate over the recorded identity and a candidate identity. */
type Rung = {
	kind: RefMatchKind;
	matches: (target: ElementIdentity, candidate: ElementIdentity) => boolean;
};

/** The ladder, strongest key first. Empty/unknown keys never match. */
const RUNGS: readonly Rung[] = [
	{
		kind: 'runtimeId',
		matches(target, candidate) {
			const key = runtimeIdKey(target.runtimeId);
			return key !== '' && key === runtimeIdKey(candidate.runtimeId);
		},
	},
	{
		kind: 'automationId',
		matches(target, candidate) {
			return target.automationId !== '' && target.automationId === candidate.automationId;
		},
	},
	{
		kind: 'roleName',
		matches(target, candidate) {
			return target.name !== '' && target.name === candidate.name && target.role === candidate.role;
		},
	},
	{
		kind: 'path',
		matches(target, candidate) {
			return target.path !== '' && target.path === candidate.path;
		},
	},
	{
		kind: 'bounds',
		matches(target, candidate) {
			return hasRealRect(target.bounds) && hasRealRect(candidate.bounds)
				&& target.bounds.x === candidate.bounds.x
				&& target.bounds.y === candidate.bounds.y
				&& target.bounds.width === candidate.bounds.width
				&& target.bounds.height === candidate.bounds.height;
		},
	},
];

/**
 * First ladder match for one element among a snapshot's entries — how a
 * SoM box gets the ref a snapshot already minted. The lookup identity is
 * built the same way every snapshot builds identities, so the rungs
 * compare like-for-like. Null when the element belongs to no entry.
 */
export function matchEntry(entries: readonly RefEntry[], element: PerceptionElement): RefEntry | null {
	const identity = buildIdentity(element);
	for (const rung of RUNGS) {
		for (const entry of entries) {
			if (rung.matches(identity, entry.identity)) {
				return entry;
			}
		}
	}

	return null;
}

// ─── The registry ───────────────────────────────────────────────────────────────

/** Default registry capacity: a short working set of recent snapshots. */
export const DEFAULT_MAX_SNAPSHOTS = 8;

/** Options accepted by the {@link RefRegistry} constructor. */
export type RefRegistryOptions = {
	/** Maximum snapshots kept; the oldest are evicted first. Default: {@link DEFAULT_MAX_SNAPSHOTS}. */
	maxSnapshots?: number;
};

/** One recorded snapshot: ref → identity, copied away from the caller. */
type SnapshotRecord = {
	snapshotId: string;
	byRef: ReadonlyMap<string, ElementIdentity>;
};

/**
 * Result of {@link RefRegistry.resolveRef}: the re-found element, or the
 * typed stale failure. The stale shape mirrors the frozen `ToolError`
 * contract (`STALE_REF` carries `suggestedNext`), so the M5b tool layer
 * can lift it without translation.
 */
export type ResolveRefResult =
	| {ok: true; element: PerceptionElement; identity: ElementIdentity; matchedBy: RefMatchKind}
	| {ok: false; code: 'STALE_REF'; message: string; hint: string; suggestedNext: string};

/** Fixed next-step copy every stale result carries. */
export const TAKE_FRESH_SNAPSHOT_NEXT = 'Take a fresh snapshot and select the element by its new ref.';

/**
 * The process-side ref memory: at most {@link DEFAULT_MAX_SNAPSHOTS}
 * snapshot tables, oldest evicted first. In-memory only — no I/O, no
 * clock; eviction is fail-safe for callers because a missing snapshot
 * resolves as a stale ref and the model takes a fresh snapshot.
 */
export class RefRegistry {
	private readonly snapshots = new Map<string, SnapshotRecord>();
	private readonly maxSnapshots: number;

	constructor(options: RefRegistryOptions = {}) {
		if (options.maxSnapshots !== undefined && (!Number.isInteger(options.maxSnapshots) || options.maxSnapshots < 1)) {
			throw new TypeError(`RefRegistry: maxSnapshots must be a positive integer when given; received ${options.maxSnapshots}.`);
		}

		this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
	}

	/**
	 * Remember a snapshot's ref table. Identities (and their bounds) are
	 * copied, so the caller cannot mutate what the registry trusts.
	 * Re-recording an id refreshes its recency.
	 */
	record(assignment: RefAssignment): void {
		const byRef = new Map<string, ElementIdentity>();
		for (const {ref, identity} of assignment.entries) {
			byRef.set(ref, {...identity, runtimeId: [...identity.runtimeId], bounds: {...identity.bounds}});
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
	 * Resolve a `(snapshot_id, ref)` pair against the current window
	 * enumeration. The ref is looked up only in its own snapshot's table —
	 * refs minted by another snapshot's numbering are rejected — and the
	 * recorded identity is then re-matched against `currentElements` rung
	 * by rung. A rung matching several current elements refuses, because a
	 * weak key cannot pick between lookalikes.
	 */
	resolveRef(snapshotId: string, ref: string, currentElements: readonly PerceptionElement[]): ResolveRefResult {
		const record = this.snapshots.get(snapshotId);
		if (record === undefined) {
			return {
				ok: false,
				code: 'STALE_REF',
				message: `Snapshot ${snapshotId} is not in the ref registry (expired or never recorded).`,
				hint: 'The registry keeps only the most recent snapshots; refs never survive a server restart.',
				suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
			};
		}

		const identity = record.byRef.get(ref);
		if (identity === undefined) {
			return {
				ok: false,
				code: 'STALE_REF',
				message: `Ref ${ref} is not part of snapshot ${snapshotId}; refs are minted per snapshot and cannot be borrowed from another one.`,
				hint: 'Check the ref against the element listing the model last received.',
				suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
			};
		}

		const candidates = currentElements.map((element) => ({element, identity: buildIdentity(element)}));
		for (const rung of RUNGS) {
			const matches = candidates.filter((candidate) => rung.matches(identity, candidate.identity));
			if (matches.length === 0) {
				continue;
			}

			if (matches.length > 1) {
				return {
					ok: false,
					code: 'STALE_REF',
					message: `Ref ${ref} (snapshot ${snapshotId}) matched ${matches.length} current elements ambiguously by ${rung.kind}.`,
					hint: 'The window now contains several lookalike elements; acting on a guess would be unsafe.',
					suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
				};
			}

			const match = matches[0];
			if (match !== undefined) {
				return {
					ok: true, element: match.element, identity: match.identity, matchedBy: rung.kind,
				};
			}
		}

		return {
			ok: false,
			code: 'STALE_REF',
			message: `Element "${identity.name}" (ref ${ref}, snapshot ${snapshotId}) is no longer present in the current window.`,
			hint: 'The re-match ladder (runtimeId, automationId, role+name, path, bounds) found no counterpart.',
			suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
		};
	}
}
