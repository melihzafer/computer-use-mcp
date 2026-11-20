import {describe, expect, it} from 'vitest';
import type {
	DisplayLayout,
	Frame,
	Point,
	Size,
} from './screenspace.js';
import {
	clampToFrame,
	createFrame,
	desktopToImage,
	frameFingerprint,
	imageToDesktop,
	isFrameValid,
} from './screenspace.js';

// ─── Deterministic topology table ─────────────────────────────────────────────

type Conversion = {
	readonly image: Point;
	readonly desktop: Point;
};

type Topology = {
	readonly label: string;
	readonly displayId: string;
	readonly origin: Point;
	readonly scale: number;
	readonly captured: Size;
	readonly dpi: number;
	/** Exact image ↔ desktop spot checks for this row. */
	readonly conversions: readonly Conversion[];
};

/**
 * The M3 exit topologies, made deterministic: 100/125/150/200% scale, a
 * negative-origin secondary, and a Retina-style 2x capture. The desktop
 * extent is never stored anywhere — it is always captured size / scale.
 * The 200% row and the Retina row deliberately share scale 2 with
 * different captured sizes: scale alone must not determine geometry.
 */
const SINGLE_100: Topology = {
	label: 'single display at 100%',
	displayId: 'display-0',
	origin: {x: 0, y: 0},
	scale: 1,
	captured: {width: 1920, height: 1080},
	dpi: 96,
	conversions: [
		{image: {x: 960, y: 540}, desktop: {x: 960, y: 540}},
		{image: {x: 1919, y: 1079}, desktop: {x: 1919, y: 1079}},
	],
};

const SINGLE_125: Topology = {
	label: 'single display at 125%',
	displayId: 'display-0',
	origin: {x: 0, y: 0},
	scale: 1.25,
	captured: {width: 1920, height: 1080},
	dpi: 120,
	conversions: [
		{image: {x: 960, y: 540}, desktop: {x: 768, y: 432}},
		{image: {x: 480, y: 270}, desktop: {x: 384, y: 216}},
	],
};

const SINGLE_150: Topology = {
	label: 'single display at 150%',
	displayId: 'display-0',
	origin: {x: 0, y: 0},
	scale: 1.5,
	captured: {width: 1920, height: 1080},
	dpi: 144,
	conversions: [
		{image: {x: 960, y: 540}, desktop: {x: 640, y: 360}},
		{image: {x: 375, y: 750}, desktop: {x: 250, y: 500}},
	],
};

const SINGLE_200: Topology = {
	label: 'single display at 200%',
	displayId: 'display-0',
	origin: {x: 0, y: 0},
	scale: 2,
	captured: {width: 1920, height: 1080},
	dpi: 192,
	conversions: [
		{image: {x: 960, y: 540}, desktop: {x: 480, y: 270}},
		{image: {x: 1234, y: 556}, desktop: {x: 617, y: 278}},
	],
};

const SECONDARY_LEFT: Topology = {
	label: 'secondary left of the primary (negative x origin)',
	displayId: 'display-1',
	origin: {x: -1920, y: 0},
	scale: 1,
	captured: {width: 1920, height: 1080},
	dpi: 96,
	conversions: [
		{image: {x: 100, y: 50}, desktop: {x: -1820, y: 50}},
		{image: {x: 1919, y: 1079}, desktop: {x: -1, y: 1079}},
	],
};

const SECONDARY_ABOVE_LEFT: Topology = {
	label: 'secondary above-left at 125% (negative x and y origins)',
	displayId: 'display-1',
	origin: {x: -1536, y: -864},
	scale: 1.25,
	captured: {width: 1920, height: 1080},
	dpi: 120,
	conversions: [
		{image: {x: 0, y: 0}, desktop: {x: -1536, y: -864}},
		{image: {x: 960, y: 540}, desktop: {x: -768, y: -432}},
	],
};

const RETINA_2X: Topology = {
	label: 'retina-style 2x capture',
	displayId: 'display-0',
	origin: {x: 0, y: 0},
	scale: 2,
	captured: {width: 3840, height: 2160},
	dpi: 192,
	conversions: [
		{image: {x: 1920, y: 1080}, desktop: {x: 960, y: 540}},
		{image: {x: 100, y: 100}, desktop: {x: 50, y: 50}},
	],
};

