/**
 * Unit tests for ref assignment and the snapshot ref registry (M5b).
 *
 * The re-match ladder is pinned rung by rung — each key is broken in turn
 * so the next rung must carry the resolution — plus the stale contract
 * (typed STALE_REF + suggestedNext), cross-snapshot rejection, ambiguity
 * refusal and the bounded registry. Fixtures use the sidecar's raw
 * RuntimeId array shape (`number[]`).
 */
import {describe, expect, it} from 'vitest';
import {
	DEFAULT_MAX_SNAPSHOTS,
	RefRegistry,
	assignRefs,
	buildIdentity,
	matchEntry,
	mintSnapshotId,
	runtimeIdKey,
	type PerceptionElement,
} from './refs.js';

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
		x: 0, y: 0, width: 80, height: 30,
	},
});

// ─── Ref assignment ────────────────────────────────────────────────────────────

describe('assignRefs', () => {
	it('assigns e1..eN in deterministic order regardless of input order', () => {
		const a = element({
			runtimeId: [42, 1], name: 'A', bounds: {
				x: 0, y: 10, width: 5, height: 5,
			},
		});
		const b = element({
			runtimeId: [42, 2], name: 'B', bounds: {
				x: 100, y: 10, width: 5, height: 5,
			},
		});
		const c = element({
			runtimeId: [42, 3], name: 'C', bounds: {
				x: 0, y: 50, width: 5, height: 5,
			},
		});
		const forward = assignRefs([a, b, c], {snapshotId: 'snap-1'});
		const scrambled = assignRefs([c, a, b], {snapshotId: 'snap-1'});
		expect(forward.entries.map((entry) => entry.ref)).toEqual(['e1', 'e2', 'e3']);
		expect(forward.entries.map((entry) => entry.element.name)).toEqual(['A', 'B', 'C']);
		expect(scrambled.entries.map((entry) => entry.element.name)).toEqual(['A', 'B', 'C']);
	});

	it('breaks ties by runtimeId key when position is identical', () => {
		const first = element({
			runtimeId: [1, 2], name: 'Tie', bounds: {
				x: 5, y: 5, width: 5, height: 5,
			},
		});
		const second = element({
			runtimeId: [1, 1], name: 'Tie', bounds: {
				x: 5, y: 5, width: 5, height: 5,
			},
		});
		const assignment = assignRefs([first, second], {snapshotId: 'snap-1'});
		expect(assignment.entries.map((entry) => entry.ref)).toEqual(['e1', 'e2']);
		expect(assignment.entries[0]?.element).toBe(second);
	});

	it('builds a full identity with copied bounds and runtimeId arrays', () => {
		const {entries} = assignRefs([save], {snapshotId: 'snap-1'});
		const first = entries[0];
		if (first === undefined) {
			throw new Error('missing entry');
		}

		expect(first.ref).toBe('e1');
		expect(first.identity).toEqual({
			runtimeId: [42, 10],
			automationId: 'btnSave',
			role: 'button',
			name: 'Save',
			path: '',
			bounds: {
				x: 0, y: 0, width: 80, height: 30,
			},
		});
		// Kimlik, elemanın nesnelerini paylaşmaz.
		expect(first.identity.bounds).not.toBe(save.bounds);
		expect(first.identity.runtimeId).not.toBe(save.runtimeId);
	});

	it('puts degenerate bounds after real ones', () => {
		const invisible = element({
			runtimeId: [0], name: 'Ghost', bounds: {
				x: 0, y: -9999, width: 0, height: 0,
			},
		});
		const visible = element({
			runtimeId: [1], name: 'Real', bounds: {
				x: 0, y: 500, width: 10, height: 10,
			},
		});
		const assignment = assignRefs([invisible, visible], {snapshotId: 'snap-1'});
		expect(assignment.entries.map((entry) => entry.element.name)).toEqual(['Real', 'Ghost']);
	});

	it('mints unique snapshot ids and honours explicit ones', () => {
		expect(mintSnapshotId()).toMatch(/^snap-\d+$/u);
		expect(mintSnapshotId()).not.toBe(mintSnapshotId());
		expect(assignRefs([save], {snapshotId: 'snap-explicit'}).snapshotId).toBe('snap-explicit');
		expect(() => assignRefs([save], {snapshotId: ''})).toThrow(TypeError);
	});
});

// ─── Identity helpers ─────────────────────────────────────────────────────────

