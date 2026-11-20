/**
 * The model-facing snapshot renderer (M5b).
 *
 * `renderSnapshot(elements, options)` turns one sidecar enumeration into
 * compact text: a header carrying the `snapshot_id`, one line per listed
 * element (`- button "Save" [e12] disabled`), optional added/removed/
 * changed sections when a previous snapshot is supplied, and a truncation
 * footer when listing dropped anything.
 *
 * Trust rules, all enforced here:
 *
 * - Refs come from {@link assignRefs} over the FULL element set in
 *   deterministic order, and are never renumbered by filtering or
 *   truncation — the `[eN]` on a rendered line is exactly the registry's
 *   `eN` for that snapshot_id.
 * - Every name, title and value is untrusted UI text: sanitised (bidi and
 *   zero-width stripped, newlines/tabs collapsed, quotes normalised,
 *   `[eN]`-like tokens neutralised to fullwidth brackets) and printed
 *   inside `"…"`. The only ASCII `[eN]` tokens in the output are the refs
 *   this renderer appended, so a window title or button label can never
 *   spoof a clickable ref.
 * - Password/secret fields (payload `IsPassword` flag, or role/name
 *   heuristics) render as `[secret]` with no value at all; the diff never
 *   leaks their old values either.
 * - The `since` diff matches previous to current by the identity ladder
 *   runtimeId → automationId → role+name (bounds deliberately excluded —
 *   an element that merely moved is not "changed") and still lists every
 *   current element with its current ref, so the model can always act.
 *
 * Pure: no I/O, no clock; the snapshot id is minted from the shared
 * sequence in refs.ts when not supplied.
 */
import {
	assignRefs,
	buildIdentity,
	isSecretField,
	runtimeIdKey,
	sanitizeUntrusted,
	type ElementIdentity,
	type PerceptionElement,
	type RefEntry,
} from './refs.js';

/** Options accepted by {@link renderSnapshot}. */
export type RenderSnapshotOptions = {
	/** Explicit snapshot id; minted from the shared sequence when omitted. */
	snapshotId?: string;
	/** Window title for the header line (untrusted — sanitised like a name). */
	windowTitle?: string;
	/** Case-insensitive name-substring filter; matching elements are the ones listed. */
	query?: string;
	/** Cap on listed lines; the truncation footer reports the real counts. */
	maxElements?: number;
	/** Elements of the previous snapshot, for the added/removed/changed diff. */
	since?: readonly PerceptionElement[];
};

/** One previous-snapshot element with its derived identity. */
type PreviousElement = {
	element: PerceptionElement;
	identity: ElementIdentity;
};

/** The three-way outcome of comparing a current snapshot with a baseline. */
type SnapshotDiff = {
	added: readonly RefEntry[];
	removed: readonly PreviousElement[];
	changed: readonly {entry: RefEntry; previous: PreviousElement; details: readonly string[]}[];
};

/**
 * Match current entries against previous elements with the identity
 * ladder runtimeId → automationId → role+name, greedily by rung so two
 * unnamed lookalikes cannot steal each other's pairing. Bounds are
 * deliberately excluded: an element that merely moved is not "changed".
 */