const TOPOLOGIES: readonly Topology[] = [
	SINGLE_100,
	SINGLE_125,
	SINGLE_150,
	SINGLE_200,
	SECONDARY_LEFT,
	SECONDARY_ABOVE_LEFT,
	RETINA_2X,
];

type TopologyRow = {
	readonly label: string;
	readonly frame: Frame;
	readonly desktopExtent: Size;
	readonly layoutHash: string;
};

/**
 * Build the row the way the capture path will: desktop extent derived from
 * the captured size (`captured / scale`), layout hash from the topology,
 * frame minted through `createFrame`.
 */
function buildRow(topology: Topology, index: number): TopologyRow {
	const desktopExtent: Size = {
		width: topology.captured.width / topology.scale,
		height: topology.captured.height / topology.scale,
	};
	const layoutHash = frameFingerprint([{
		displayId: topology.displayId,
		origin: topology.origin,
		size: desktopExtent,
		scale: topology.scale,
	}]);
	const frame = createFrame({
		frameId: `frame-${index + 1}`,
		displayId: topology.displayId,
		origin: topology.origin,
		size: topology.captured,
		scale: topology.scale,
		dpi: topology.dpi,
		layoutHash,
		capturedAt: 1_000 + index,
	});
	return {
		label: topology.label,
		frame,
		desktopExtent,
		layoutHash,
	};
}

// ─── Exact conversions per topology ────────────────────────────────────────────

describe('topology conversions', () => {
	for (const [index, topology] of TOPOLOGIES.entries()) {
		it(`converts image <-> desktop exactly (${topology.label})`, () => {
			const row = buildRow(topology, index);
			for (const {image, desktop} of topology.conversions) {
				expect(imageToDesktop(image, row.frame), `${topology.label}: image -> desktop`).toEqual(desktop);
				expect(desktopToImage(desktop, row.frame), `${topology.label}: desktop -> image`).toEqual(image);
			}
		});
	}

	it('is 1:1 with the desktop grid at scale 1', () => {
		const {frame} = buildRow(SINGLE_100, 0);
		expect(imageToDesktop({x: 960, y: 540}, frame)).toEqual({x: 960, y: 540});
		expect(desktopToImage({x: 960, y: 540}, frame)).toEqual({x: 960, y: 540});
	});
});

// ─── Round trips ────────────────────────────────────────────────────────────────

describe('round trips', () => {
	for (const [index, topology] of TOPOLOGIES.entries()) {
		it(`desktop -> image -> desktop stays within 1 px (${topology.label})`, () => {
			const {frame, desktopExtent} = buildRow(topology, index);
			const samples: readonly Point[] = [
				{x: frame.origin.x, y: frame.origin.y},
				{x: frame.origin.x + (desktopExtent.width / 2), y: frame.origin.y + (desktopExtent.height / 2)},
				{x: frame.origin.x + (desktopExtent.width / 4), y: frame.origin.y + (desktopExtent.height * 3 / 4)},
				{x: frame.origin.x + (desktopExtent.width - 1), y: frame.origin.y + (desktopExtent.height - 1)},
				{x: frame.origin.x + 133, y: frame.origin.y + 271},
			];
			let maxError = 0;
			for (const desktop of samples) {
				const roundTrip = imageToDesktop(desktopToImage(desktop, frame), frame);
				maxError = Math.max(maxError, Math.abs(roundTrip.x - desktop.x), Math.abs(roundTrip.y - desktop.y));
			}

			// The dyadic scales in this table (1, 1.25, 1.5, 2) round-trip
			// exactly; 1 px is the M3 exit bound asserted per the spec.
			expect(maxError).toBeLessThanOrEqual(1);
		});

		it(`image -> desktop -> image stays within 1 px (${topology.label})`, () => {
			const {frame} = buildRow(topology, index);
			const samples: readonly Point[] = [
				{x: 0, y: 0},
				{x: frame.size.width / 2, y: frame.size.height / 2},
				{x: frame.size.width - 1, y: frame.size.height - 1},
				{x: 137, y: 733},
			];
			let maxError = 0;
			for (const image of samples) {
				const roundTrip = desktopToImage(imageToDesktop(image, frame), frame);
				maxError = Math.max(maxError, Math.abs(roundTrip.x - image.x), Math.abs(roundTrip.y - image.y));
			}

			expect(maxError).toBeLessThanOrEqual(1);
		});
	}
});