describe('identity helpers', () => {
	it('runtimeIdKey joins arrays with a collision-free separator', () => {
		expect(runtimeIdKey([42, 2363836])).toBe('42|2363836');
		expect(runtimeIdKey([])).toBe('');
		expect(runtimeIdKey([42, 2363836])).not.toBe(runtimeIdKey([4223, 63836]));
	});

	it('stores the secret marker instead of a secret field name', () => {
		const secret = element({
			runtimeId: [7], name: 'Password', controlType: 'ControlType.Edit', localizedControlType: 'edit', isPassword: true, value: 'x', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		});
		expect(buildIdentity(secret).name).toBe('[secret]');
	});

	it('sanitises identity names', () => {
		expect(buildIdentity(element({
			name: 'na\u202eme', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		})).name).toBe('name');
	});

	it('matchEntry returns the first ladder match and null for strangers', () => {
		const a = element({
			runtimeId: [1], name: 'A', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		});
		const b = element({
			runtimeId: [2], name: 'B', bounds: {
				x: 0, y: 50, width: 10, height: 10,
			},
		});
		const {entries} = assignRefs([a, b], {snapshotId: 'snap-1'});
		expect(matchEntry(entries, a)?.ref).toBe('e1');
		expect(matchEntry(entries, b)?.ref).toBe('e2');
		const stranger = element({
			runtimeId: [99], name: 'Stranger', bounds: {
				x: 500, y: 500, width: 5, height: 5,
			},
		});
		expect(matchEntry(entries, stranger)).toBeNull();
	});
});

// ─── The re-match ladder ──────────────────────────────────────────────────────

describe('RefRegistry.resolveRef re-match ladder', () => {
	it('matches by runtimeId first', () => {
		const registry = new RefRegistry();
		registry.record(assignRefs([save], {snapshotId: 'snap-r1'}));
		const live = element({...save});
		const result = registry.resolveRef('snap-r1', 'e1', [live]);
		if (!result.ok) {
			throw new Error('expected a match');
		}

		expect(result.matchedBy).toBe('runtimeId');
		expect(result.element).toBe(live);
	});

	it('falls back to automationId when the runtimeId changed', () => {
		const registry = new RefRegistry();
		registry.record(assignRefs([save], {snapshotId: 'snap-r2'}));
		const rebuilt = element({...save, runtimeId: [999, 999]});
		const result = registry.resolveRef('snap-r2', 'e1', [rebuilt]);
		if (!result.ok) {
			throw new Error('expected a match');
		}

		expect(result.matchedBy).toBe('automationId');
	});

	it('falls back to role+name when automationId is gone too', () => {
		const registry = new RefRegistry();
		registry.record(assignRefs([save], {snapshotId: 'snap-r3'}));
		const renamed = element({...save, runtimeId: [999, 999], automationId: ''});
		const result = registry.resolveRef('snap-r3', 'e1', [renamed]);
		if (!result.ok) {
			throw new Error('expected a match');
		}

		expect(result.matchedBy).toBe('roleName');
	});

	it('falls back to path when role+name also changed', () => {
		const registry = new RefRegistry();
		const deep = element({
			runtimeId: [20], automationId: 'btnDeep', name: 'Deep', path: 'Win>Pane>Deep', bounds: {
				x: 0, y: 0, width: 60, height: 30,
			},
		});
		registry.record(assignRefs([deep], {snapshotId: 'snap-r4'}));
		const renamed = element({
			...deep, runtimeId: [999], automationId: '', name: 'Deep2',
		});
		const result = registry.resolveRef('snap-r4', 'e1', [renamed]);
		if (!result.ok) {
			throw new Error('expected a match');
		}

		expect(result.matchedBy).toBe('path');
	});

	it('falls back to bounds when every other key changed', () => {
		const registry = new RefRegistry();
		const mover = element({
			runtimeId: [30], automationId: '', name: 'Mover', bounds: {
				x: 5, y: 5, width: 10, height: 10,
			},
		});
		registry.record(assignRefs([mover], {snapshotId: 'snap-r5'}));
		const relocated = element({...mover, runtimeId: [888], name: 'Completely Different'});
		const result = registry.resolveRef('snap-r5', 'e1', [relocated]);
		if (!result.ok) {
			throw new Error('expected a match');
		}

		expect(result.matchedBy).toBe('bounds');
	});

	it('never matches an unknown (empty) runtimeId on the runtimeId rung', () => {
		const registry = new RefRegistry();
		const unknown = element({
			runtimeId: [], automationId: '', name: 'Mystery', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		});
		registry.record(assignRefs([unknown], {snapshotId: 'snap-unk'}));
		const other = element({
			runtimeId: [], automationId: '', name: 'Mystery', bounds: {
				x: 500, y: 0, width: 10, height: 10,
			},
		});
		const result = registry.resolveRef('snap-unk', 'e1', [other]);
		if (!result.ok) {
			throw new Error('expected a match');
		}

		// Boş dizi rung 1'i atlar; eşleşme ancak rol+add basamağından gelir.
		expect(result.matchedBy).toBe('roleName');
	});
});

// ─── Stale refs ───────────────────────────────────────────────────────────────

