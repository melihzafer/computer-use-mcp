import {readFileSync} from 'node:fs';
import {describe, it, expect} from 'vitest';
import {clampMaxElements, INTERACTIVE_CONTROL_TYPES} from './state.helpers.js';
import {INTERACTIVE_CONTROL_TYPES as CANONICAL_INTERACTIVE, DEFAULT_CONTROL_TYPES} from './uia.helpers.js';

describe('clampMaxElements', () => {
	it('returns 60 when undefined', () => {
		expect(clampMaxElements(undefined)).toBe(60);
	});

	it('returns 60 for NaN', () => {
		expect(clampMaxElements(NaN)).toBe(60);
	});

	it('clamps to minimum 1 for zero', () => {
		expect(clampMaxElements(0)).toBe(1);
	});

	it('clamps to minimum 1 for negative', () => {
		expect(clampMaxElements(-5)).toBe(1);
	});

	it('returns value unchanged within range', () => {
		expect(clampMaxElements(60)).toBe(60);
		expect(clampMaxElements(1)).toBe(1);
		expect(clampMaxElements(100)).toBe(100);
		expect(clampMaxElements(200)).toBe(200);
	});

	it('clamps to 200 for values above cap', () => {
		expect(clampMaxElements(201)).toBe(200);
		expect(clampMaxElements(999)).toBe(200);
	});

	it('floors float values', () => {
		expect(clampMaxElements(50.9)).toBe(50);
		expect(clampMaxElements(1.1)).toBe(1);
	});
});

describe('INTERACTIVE_CONTROL_TYPES', () => {
	it('matches the canonical list from uia.helpers (single source of truth)', () => {
		expect([...INTERACTIVE_CONTROL_TYPES]).toEqual([...CANONICAL_INTERACTIVE]);
	});

	it('includes button and edit', () => {
		expect(INTERACTIVE_CONTROL_TYPES).toContain('button');
		expect(INTERACTIVE_CONTROL_TYPES).toContain('edit');
	});

	it('does not include text (text-only elements are not interactive)', () => {
		expect(INTERACTIVE_CONTROL_TYPES).not.toContain('text');
		expect(INTERACTIVE_CONTROL_TYPES).not.toContain('tree');
	});

	it('is a strict subset of DEFAULT_CONTROL_TYPES', () => {
		for (const t of INTERACTIVE_CONTROL_TYPES) {
			expect(DEFAULT_CONTROL_TYPES).toContain(t);
		}

		expect(DEFAULT_CONTROL_TYPES.length).toBeGreaterThan(INTERACTIVE_CONTROL_TYPES.length);
	});
});

// ─── state.ts wiring (M3.6 source contract) ─────────────────────────────────────

describe('state.ts frame wiring (M3.6)', () => {
	const source = readFileSync(new URL('./state.ts', import.meta.url), 'utf8');

	it('mints both screenshot frames via the single-authority builders', () => {
		expect(source).toContain('logicalScreenshotFrame(');
		expect(source).toContain('physicalScreenshotFrame(');
		expect(source).toContain('deriveDpiScale(');
	});

	it('does every window-region conversion through window.helpers', () => {
		expect(source).toContain('windowRegionToImageRect(');
	});

	it('feeds the frame (not a dpiScale) into toProcessedElement', () => {
		expect(source).toContain('toProcessedElement(el, frame)');
		expect(source).not.toContain('toProcessedElement(el, dpiScale');
	});

	it('has no leftover hand-rolled scale math or local getSizeToApiScale import', () => {
		expect(source).not.toContain('region.left * apiScale');
		expect(source).not.toMatch(/import[^;]*getSizeToApiScale/s);
	});
});

// ─── state.ts sidecar wiring (M5a source contract) ─────────────────────────────

describe('state.ts sidecar wiring (M5a)', () => {
	const source = readFileSync(new URL('./state.ts', import.meta.url), 'utf8');

	it('tries the sidecar window snapshot before the PowerShell fallback', () => {
		expect(source).toContain('perception.tryWindowSnapshot(');
	});

	it('maps sidecar elements through the shared RawUiaElement tail', () => {
		expect(source).toContain('sidecarElementsToRaw(');
	});

	it('degrades to PowerShell only on sidecar transport failures', () => {
		expect(source).toContain('isSidecarTransportFailure(');
	});

	it('keeps the M1 script invocation intact for the fallback path', () => {
		expect(source).toContain('runPowerShellJson(');
		expect(source).toContain('UIA_PS_SCRIPT');
	});
});
