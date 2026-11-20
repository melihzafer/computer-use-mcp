/**
 * Unit tests for the process-wide snapshot store (M5b).
 *
 * Pins the store contract the three M5b tools rely on: record/get/resolve
 * against the latest or an explicit snapshot id, the stale contract (an
 * expired or unknown snapshot is a stale ref, never a crash), lockstep
 * eviction of ref tables and element records, recency refresh on
 * re-record, and reset() for test isolation. Fixtures use the sidecar's
 * raw RuntimeId array shape (`number[]`).
 */
import {describe, expect, it} from 'vitest';
import {assignRefs, type PerceptionElement} from './refs.js';
import {SnapshotStore, snapshotStore} from './registry.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function element(overrides: Partial<PerceptionElement> = {}): PerceptionElement {
	const base: PerceptionElement = {
		runtimeId: [42, 1],
		name: 'Untitled',
		controlType: 'ControlType.Button',
		localizedControlType: 'button',
		automationId: '',
		bounds: {
			x: 0, y: 0, width: 80, height: 30,
		},
		enabled: true,
		hwnd: 4242,
	};
	return {...base, ...overrides};
}

const save = element({
	runtimeId: [42, 10], automationId: 'btnSave', name: 'Save', bounds: {
		x: 0, y: 100, width: 80, height: 30,
	},
});

const cancel = element({
	runtimeId: [42, 11], automationId: 'btnCancel', name: 'Cancel', bounds: {
		x: 100, y: 100, width: 80, height: 30,
	},
});

/** Record a snapshot into a store and return the stored record. */
function record(store: SnapshotStore, elements: readonly PerceptionElement[], snapshotId: string, controlTypes: readonly string[] = []): void {
	store.record(assignRefs(elements, {snapshotId}), {controlTypes});
}

// ─── record / get / latestSnapshotId ──────────────────────────────────────────

describe('SnapshotStore.record and get', () => {
	it('records a snapshot, tracks the latest id and hands back its elements', () => {
		const store = new SnapshotStore();
		expect(store.latestSnapshotId).toBeNull();
		expect(store.get(undefined)).toBeNull();

		record(store, [save, cancel], 'snap-a');
		expect(store.latestSnapshotId).toBe('snap-a');

		const latest = store.get(undefined);
		expect(latest?.snapshotId).toBe('snap-a');
		// Elemanlar atama sırasına göre (okuma düzeni) saklanır.
		expect(latest?.elements.map((entry) => entry.name)).toEqual(['Save', 'Cancel']);
		expect(latest?.assignment.entries.map((entry) => entry.ref)).toEqual(['e1', 'e2']);

		expect(store.get('snap-a')?.snapshotId).toBe('snap-a');
		expect(store.get('snap-nope')).toBeNull();
	});

	it('keeps control types trimmed and drops empty entries', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a', [' Button ', '', 'Edit']);
		expect(store.get('snap-a')?.controlTypes).toEqual(['Button', 'Edit']);
	});

	it('re-recording an id refreshes recency and updates the latest id', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');
		record(store, [cancel], 'snap-b');
		expect(store.latestSnapshotId).toBe('snap-b');

		record(store, [save], 'snap-a');
		expect(store.latestSnapshotId).toBe('snap-a');

		// Kayıt tazelendi: kapasite 1'de snap-a kalır, snap-b düşer.
		const capped = new SnapshotStore({maxSnapshots: 1});
		record(capped, [save], 'snap-a');
		record(capped, [cancel], 'snap-b');
		record(capped, [save], 'snap-a');
		expect(capped.get('snap-a')).not.toBeNull();
		expect(capped.get('snap-b')).toBeNull();
		expect(capped.latestSnapshotId).toBe('snap-a');
	});

	it('rejects a malformed assignment with a TypeError', () => {
		const store = new SnapshotStore();
		expect(() => store.record({snapshotId: '', entries: []})).toThrow(TypeError);
		expect(() => store.record({snapshotId: 'snap-a', entries: 'nope' as unknown as []})).toThrow(TypeError);
	});

	it('rejects a non-positive maxSnapshots with a TypeError', () => {
		expect(() => new SnapshotStore({maxSnapshots: 0})).toThrow(TypeError);
		expect(() => new SnapshotStore({maxSnapshots: 1.5})).toThrow(TypeError);
	});
});

// ─── resolve ───────────────────────────────────────────────────────────────────