describe('RefRegistry stale and cross-snapshot rules', () => {
	it('returns a typed STALE_REF with suggestedNext when the element is gone', () => {
		const registry = new RefRegistry();
		registry.record(assignRefs([save], {snapshotId: 'snap-1'}));
		const elsewhere = element({
			runtimeId: [55], name: 'Other', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		});
		const result = registry.resolveRef('snap-1', 'e1', [elsewhere]);
		if (result.ok) {
			throw new Error('expected a stale result');
		}

		expect(result.code).toBe('STALE_REF');
		expect(result.message).toContain('no longer present');
		expect(result.hint).toContain('ladder');
		expect(result.suggestedNext).toContain('fresh snapshot');
	});

	it('reports an unknown snapshot and an unknown ref as stale', () => {
		const registry = new RefRegistry();
		registry.record(assignRefs([save], {snapshotId: 'snap-1'}));
		const unknownSnapshot = registry.resolveRef('snap-nope', 'e1', [save]);
		if (unknownSnapshot.ok) {
			throw new Error('expected a stale result');
		}

		expect(unknownSnapshot.message).toContain('not in the ref registry');

		const unknownRef = registry.resolveRef('snap-1', 'e99', [save]);
		if (unknownRef.ok) {
			throw new Error('expected a stale result');
		}

		expect(unknownRef.message).toContain('not part of snapshot snap-1');
	});

	it('rejects cross-snapshot refs: a ref only resolves through its own snapshot', () => {
		const registry = new RefRegistry();
		// Ayrı konumlar: bounds basamağı iki elemanı yanlışlıkla köprülemesin.
		const a = element({
			runtimeId: [1], name: 'A', bounds: {
				x: 0, y: 0, width: 5, height: 5,
			},
		});
		const b = element({
			runtimeId: [2], name: 'B', bounds: {
				x: 0, y: 50, width: 5, height: 5,
			},
		});
		registry.record(assignRefs([a], {snapshotId: 'snap-a'}));
		registry.record(assignRefs([b], {snapshotId: 'snap-b'}));

		const viaB = registry.resolveRef('snap-b', 'e1', [b]);
		if (!viaB.ok) {
			throw new Error('expected a match');
		}

		expect(viaB.element.name).toBe('B');

		// snap-a'nın e1'i A'dır; A artık yok → snap-b'nin elemanına ödünç çözülemez.
		const viaA = registry.resolveRef('snap-a', 'e1', [b]);
		if (viaA.ok) {
			throw new Error('expected a stale result');
		}

		expect(viaA.code).toBe('STALE_REF');

		// snap-b'de hiç var olmayan bir ref istenemez.
		const borrowed = registry.resolveRef('snap-b', 'e2', [b]);
		if (borrowed.ok) {
			throw new Error('expected a stale result');
		}

		expect(borrowed.message).toContain('not part of snapshot snap-b');
	});

	it('refuses weak rungs that match several current elements', () => {
		const registry = new RefRegistry();
		// Bilinmeyen RuntimeId ([]): eşleşme ancak zayıf rol+ad basamağından gelebilir.
		const item = element({
			runtimeId: [], automationId: '', name: 'Item', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		});
		registry.record(assignRefs([item], {snapshotId: 'snap-i'}));
		const lookalike = element({
			runtimeId: [], automationId: '', name: 'Item', bounds: {
				x: 50, y: 0, width: 10, height: 10,
			},
		});
		const result = registry.resolveRef('snap-i', 'e1', [item, lookalike]);
		if (result.ok) {
			throw new Error('expected a stale result');
		}

		expect(result.code).toBe('STALE_REF');
		expect(result.message).toContain('ambiguously');
		expect(result.message).toContain('roleName');
	});

	it('bounds the registry and evicts the oldest snapshots first', () => {
		expect(DEFAULT_MAX_SNAPSHOTS).toBe(8);
		const bounded = new RefRegistry({maxSnapshots: 3});
		for (let i = 1; i <= 4; i += 1) {
			bounded.record(assignRefs([element({
				runtimeId: [i], name: `El ${i}`, bounds: {
					x: 0, y: 0, width: 10, height: 10,
				},
			})], {snapshotId: `snap-${i}`}));
		}

		const evicted = bounded.resolveRef('snap-1', 'e1', [element({
			runtimeId: [1], name: 'El 1', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		})]);
		if (evicted.ok) {
			throw new Error('expected a stale result');
		}

		expect(evicted.message).toContain('not in the ref registry');

		const fresh = bounded.resolveRef('snap-4', 'e1', [element({
			runtimeId: [4], name: 'El 4', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		})]);
		if (!fresh.ok) {
			throw new Error('expected a match');
		}

		expect(fresh.matchedBy).toBe('runtimeId');
		expect(() => new RefRegistry({maxSnapshots: 0})).toThrow(TypeError);
	});

	it('keeps recorded identities immune to later mutation of the assignment', () => {
		const registry = new RefRegistry();
		const assignment = assignRefs([save], {snapshotId: 'snap-1'});
		registry.record(assignment);
		const entry = assignment.entries[0];
		if (entry === undefined) {
			throw new Error('missing entry');
		}

		entry.identity.name = 'tampered';
		const result = registry.resolveRef('snap-1', 'e1', [save]);
		if (!result.ok) {
			throw new Error('expected a match');
		}

		expect(result.matchedBy).toBe('runtimeId');
	});
});
