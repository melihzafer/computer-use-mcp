import {describe, expect, it} from 'vitest';
import type {DisplayLayout} from './screenspace.js';
import {frameFingerprint, isFrameValid} from './screenspace.js';
import type {PutFrameInput} from './session.js';
import {DEFAULT_MAX_FRAMES, FrameStore} from './session.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const LAYOUT_SINGLE: readonly DisplayLayout[] = [
	{
		displayId: 'display-0',
		origin: {x: 0, y: 0},
		size: {width: 1920, height: 1080},
		scale: 1,
	},
];

/** The layout after a second display is plugged in left of the primary. */
const LAYOUT_DUAL: readonly DisplayLayout[] = [
	{
		displayId: 'display-0',
		origin: {x: 0, y: 0},
		size: {width: 1920, height: 1080},
		scale: 1,
	},
	{
		displayId: 'display-1',
		origin: {x: -1920, y: 0},
		size: {width: 1920, height: 1080},
		scale: 1,
	},
];

const HASH_SINGLE = frameFingerprint(LAYOUT_SINGLE);
const HASH_DUAL = frameFingerprint(LAYOUT_DUAL);

/** Frame content for `display-0` under the given layout hash. */
function frameContent(layoutHash: string, overrides?: Partial<PutFrameInput>): PutFrameInput {
	return {
		displayId: 'display-0',
		origin: {x: 0, y: 0},
		size: {width: 1920, height: 1080},
		scale: 1,
		dpi: 96,
		layoutHash,
		capturedAt: 1_000,
		...overrides,
	};
}

// ─── Store basics ──────────────────────────────────────────────────────────────

describe('FrameStore basics', () => {
	it('mints unique opaque ids for every put', () => {
		const store = new FrameStore();
		const first = store.putFrame(frameContent(HASH_SINGLE));
		const second = store.putFrame(frameContent(HASH_SINGLE));
		expect(first.frameId).toMatch(/^frame-\d+$/);
		expect(second.frameId).toMatch(/^frame-\d+$/);
		expect(first.frameId).not.toBe(second.frameId);
		expect(store.size()).toBe(2);
	});

	it('mints ids unique across stores', () => {
		const first = new FrameStore();
		const second = new FrameStore();
		const ids = new Set<string>();
		for (const store of [first, second]) {
			for (let index = 0; index < 3; index++) {
				ids.add(store.putFrame(frameContent(HASH_SINGLE)).frameId);
			}
		}

		expect(ids.size).toBe(6);
	});

	it('returns the exact stored frame for a minted id', () => {
		const store = new FrameStore();
		const frame = store.putFrame(frameContent(HASH_SINGLE));
		expect(store.getFrame(frame.frameId)).toBe(frame);
	});

	it('returns undefined for unknown or empty ids', () => {
		const store = new FrameStore();
		store.putFrame(frameContent(HASH_SINGLE));
		expect(store.getFrame('frame-999999')).toBeUndefined();
		expect(store.getFrame('')).toBeUndefined();
	});

	it('stores the content verbatim, frozen', () => {
		const store = new FrameStore();
		const frame = store.putFrame(frameContent(HASH_DUAL, {capturedAt: 1_234, scale: 1.25, dpi: 120}));
		expect(frame.displayId).toBe('display-0');
		expect(frame.scale).toBe(1.25);
		expect(frame.dpi).toBe(120);
		expect(frame.capturedAt).toBe(1_234);
		expect(frame.layoutHash).toBe(HASH_DUAL);
		expect(Object.isFrozen(frame)).toBe(true);
	});

	it('rejects degenerate content without storing anything', () => {
		const store = new FrameStore();
		expect(() => store.putFrame(frameContent(HASH_SINGLE, {size: {width: 0, height: 1080}}))).toThrow(TypeError);
		expect(store.size()).toBe(0);
	});

	it('supports the capture -> layout-change -> revalidate flow', () => {
		const store = new FrameStore();
		const frame = store.putFrame(frameContent(HASH_SINGLE));
		expect(isFrameValid(frame, HASH_SINGLE)).toBe(true);
		// A second display appears: the current fingerprint changes and the
		// stale frame is rejected even before anyone purges it.
		expect(isFrameValid(frame, HASH_DUAL)).toBe(false);
		expect(store.invalidateFramesByLayout(HASH_SINGLE)).toBe(1);
		expect(store.getFrame(frame.frameId)).toBeUndefined();
		expect(store.size()).toBe(0);
	});
});

