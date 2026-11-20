/**
 * Process-wide snapshot/ref memory for the M5b tool layer.
 *
 * refs.ts owns the pure half of the ref contract — deterministic
 * assignment, identities, the re-match ladder and the bounded
 * {@link RefRegistry}. This module owns the RUNTIME half: the memory the
 * `snapshot` / `act` / `wait` tools share across calls.
 *
 * - One {@link SnapshotStore} per server process ({@link snapshotStore}),
 *   wrapping the process's only {@link RefRegistry} singleton.
 * - Every freshly rendered snapshot is recorded with the elements its refs
 *   were minted over, so a later `snapshot {since}` can diff against it
 *   and `act` can re-enumerate with the same control-type filter.
 * - {@link SnapshotStore.latestSnapshotId} remembers the newest recorded
 *   snapshot; resolving with `undefined` means "the latest one".
 * - Eviction is lockstep: ref tables and element records share one
 *   capacity, so an id evicted from identities is gone from elements too
 *   — an expired snapshot resolves as a stale ref, fail-safe.
 *
 * Pure memory only: no I/O, no clock; the sidecar client appears solely
 * as types (the same import discipline as refs.ts).
 */
import {
	DEFAULT_MAX_SNAPSHOTS,
	RefRegistry,
	TAKE_FRESH_SNAPSHOT_NEXT,
	type PerceptionElement,
	type RefAssignment,
	type ResolveRefResult,
} from './refs.js';

/** Options accepted by {@link SnapshotStore.record}. */
export type RecordSnapshotOptions = {
	/**
	 * Control-type filter the enumeration used, trimmed and without empty
	 * entries. `act` re-sends exactly this list when it re-enumerates for
	 * the ref re-match, so the ladder sees the same candidate set the
	 * snapshot saw.
	 */
	controlTypes?: readonly string[];
};

/** One recorded snapshot: the ref assignment plus the elements behind it. */
export type StoredSnapshot = {
	/** The snapshot id refs in this record belong to. */
	readonly snapshotId: string;
	/** Ref table and identities (also recorded in the wrapped RefRegistry). */
	readonly assignment: RefAssignment;
	/** The elements the refs were minted over, in assignment order. */
	readonly elements: readonly PerceptionElement[];
	/** The sidecar control-type filter the enumeration used. */
	readonly controlTypes: readonly string[];
};

/** Options accepted by the {@link SnapshotStore} constructor. */
export type SnapshotStoreOptions = {
	/** Maximum snapshots kept, oldest evicted first. Default: {@link DEFAULT_MAX_SNAPSHOTS}. */
	maxSnapshots?: number;
};

/**
 * The process-side memory for the M5b tools: a bounded table of recorded
 * snapshots plus the {@link RefRegistry} that re-matches their refs
 * against a live enumeration. `undefined` as a snapshot id always means
 * "the latest recorded snapshot". A snapshot that was never recorded, or
 * was evicted, resolves as a stale ref — the caller fails safe by taking
 * a fresh snapshot.
 */
export class SnapshotStore {
	/** The newest recorded snapshot id; null before the first snapshot. */
	latestSnapshotId: string | null = null;
	private registry: RefRegistry;
	private readonly records = new Map<string, StoredSnapshot>();
	private readonly maxSnapshots: number;

	constructor(options: SnapshotStoreOptions = {}) {
		if (options.maxSnapshots !== undefined && (!Number.isInteger(options.maxSnapshots) || options.maxSnapshots < 1)) {
			throw new TypeError(`SnapshotStore: maxSnapshots must be a positive integer when given; received ${options.maxSnapshots}.`);
		}

		this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
		this.registry = new RefRegistry({maxSnapshots: this.maxSnapshots});
	}

	/**
	 * Remember one snapshot: its ref assignment goes into the wrapped
	 * {@link RefRegistry}, its elements and enumeration filter stay here.
	 * Re-recording an id refreshes its recency; the oldest snapshots are
	 * evicted first, in lockstep with the registry.
	 */
	record(assignment: RefAssignment, options: RecordSnapshotOptions = {}): StoredSnapshot {
		if (typeof assignment !== 'object' || assignment === null
			|| typeof assignment.snapshotId !== 'string' || assignment.snapshotId.trim() === ''
			|| !Array.isArray(assignment.entries)) {
			throw new TypeError('SnapshotStore.record: expected a RefAssignment with a non-empty snapshotId and an entries array.');
		}

		const controlTypes = (options.controlTypes ?? [])
			.map((controlType) => controlType.trim())
			.filter((controlType) => controlType !== '');
		const record: StoredSnapshot = {
			snapshotId: assignment.snapshotId,
			assignment,
			// Elemanlar atamanın içinden alınır: refs.snapshot çağrıcısının
			// verdiği dizinin aynısı, sırası atama sırası.
			elements: assignment.entries.map((entry) => entry.element),
			controlTypes,
		};

		this.registry.record(assignment);
		this.records.delete(record.snapshotId);
		this.records.set(record.snapshotId, record);
		while (this.records.size > this.maxSnapshots) {
			const oldest = this.records.keys().next().value;
			if (oldest === undefined) {
				break;
			}

			this.records.delete(oldest);
		}

		this.latestSnapshotId = record.snapshotId;
		return record;
	}

	/**
	 * The record for a snapshot id, or null when the id is unknown or the
	 * store is empty. `undefined` selects the latest recorded snapshot.
	 */
	get(snapshotId: string | undefined): StoredSnapshot | null {
		const id = snapshotId ?? this.latestSnapshotId;
		if (id === null) {
			return null;
		}

		return this.records.get(id) ?? null;
	}

	/**
	 * Resolve a `(snapshot_id, ref)` pair against a CURRENT enumeration
	 * of the same window: the recorded identity is re-matched rung by
	 * rung (runtimeId → automationId → role+name → path → bounds).
	 * `undefined` as the id means the latest snapshot; no snapshot at all
	 * is a stale result, never a crash.
	 */
	resolve(snapshotId: string | undefined, ref: string, currentElements: readonly PerceptionElement[]): ResolveRefResult {
		const id = snapshotId ?? this.latestSnapshotId;
		if (id === null) {
			return {
				ok: false,
				code: 'STALE_REF',
				message: 'No snapshot has been taken yet, so no ref can be resolved.',
				hint: 'Refs are minted by the snapshot tool; take one first.',
				suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
			};
		}

		return this.registry.resolveRef(id, ref, currentElements);
	}

	/** Forget every recorded snapshot (test isolation; production never calls this). */
	reset(): void {
		this.records.clear();
		this.registry = new RefRegistry({maxSnapshots: this.maxSnapshots});
		this.latestSnapshotId = null;
	}
}

/**
 * The process-wide store: the single {@link SnapshotStore} (and therefore
 * the single {@link RefRegistry}) every M5b tool call shares. Tests build
 * their own stores and inject them; production defaults to this one.
 */
export const snapshotStore = new SnapshotStore();