// ─── createFrame ────────────────────────────────────────────────────────────────

describe('createFrame', () => {
	it('returns a deeply frozen frame carrying the input verbatim', () => {
		const {frame} = buildRow(SINGLE_125, 1);
		expect(frame.frameId).toBe('frame-2');
		expect(frame.displayId).toBe('display-0');
		expect(frame.origin).toEqual({x: 0, y: 0});
		expect(frame.size).toEqual({width: 1920, height: 1080});
		expect(frame.scale).toBe(1.25);
		expect(frame.dpi).toBe(120);
		expect(frame.capturedAt).toBe(1_001);
		expect(frame.layoutHash).toBe(frameFingerprint([{
			displayId: 'display-0',
			origin: {x: 0, y: 0},
			size: {width: 1536, height: 864},
			scale: 1.25,
		}]));
		expect(Object.isFrozen(frame)).toBe(true);
		expect(Object.isFrozen(frame.origin)).toBe(true);
		expect(Object.isFrozen(frame.size)).toBe(true);
	});

	it('does not alias the caller origin or size objects', () => {
		const origin: Point = {x: -1920, y: 0};
		const size: Size = {width: 1920, height: 1080};
		const frame = createFrame({
			frameId: 'frame-x',
			displayId: 'display-1',
			origin,
			size,
			scale: 1,
			dpi: 96,
			layoutHash: 'layout-hash',
			capturedAt: 1_000,
		});
		origin.x = 999;
		size.width = 1;
		expect(frame.origin).toEqual({x: -1920, y: 0});
		expect(frame.size).toEqual({width: 1920, height: 1080});
	});

	it('rejects degenerate input instead of minting a poisoned frame', () => {
		const base = buildRow(SINGLE_100, 0).frame;
		const cases: readonly {readonly field: string; readonly frame: Frame}[] = [
			{field: 'empty frameId', frame: {...base, frameId: ''}},
			{field: 'empty displayId', frame: {...base, displayId: ''}},
			{field: 'non-finite origin.x', frame: {...base, origin: {x: Number.NaN, y: 0}}},
			{field: 'zero width', frame: {...base, size: {width: 0, height: 1080}}},
			{field: 'negative height', frame: {...base, size: {width: 1920, height: -1080}}},
			{field: 'fractional width', frame: {...base, size: {width: 1536.5, height: 864}}},
			{field: 'zero scale', frame: {...base, scale: 0}},
			{field: 'NaN scale', frame: {...base, scale: Number.NaN}},
			{field: 'zero dpi', frame: {...base, dpi: 0}},
			{field: 'empty layoutHash', frame: {...base, layoutHash: ''}},
			{field: 'negative capturedAt', frame: {...base, capturedAt: -1}},
		];
		for (const {field, frame} of cases) {
			expect(() => createFrame(frame), `rejects ${field}`).toThrow(TypeError);
		}
	});
});

// ─── isFrameValid ────────────────────────────────────────────────────────────────

describe('isFrameValid', () => {
	it('accepts a frame whose layout hash still matches', () => {
		const row = buildRow(SINGLE_100, 0);
		expect(isFrameValid(row.frame, row.layoutHash)).toBe(true);
	});

	it('rejects a frame after the layout hash changed', () => {
		const row = buildRow(SINGLE_100, 0);
		expect(isFrameValid(row.frame, 'layout-after-a-display-was-plugged-in')).toBe(false);
	});

	it('rejects an empty current layout hash (fail closed)', () => {
		const row = buildRow(SINGLE_100, 0);
		expect(isFrameValid(row.frame, '')).toBe(false);
	});

	it('rejects hand-built degenerate frames even with a matching hash', () => {
		const row = buildRow(SINGLE_100, 0);
		const zeroSize = {...row.frame, size: {width: 0, height: 0}};
		const nanScale = {...row.frame, scale: Number.NaN};
		const zeroDpi = {...row.frame, dpi: 0};
		expect(isFrameValid(zeroSize, row.layoutHash)).toBe(false);
		expect(isFrameValid(nanScale, row.layoutHash)).toBe(false);
		expect(isFrameValid(zeroDpi, row.layoutHash)).toBe(false);
	});
});