// ─── Layout invalidation ────────────────────────────────────────────────────────

describe('invalidateFramesByLayout', () => {
	it('removes exactly the frames minted under the given layout', () => {
		const store = new FrameStore();
		const singleA = store.putFrame(frameContent(HASH_SINGLE));
		const singleB = store.putFrame(frameContent(HASH_SINGLE, {capturedAt: 1_001}));
		const dual = store.putFrame(frameContent(HASH_DUAL, {displayId: 'display-1', origin: {x: -1920, y: 0}}));
		expect(store.size()).toBe(3);

		expect(store.invalidateFramesByLayout(HASH_SINGLE)).toBe(2);
		expect(store.size()).toBe(1);
		expect(store.getFrame(singleA.frameId)).toBeUndefined();
		expect(store.getFrame(singleB.frameId)).toBeUndefined();
		expect(store.getFrame(dual.frameId)).toBe(dual);
	});

	it('is a no-op for hashes with no frames and idempotent afterwards', () => {
		const store = new FrameStore();
		store.putFrame(frameContent(HASH_SINGLE));
		expect(store.invalidateFramesByLayout('hash-with-no-frames')).toBe(0);
		expect(store.invalidateFramesByLayout(HASH_SINGLE)).toBe(1);
		expect(store.invalidateFramesByLayout(HASH_SINGLE)).toBe(0);
		expect(store.size()).toBe(0);
	});
});

describe('clearFrames', () => {
	it('drops every frame at once', () => {
		const store = new FrameStore();
		const frame = store.putFrame(frameContent(HASH_SINGLE));
		store.putFrame(frameContent(HASH_DUAL));
		store.clearFrames();
		expect(store.size()).toBe(0);
		expect(store.getFrame(frame.frameId)).toBeUndefined();
		expect(store.invalidateFramesByLayout(HASH_SINGLE)).toBe(0);
	});
});

// ─── Eviction ──────────────────────────────────────────────────────────────────

describe('eviction', () => {
	it('evicts the oldest frames beyond the configured capacity', () => {
		const store = new FrameStore({maxFrames: 3});
		const ids: string[] = [];
		for (let index = 0; index < 5; index++) {
			ids.push(store.putFrame(frameContent(HASH_SINGLE, {capturedAt: index})).frameId);
		}

		expect(store.size()).toBe(3);
		for (const [index, id] of ids.entries()) {
			const evicted = index < 2;
			const kept = store.getFrame(id) !== undefined;
			expect(kept, `frame ${index + 1} should be ${evicted ? 'evicted' : 'kept'}`).not.toBe(evicted);
		}
	});

	it('keeps only the newest frame at capacity 1', () => {
		const store = new FrameStore({maxFrames: 1});
		const first = store.putFrame(frameContent(HASH_SINGLE));
		const second = store.putFrame(frameContent(HASH_SINGLE));
		expect(store.size()).toBe(1);
		expect(store.getFrame(first.frameId)).toBeUndefined();
		expect(store.getFrame(second.frameId)).toBe(second);
	});

	it('defaults to DEFAULT_MAX_FRAMES and still evicts from the oldest', () => {
		expect(DEFAULT_MAX_FRAMES).toBe(32);
		const store = new FrameStore();
		const oldest = store.putFrame(frameContent(HASH_SINGLE, {capturedAt: 0}));
		let newest = store.putFrame(frameContent(HASH_SINGLE, {capturedAt: 1}));
		for (let index = 2; index < DEFAULT_MAX_FRAMES + 1; index++) {
			newest = store.putFrame(frameContent(HASH_SINGLE, {capturedAt: index}));
		}

		expect(store.size()).toBe(DEFAULT_MAX_FRAMES);
		expect(store.getFrame(oldest.frameId)).toBeUndefined();
		expect(store.getFrame(newest.frameId)).toBe(newest);
	});

	it('rejects invalid capacities and accepts omitted ones', () => {
		expect(() => new FrameStore({maxFrames: 0})).toThrow(TypeError);
		expect(() => new FrameStore({maxFrames: -1})).toThrow(TypeError);
		expect(() => new FrameStore({maxFrames: 1.5})).toThrow(TypeError);
		expect(new FrameStore().size()).toBe(0);
		expect(new FrameStore({}).size()).toBe(0);
		expect(new FrameStore({maxFrames: undefined}).size()).toBe(0);
	});
});
