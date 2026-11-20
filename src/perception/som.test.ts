/**
 * Unit tests for the Set-of-Marks SVG overlay (M5b).
 *
 * Pins the frame mapping (origin/scale, negative origins, fractional
 * scales), the SVG dimensions, ref-sharing labels, the label cap with its
 * corner note, degenerate/stranger handling and the no-external-assets
 * rule. Fixtures use the sidecar's raw RuntimeId array shape (`number[]`).
 */
import {describe, expect, it} from 'vitest';
import {assignRefs, type PerceptionElement} from './refs.js';
import {DEFAULT_SOM_MAX_LABELS, buildSomSvg, type SomFrame} from './som.js';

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

const FRAME: SomFrame = {origin: {x: 0, y: 0}, size: {width: 400, height: 400}, scale: 1};

// ─── Frame mapping and dimensions ─────────────────────────────────────────────

describe('buildSomSvg frame mapping', () => {
	it('emits an SVG sized to the frame with origin/scale-mapped boxes', () => {
		const frame = {origin: {x: 100, y: 50}, size: {width: 200, height: 100}, scale: 2};
		const box = element({
			runtimeId: [42, 1], name: 'Box', bounds: {
				x: 110, y: 60, width: 10, height: 5,
			},
		});
		const assignment = assignRefs([box], {snapshotId: 'snap-1'});
		const svg = buildSomSvg([box], assignment, frame);
		expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">')).toBe(true);
		expect(svg.endsWith('</svg>')).toBe(true);
		// (110-100)×2=20, (60-50)×2=20, 10×2=20, 5×2=10.
		expect(svg).toContain('<rect x="20" y="20" width="20" height="10" fill="none" stroke="#e8590c" stroke-width="2"/>');
		// Etiket çipi kutunun üstünde: y = 20-18 = 2.
		expect(svg).toContain('<rect x="20" y="2" width="36" height="16" fill="#e8590c"/>');
	});

	it('maps negative-origin frames correctly', () => {
		const frame = {origin: {x: -1920, y: 0}, size: {width: 1920, height: 1080}, scale: 1};
		const box = element({
			runtimeId: [1], name: 'Left', bounds: {
				x: -1900, y: 100, width: 40, height: 20,
			},
		});
		const assignment = assignRefs([box], {snapshotId: 'snap-1'});
		const svg = buildSomSvg([box], assignment, frame);
		expect(svg).toContain('<rect x="20" y="100" width="40" height="20"');
	});

	it('rounds fractional scale coordinates to two decimals', () => {
		const frame = {origin: {x: 0, y: 0}, size: {width: 400, height: 400}, scale: 1.25};
		const box = element({
			runtimeId: [1], name: 'Dpi', bounds: {
				x: 101, y: 202, width: 40, height: 20,
			},
		});
		const assignment = assignRefs([box], {snapshotId: 'snap-1'});
		const svg = buildSomSvg([box], assignment, frame);
		expect(svg).toContain('x="126.25"');
		expect(svg).toContain('y="252.5"');
	});

	it('clamps the label chip inside the canvas when a box touches the top', () => {
		const top = element({
			runtimeId: [1], name: 'Top', bounds: {
				x: 10, y: 0, width: 20, height: 20,
			},
		});
		const assignment = assignRefs([top], {snapshotId: 'snap-1'});
		const svg = buildSomSvg([top], assignment, FRAME);
		expect(svg).toContain('<rect x="10" y="0" width="20" height="20" fill="none"');
		// Kutu y=0'da: çip kutunun içine alınır (y = 0+2).
		expect(svg).toContain('<rect x="10" y="2" width="36" height="16" fill="#e8590c"/>');
	});
});

// ─── Labels, caps and exclusions ───────────────────────────────────────────────

describe('buildSomSvg labels and caps', () => {
	it('labels boxes with the refs the snapshot minted, in order', () => {
		const first = element({
			runtimeId: [1], name: 'One', bounds: {
				x: 0, y: 0, width: 20, height: 20,
			},
		});
		const second = element({
			runtimeId: [2], name: 'Two', bounds: {
				x: 0, y: 50, width: 20, height: 20,
			},
		});
		const assignment = assignRefs([first, second], {snapshotId: 'snap-1'});
		const svg = buildSomSvg([first, second], assignment, FRAME);
		expect(svg).toContain('[e1]');
		expect(svg).toContain('[e2]');
		expect(svg.match(/\[e\d+\]/gu) ?? []).toEqual(['[e1]', '[e2]']);
	});

	it('caps drawn marks and notes the unmarked remainder', () => {
		expect(DEFAULT_SOM_MAX_LABELS).toBe(60);
		const many = Array.from({length: 10}, (_, i) => element({
			runtimeId: [42, i + 1],
			name: `El ${i}`,
			bounds: {
				x: 0, y: i * 10, width: 10, height: 5,
			},
		}));
		const assignment = assignRefs(many, {snapshotId: 'snap-1'});
		const svg = buildSomSvg(many, assignment, FRAME, {maxLabels: 3});
		expect(svg.match(/stroke="#e8590c"/gu) ?? []).toHaveLength(3);
		expect(svg).toContain('[e1]');
		expect(svg).toContain('[e3]');
		expect(svg).not.toContain('[e4]');
		expect(svg).toContain('+7 more elements (not marked)');
	});

	it('skips degenerate bounds and elements outside the assignment', () => {
		const real = element({
			runtimeId: [1], name: 'Real', bounds: {
				x: 0, y: 0, width: 20, height: 20,
			},
		});
		const flat = element({
			runtimeId: [2], name: 'Flat', bounds: {
				x: 0, y: 50, width: 0, height: 10,
			},
		});
		const stranger = element({
			runtimeId: [99], name: 'Stranger', bounds: {
				x: 0, y: 100, width: 20, height: 20,
			},
		});
		const assignment = assignRefs([real, flat], {snapshotId: 'snap-1'});
		const svg = buildSomSvg([real, flat, stranger], assignment, FRAME);
		expect(svg.match(/\[e\d+\]/gu) ?? []).toEqual(['[e1]']);
	});

	it('references no external assets', () => {
		const box = element({
			runtimeId: [1], name: 'Box', bounds: {
				x: 10, y: 10, width: 50, height: 25,
			},
		});
		const assignment = assignRefs([box], {snapshotId: 'snap-1'});
		const svg = buildSomSvg([box], assignment, FRAME);
		expect(svg).toContain('xmlns=');
		expect(svg).not.toContain('<image');
		expect(svg).not.toContain('href');
		expect(svg).not.toContain('url(');
	});

	it('validates the frame and the label cap', () => {
		const elements = [element({
			runtimeId: [1], name: 'X', bounds: {
				x: 0, y: 0, width: 10, height: 10,
			},
		})];
		const assignment = assignRefs(elements, {snapshotId: 'snap-1'});
		expect(() => buildSomSvg(elements, assignment, {...FRAME, scale: 0})).toThrow(TypeError);
		expect(() => buildSomSvg(elements, assignment, {...FRAME, scale: Number.NaN})).toThrow(TypeError);
		expect(() => buildSomSvg(elements, assignment, {...FRAME, origin: {x: Number.NaN, y: 0}})).toThrow(TypeError);
		expect(() => buildSomSvg(elements, assignment, {...FRAME, size: {width: -1, height: 100}})).toThrow(TypeError);
		expect(() => buildSomSvg(elements, assignment, FRAME, {maxLabels: 0})).toThrow(TypeError);
	});
});