function diffSnapshots(current: readonly RefEntry[], previousElements: readonly PerceptionElement[]): SnapshotDiff {
	type Candidate = {entry: RefEntry; match: PreviousElement | null};
	const candidates: Candidate[] = current.map((entry) => ({entry, match: null}));
	type PreviousSlot = PreviousElement & {consumed: boolean};
	const previous: PreviousSlot[] = previousElements.map((element) => ({
		element,
		identity: buildIdentity(element),
		consumed: false,
	}));

	for (const candidate of candidates) {
		const key = runtimeIdKey(candidate.entry.identity.runtimeId);
		if (key === '') {
			continue;
		}

		const slot = previous.find((p) => !p.consumed && runtimeIdKey(p.identity.runtimeId) === key);
		if (slot !== undefined) {
			slot.consumed = true;
			candidate.match = slot;
		}
	}

	for (const candidate of candidates) {
		if (candidate.match !== null) {
			continue;
		}

		const {automationId} = candidate.entry.identity;
		if (automationId === '') {
			continue;
		}

		const slot = previous.find((p) => !p.consumed && p.identity.automationId === automationId);
		if (slot !== undefined) {
			slot.consumed = true;
			candidate.match = slot;
		}
	}

	for (const candidate of candidates) {
		if (candidate.match !== null) {
			continue;
		}

		const {role, name} = candidate.entry.identity;
		if (name === '') {
			continue;
		}

		const slot = previous.find((p) => !p.consumed && p.identity.name === name && p.identity.role === role);
		if (slot !== undefined) {
			slot.consumed = true;
			candidate.match = slot;
		}
	}

	const added = candidates.filter((candidate) => candidate.match === null).map((candidate) => candidate.entry);
	const removed = previous.filter((slot) => !slot.consumed).map(({element, identity}) => ({element, identity}));
	const changed: {entry: RefEntry; previous: PreviousElement; details: readonly string[]}[] = [];
	for (const candidate of candidates) {
		if (candidate.match === null) {
			continue;
		}

		const details = changeDetails(candidate.match, candidate.entry);
		if (details.length > 0) {
			changed.push({entry: candidate.entry, previous: candidate.match, details});
		}
	}

	return {added, removed, changed};
}

/** Human-readable differences between a matched previous/current pair. */
function changeDetails(previous: PreviousElement, entry: RefEntry): string[] {
	const details: string[] = [];
	const previousElement = previous.element;
	const {element} = entry;
	if (previous.identity.name !== entry.identity.name) {
		details.push(`name "${previous.identity.name}" -> "${entry.identity.name}"`);
	}

	const secret = isSecretField(previousElement) || isSecretField(element);
	const previousValue = typeof previousElement.value === 'string' ? previousElement.value : null;
	const currentValue = typeof element.value === 'string' ? element.value : null;
	if (previousValue !== currentValue && (previousValue !== null || currentValue !== null)) {
		details.push(secret
			? 'value changed (secret)'
			: `value "${sanitizeUntrusted(previousValue ?? '')}" -> "${sanitizeUntrusted(currentValue ?? '')}"`);
	}

	if (previousElement.enabled !== element.enabled) {
		details.push(element.enabled ? 'disabled -> enabled' : 'enabled -> disabled');
	}

	if (element.selected === true && previousElement.selected !== true) {
		details.push('now selected');
	}

	if (previousElement.selected === true && element.selected !== true) {
		details.push('no longer selected');
	}

	if (element.expanded === true && previousElement.expanded !== true) {
		details.push('now expanded');
	}

	if (previousElement.expanded === true && element.expanded !== true) {
		details.push('no longer expanded');
	}

	return details;
}

/** One listing line: `- role "name" [eN] <states> = "value"`. */
function renderEntryLine(entry: RefEntry): string {
	const {element, identity, ref} = entry;
	const parts: string[] = [`- ${identity.role} "${identity.name}" [${ref}]`];
	if (!element.enabled) {
		parts.push('disabled');
	}

	if (element.focused === true) {
		parts.push('focused');
	}

	if (element.selected === true) {
		parts.push('selected');
	}

	if (element.expanded === true) {
		parts.push('expanded');
	}

	// Gizli alanların değeri hiç yazılmaz — boş dahi olsa.
	if (!isSecretField(element) && typeof element.value === 'string' && element.value !== '') {
		parts.push(`= "${sanitizeUntrusted(element.value)}"`);
	}

	return parts.join(' ');
}

