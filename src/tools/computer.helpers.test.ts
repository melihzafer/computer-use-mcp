import {describe, it, expect} from 'vitest';
import {
	getSizeToApiScale,
	parseScrollText,
	clampDuration,
	normalizeScrollAmount,
	clampRegion,
	parseDpiScale,
} from './computer.helpers.js';

describe('getSizeToApiScale', () => {
	it('returns 1 for small images', () => {
		expect(getSizeToApiScale(800, 600)).toBe(1);
	});

	it('scales down when long edge exceeds 1568', () => {
		const scale = getSizeToApiScale(3136, 1000);
		expect(scale).toBeCloseTo(1568 / 3136);
	});

	it('scales down when pixel count exceeds 1.15MP', () => {
		// 1568x1568 = 2.46MP > 1.15MP
		const scale = getSizeToApiScale(1568, 1568);
		expect(scale).toBeLessThan(1);
	});

	it('takes the more restrictive of long-edge and pixel constraints', () => {
		// 3000x3000 hits both limits; pixel limit is tighter
		const scale = getSizeToApiScale(3000, 3000);
		const longEdgeScale = 1568 / 3000;
		const pixelScale = Math.sqrt((1.15 * 1024 * 1024) / (3000 * 3000));
		expect(scale).toBeCloseTo(Math.min(longEdgeScale, pixelScale));
	});

	it('is symmetric for same-size square images', () => {
		expect(getSizeToApiScale(100, 100)).toBe(getSizeToApiScale(100, 100));
	});
});

describe('parseScrollText', () => {
	it('parses plain direction with default amount 300', () => {
		expect(parseScrollText('up')).toEqual({direction: 'up', amount: 300});
		expect(parseScrollText('down')).toEqual({direction: 'down', amount: 300});
		expect(parseScrollText('left')).toEqual({direction: 'left', amount: 300});
		expect(parseScrollText('right')).toEqual({direction: 'right', amount: 300});
	});

	it('parses direction with explicit amount', () => {
		expect(parseScrollText('down:500')).toEqual({direction: 'down', amount: 500});
		expect(parseScrollText('up:100')).toEqual({direction: 'up', amount: 100});
	});

	it('is case-insensitive for direction', () => {
		expect(parseScrollText('DOWN')).toEqual({direction: 'down', amount: 300});
		expect(parseScrollText('Up:200')).toEqual({direction: 'up', amount: 200});
	});

	it('trims whitespace', () => {
		expect(parseScrollText(' down ')).toEqual({direction: 'down', amount: 300});
	});

	it('throws on invalid direction', () => {
		expect(() => parseScrollText('diagonal')).toThrow(/Invalid scroll direction/);
		expect(() => parseScrollText('')).toThrow(/Invalid scroll direction/);
	});

	it('throws on invalid amount', () => {
		expect(() => parseScrollText('down:abc')).toThrow(/Invalid scroll amount/);
		expect(() => parseScrollText('down:0')).toThrow(/Invalid scroll amount/);
		expect(() => parseScrollText('down:-5')).toThrow(/Invalid scroll amount/);
	});
});

describe('clampDuration', () => {
	it('returns fallback for undefined', () => {
		expect(clampDuration(undefined)).toBe(1);
		expect(clampDuration(undefined, 5)).toBe(5);
	});

	it('returns fallback for non-finite values', () => {
		expect(clampDuration(Infinity)).toBe(1);
		expect(clampDuration(NaN)).toBe(1);
		expect(clampDuration(-Infinity, 2)).toBe(2);
	});

	it('clamps to 0 minimum', () => {
		expect(clampDuration(-5)).toBe(0);
		expect(clampDuration(0)).toBe(0);
	});

	it('clamps to 30 maximum', () => {
		expect(clampDuration(31)).toBe(30);
		expect(clampDuration(100)).toBe(30);
		expect(clampDuration(30)).toBe(30);
	});

	it('passes through valid values unchanged', () => {
		expect(clampDuration(5)).toBe(5);
		expect(clampDuration(1)).toBe(1);
		expect(clampDuration(10.5)).toBe(10.5);
	});
});

describe('normalizeScrollAmount', () => {
	it('converts pixel amounts to ticks on win32', () => {
		expect(normalizeScrollAmount('win32', 300)).toBe(3);
		expect(normalizeScrollAmount('win32', 100)).toBe(1);
		expect(normalizeScrollAmount('win32', 500)).toBe(5);
	});

	it('returns minimum of 1 tick on win32 for very small amounts', () => {
		expect(normalizeScrollAmount('win32', 10)).toBe(1);
		expect(normalizeScrollAmount('win32', 1)).toBe(1);
		expect(normalizeScrollAmount('win32', 49)).toBe(1);
	});

	it('rounds on win32', () => {
		expect(normalizeScrollAmount('win32', 150)).toBe(2); // round(1.5) = 2
		expect(normalizeScrollAmount('win32', 250)).toBe(3); // round(2.5) = 3
	});

	it('returns amount unchanged on linux', () => {
		expect(normalizeScrollAmount('linux', 300)).toBe(300);
		expect(normalizeScrollAmount('linux', 100)).toBe(100);
	});

	it('returns amount unchanged on darwin', () => {
		expect(normalizeScrollAmount('darwin', 300)).toBe(300);
		expect(normalizeScrollAmount('darwin', 50)).toBe(50);
	});
});

describe('clampRegion', () => {
	it('passes through a valid region unchanged', () => {
		expect(clampRegion([10, 20, 100, 200], 800, 600)).toEqual([10, 20, 100, 200]);
	});

	it('clamps x and y to 0', () => {
		expect(clampRegion([-10, -5, 100, 100], 800, 600)).toEqual([0, 0, 100, 100]);
	});

	it('clamps x and y to image bounds', () => {
		const result = clampRegion([900, 700, 100, 100], 800, 600);
		expect(result[0]).toBe(799); // clamped to imgWidth - 1
		expect(result[1]).toBe(599);
	});

	it('clamps width and height so region stays in bounds', () => {
		const result = clampRegion([700, 500, 200, 200], 800, 600);
		expect(result[0]).toBe(700);
		expect(result[1]).toBe(500);
		expect(result[2]).toBe(100); // 800 - 700 = 100
		expect(result[3]).toBe(100); // 600 - 500 = 100
	});

	it('ensures minimum width/height of 1', () => {
		const result = clampRegion([799, 599, 0, 0], 800, 600);
		expect(result[2]).toBe(1);
		expect(result[3]).toBe(1);
	});

	it('handles a region exactly at image bounds', () => {
		expect(clampRegion([0, 0, 800, 600], 800, 600)).toEqual([0, 0, 800, 600]);
	});
});

describe('parseDpiScale', () => {
	it('defaults to 1 when undefined', () => {
		expect(parseDpiScale(undefined)).toBe(1);
	});

	it('parses a valid fractional scale', () => {
		expect(parseDpiScale('1.5')).toBe(1.5);
		expect(parseDpiScale('2')).toBe(2);
		expect(parseDpiScale('1.25')).toBe(1.25);
	});

	it('falls back to 1 for non-numeric, zero, or negative values', () => {
		expect(parseDpiScale('abc')).toBe(1);
		expect(parseDpiScale('0')).toBe(1);
		expect(parseDpiScale('-1.5')).toBe(1);
		expect(parseDpiScale('')).toBe(1);
		expect(parseDpiScale('NaN')).toBe(1);
		expect(parseDpiScale('Infinity')).toBe(1);
	});
});