describe('SnapshotStore.resolve', () => {
	it('resolves undefined as the latest snapshot via the re-match ladder', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');

		const resolved = store.resolve(undefined, 'e1', [save]);
		expect(resolved.ok).toBe(true);
		if (resolved.ok) {
			expect(resolved.element.name).toBe('Save');
			expect(resolved.matchedBy).toBe('runtimeId');
		}
	});

	it('resolves an explicit snapshot id, independent of the latest one', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');
		record(store, [cancel], 'snap-b');

		const explicit = store.resolve('snap-a', 'e1', [save]);
		expect(explicit.ok).toBe(true);

		// undefined → en son kayıt: e1 artık Cancel'ı işaret eder.
		const latest = store.resolve(undefined, 'e1', [cancel]);
		expect(latest.ok).toBe(true);
		if (latest.ok) {
			expect(latest.element.name).toBe('Cancel');
		}
	});

	it('falls through the ladder to automationId when runtimeIds change', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');

		const rebuilt = element({
			runtimeId: [42, 9999], automationId: 'btnSave', name: 'Save', bounds: {
				x: 0, y: 100, width: 80, height: 30,
			},
		});
		const resolved = store.resolve('snap-a', 'e1', [rebuilt]);
		expect(resolved.ok).toBe(true);
		if (resolved.ok) {
			expect(resolved.matchedBy).toBe('automationId');
		}
	});

	it('answers a typed STALE_REF for an unknown snapshot id', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');

		const resolved = store.resolve('snap-nope', 'e1', [save]);
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.code).toBe('STALE_REF');
			expect(resolved.message).toContain('not in the ref registry');
			expect(resolved.suggestedNext).toContain('fresh snapshot');
		}
	});

	it('answers a typed STALE_REF for a ref minted by another snapshot', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');

		const resolved = store.resolve('snap-a', 'e2', [save]);
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.code).toBe('STALE_REF');
			expect(resolved.message).toContain('not part of snapshot');
		}
	});

	it('answers a typed STALE_REF when no snapshot has been taken yet', () => {
		const store = new SnapshotStore();
		const resolved = store.resolve(undefined, 'e1', [save]);
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.code).toBe('STALE_REF');
			expect(resolved.message).toContain('No snapshot has been taken yet');
			expect(resolved.suggestedNext).toContain('fresh snapshot');
		}
	});

	it('answers a typed STALE_REF when the element is gone from the current window', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');

		const resolved = store.resolve('snap-a', 'e1', [cancel]);
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.code).toBe('STALE_REF');
			expect(resolved.message).toContain('no longer present');
		}
	});

	it('refuses an ambiguous re-match with a typed STALE_REF', () => {
		const store = new SnapshotStore();
		// Kayıtlı kimlik: runtimeId'ler yenilenmiş, automationId yok —
		// roleName rung'ı iki adayda birden eşleşmeli.
		const oldRow = element({
			runtimeId: [7, 7], name: 'Row', automationId: '', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		});
		const row = element({
			runtimeId: [42, 1], name: 'Row', automationId: '', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		});
		const rowTwin = element({
			runtimeId: [42, 2], name: 'Row', automationId: '', bounds: {
				x: 0, y: 50, width: 10, height: 10,
			},
		});
		record(store, [oldRow], 'snap-a');

		const resolved = store.resolve('snap-a', 'e1', [row, rowTwin]);
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.code).toBe('STALE_REF');
			expect(resolved.message).toContain('ambiguously');
		}
	});
});

// ─── Eviction lockstep ─────────────────────────────────────────────────────────

describe('SnapshotStore eviction', () => {
	it('evicts the oldest snapshot from ref tables AND element records together', () => {
		const store = new SnapshotStore({maxSnapshots: 2});
		record(store, [save], 'snap-a');
		record(store, [cancel], 'snap-b');
		record(store, [save], 'snap-c');

		expect(store.get('snap-a')).toBeNull();
		expect(store.get('snap-b')?.snapshotId).toBe('snap-b');
		expect(store.get('snap-c')?.snapshotId).toBe('snap-c');
		expect(store.latestSnapshotId).toBe('snap-c');

		// Kimlik tablosu da lockstep düşmüş: snap-a artık STALE_REF.
		const resolved = store.resolve('snap-a', 'e1', [save]);
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.code).toBe('STALE_REF');
			expect(resolved.message).toContain('not in the ref registry');
		}
	});
});

// ─── reset ─────────────────────────────────────────────────────────────────────

describe('SnapshotStore.reset', () => {
	it('forgets every record, id and ref table', () => {
		const store = new SnapshotStore();
		record(store, [save], 'snap-a');
		expect(store.latestSnapshotId).toBe('snap-a');

		store.reset();
		expect(store.latestSnapshotId).toBeNull();
		expect(store.get('snap-a')).toBeNull();
		const resolved = store.resolve(undefined, 'e1', [save]);
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.message).toContain('No snapshot has been taken yet');
		}
	});
});

// ─── The process-wide singleton ─────────────────────────────────────────────────

describe('snapshotStore singleton', () => {
	it('is a SnapshotStore instance shared process-wide', () => {
		expect(snapshotStore).toBeInstanceOf(SnapshotStore);
	});
});