/** Fail fast on malformed options, in the repo's TypeError style. */
function validateRenderOptions(options: RenderSnapshotOptions): void {
	if (options.snapshotId !== undefined && (typeof options.snapshotId !== 'string' || options.snapshotId.trim() === '')) {
		throw new TypeError(`renderSnapshot: snapshotId must be a non-empty string when given; received ${JSON.stringify(options.snapshotId)}.`);
	}

	if (options.windowTitle !== undefined && typeof options.windowTitle !== 'string') {
		throw new TypeError('renderSnapshot: windowTitle must be a string when given.');
	}

	if (options.query !== undefined && typeof options.query !== 'string') {
		throw new TypeError('renderSnapshot: query must be a string when given.');
	}

	if (options.maxElements !== undefined && (!Number.isInteger(options.maxElements) || options.maxElements < 0)) {
		throw new TypeError(`renderSnapshot: maxElements must be a non-negative integer when given; received ${options.maxElements}.`);
	}

	if (options.since !== undefined && !Array.isArray(options.since)) {
		throw new TypeError('renderSnapshot: since must be an array of elements when given.');
	}
}

/**
 * Render one snapshot as text. Refs are assigned over the full element
 * set, so `query` and `maxElements` only choose which lines are listed —
 * a listed line's `[eN]` always matches the assignment a registry would
 * record for the same `snapshot_id`. The header always carries the
 * `snapshot_id` (explicit or minted); the truncation footer appears only
 * when at least one current element was not listed, and reports the
 * shown/total counts plus the query's matched count.
 */
export function renderSnapshot(elements: readonly PerceptionElement[], options: RenderSnapshotOptions = {}): string {
	validateRenderOptions(options);

	const assignment = assignRefs(elements, {
		...(options.snapshotId !== undefined ? {snapshotId: options.snapshotId} : {}),
	});
	const {entries} = assignment;
	const total = entries.length;

	const lines: string[] = [];
	const title = options.windowTitle !== undefined && options.windowTitle !== ''
		? ` (window "${sanitizeUntrusted(options.windowTitle)}")`
		: '';
	lines.push(`snapshot ${assignment.snapshotId}${title}: ${total} element${total === 1 ? '' : 's'}`);

	if (options.since !== undefined) {
		const diff = diffSnapshots(entries, options.since);
		const sections: string[] = [];
		if (diff.added.length > 0) {
			sections.push(`Added (${diff.added.length}):`);
			for (const entry of diff.added) {
				sections.push(renderEntryLine(entry));
			}
		}

		if (diff.removed.length > 0) {
			sections.push(`Removed (${diff.removed.length}):`);
			for (const removed of diff.removed) {
				sections.push(`- ${removed.identity.role} "${removed.identity.name}" (gone)`);
			}
		}

		if (diff.changed.length > 0) {
			sections.push(`Changed (${diff.changed.length}):`);
			for (const change of diff.changed) {
				sections.push(`- ${change.entry.identity.role} "${change.entry.identity.name}" [${change.entry.ref}] changed: ${change.details.join(', ')}`);
			}
		}

		if (sections.length === 0) {
			sections.push('No elements added, removed or changed since the previous snapshot.');
		}

		lines.push(...sections);
		lines.push('Elements:');
	}

	const query = options.query !== undefined && options.query !== '' ? options.query.toLowerCase() : null;
	const matched = query === null ? entries : entries.filter((entry) => entry.element.name.toLowerCase().includes(query));
	const cap = options.maxElements ?? Number.POSITIVE_INFINITY;
	const shown = matched.slice(0, cap);
	for (const entry of shown) {
		lines.push(renderEntryLine(entry));
	}

	if (shown.length < total) {
		let footer = `Truncated: showing ${shown.length} of ${total} element${total === 1 ? '' : 's'}.`;
		if (query !== null && matched.length < total) {
			footer += ` Query "${sanitizeUntrusted(options.query ?? '')}" matched ${matched.length}.`;
		}

		lines.push(footer);
	}

	return lines.join('\n');
}