// ─── clampToFrame ────────────────────────────────────────────────────────────────

describe('clampToFrame', () => {
	it('keeps interior points untouched, fractional included', () => {
		const {frame} = buildRow(SINGLE_100, 0);
		expect(clampToFrame({x: 960, y: 540}, frame)).toEqual({x: 960, y: 540});
		expect(clampToFrame({x: 0.5, y: 1078.25}, frame)).toEqual({x: 0.5, y: 1078.25});
	});

	it('clamps out-of-range points to the outermost valid pixels', () => {
		const {frame} = buildRow(SINGLE_100, 0);
		expect(clampToFrame({x: -50, y: 9999}, frame)).toEqual({x: 0, y: 1079});
		expect(clampToFrame({x: 1920, y: 1080}, frame)).toEqual({x: 1919, y: 1079});
	});

	it('works in image space regardless of a negative desktop origin', () => {
		const {frame} = buildRow(SECONDARY_LEFT, 4);
		expect(clampToFrame({x: 10, y: 10}, frame)).toEqual({x: 10, y: 10});
		expect(clampToFrame({x: -10, y: 5000}, frame)).toEqual({x: 0, y: 1079});
	});

	it('pulls a converted foreign desktop point back onto the frame edge', () => {
		const {frame} = buildRow(SECONDARY_LEFT, 4);
		// A desktop point on the primary, converted into the secondary's image space:
		const raw = desktopToImage({x: 500, y: 500}, frame);
		expect(raw).toEqual({x: 2420, y: 500});
		const desktop = imageToDesktop(clampToFrame(raw, frame), frame);
		expect(desktop).toEqual({x: -1, y: 500});
	});

	it('clamps inside a retina-sized capture', () => {
		const {frame} = buildRow(RETINA_2X, 6);
		expect(clampToFrame({x: 3839.5, y: -1}, frame)).toEqual({x: 3839, y: 0});
	});
});

// ─── frameFingerprint ────────────────────────────────────────────────────────────

describe('frameFingerprint', () => {
	const primary: DisplayLayout = {
		displayId: 'display-0',
		origin: {x: 0, y: 0},
		size: {width: 1920, height: 1080},
		scale: 1,
	};
	const secondary: DisplayLayout = {
		displayId: 'display-1',
		origin: {x: -1920, y: 0},
		size: {width: 1920, height: 1080},
		scale: 1,
	};

	it('is deterministic and yields 8 lowercase hex digits', () => {
		expect(frameFingerprint([primary, secondary])).toBe(frameFingerprint([primary, secondary]));
		expect(frameFingerprint([primary])).toMatch(/^[0-9a-f]{8}$/);
	});

	it('ignores enumeration order but not content', () => {
		expect(frameFingerprint([primary, secondary])).toBe(frameFingerprint([secondary, primary]));
		expect(frameFingerprint([{...primary, origin: {x: 1, y: 0}}])).not.toBe(frameFingerprint([primary]));
	});

	it('changes when any part of the topology changes', () => {
		const base = frameFingerprint([primary]);
		expect(frameFingerprint([{...primary, origin: {x: -1920, y: 0}}])).not.toBe(base);
		expect(frameFingerprint([{...primary, size: {width: 2560, height: 1440}}])).not.toBe(base);
		expect(frameFingerprint([{...primary, scale: 1.25}])).not.toBe(base);
		expect(frameFingerprint([{...primary, displayId: 'display-9'}])).not.toBe(base);
		expect(frameFingerprint([primary, secondary])).not.toBe(base);
	});

	it('hashes an empty layout to a stable value', () => {
		expect(frameFingerprint([])).toBe(frameFingerprint([]));
		expect(frameFingerprint([])).toMatch(/^[0-9a-f]{8}$/);
	});

	it('rejects degenerate display entries', () => {
		expect(() => frameFingerprint([{...primary, displayId: ''}]), 'empty displayId').toThrow(TypeError);
		expect(() => frameFingerprint([{...primary, origin: {x: Number.NaN, y: 0}}]), 'NaN origin').toThrow(TypeError);
		expect(() => frameFingerprint([{...primary, size: {width: 0, height: 1080}}]), 'zero extent').toThrow(TypeError);
		expect(() => frameFingerprint([{...primary, scale: Number.NaN}]), 'NaN scale').toThrow(TypeError);
	});
});
