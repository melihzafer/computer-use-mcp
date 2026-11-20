import {describe, it, expect} from 'vitest';
import {parseDisplaysJson, pickDisplay} from './displays.helpers.js';

describe('parseDisplaysJson', () => {
	it('parses a two-monitor JSON array', () => {
		const raw = JSON.stringify([
			{
				DeviceName: '\\\\.\\DISPLAY1', X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true,
			},
			{
				DeviceName: '\\\\.\\DISPLAY2', X: 1920, Y: 0, Width: 2560, Height: 1440, Primary: false,
			},
		]);
		const result = parseDisplaysJson(raw);
		expect(result).toHaveLength(2);
		expect(result[0]).toMatchObject({
			id: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true, is_primary: true,
		});
		expect(result[1]).toMatchObject({
			id: 1, x: 1920, y: 0, width: 2560, height: 1440, primary: false, is_primary: false,
		});
	});

	it('handles a single-monitor result (object not array)', () => {
		// PowerShell ConvertTo-Json returns a plain object when there is only 1 item
		const raw = JSON.stringify({
			DeviceName: '\\\\.\\DISPLAY1', X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true,
		});
		const result = parseDisplaysJson(raw);
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({
			id: 0, primary: true, width: 1920, height: 1080,
		});
	});

	it('assigns id as the array index', () => {
		const raw = JSON.stringify([
			{
				DeviceName: 'A', X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true,
			},
			{
				DeviceName: 'B', X: 1920, Y: 0, Width: 1280, Height: 720, Primary: false,
			},
			{
				DeviceName: 'C', X: 3200, Y: 0, Width: 1280, Height: 720, Primary: false,
			},
		]);
		const result = parseDisplaysJson(raw);
		expect(result.map((d) => d.id)).toEqual([0, 1, 2]);
	});

	it('skips entries with zero/missing width or height', () => {
		const raw = JSON.stringify([
			{
				DeviceName: 'A', X: 0, Y: 0, Width: 0, Height: 1080, Primary: true,
			},
			{
				DeviceName: 'B', X: 0, Y: 0, Width: 1920, Height: 1080, Primary: false,
			},
		]);
		const result = parseDisplaysJson(raw);
		// First entry skipped; second gets id=1 (its array index)
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe(1);
	});

	it('returns [] for invalid JSON', () => {
		expect(parseDisplaysJson('not json')).toEqual([]);
	});

	it('returns [] for empty string', () => {
		expect(parseDisplaysJson('')).toEqual([]);
	});

	it('returns [] for an empty array', () => {
		expect(parseDisplaysJson('[]')).toEqual([]);
	});

	it('uses fallback name when DeviceName is missing', () => {
		const raw = JSON.stringify([{
			X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true,
		}]);
		const result = parseDisplaysJson(raw);
		expect(result[0]?.name).toBe('Display 0');
	});

	it('sets both primary and is_primary', () => {
		const raw = JSON.stringify([{
			DeviceName: 'D1', X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true,
		}]);
		const result = parseDisplaysJson(raw);
		expect(result[0]?.primary).toBe(true);
		expect(result[0]?.is_primary).toBe(true);
	});
});

describe('pickDisplay', () => {
	const displays = [
		{
			id: 0, name: 'D0', x: 0, y: 0, width: 1920, height: 1080, primary: true, is_primary: true,
		},
		{
			id: 1, name: 'D1', x: 1920, y: 0, width: 2560, height: 1440, primary: false, is_primary: false,
		},
	];

	it('returns the display at the given index', () => {
		expect(pickDisplay(displays, 0)).toBe(displays[0]);
		expect(pickDisplay(displays, 1)).toBe(displays[1]);
	});

	it('throws an actionable error with valid ids when index is out of range', () => {
		expect(() => pickDisplay(displays, 5)).toThrow(/Display index 5 is not valid/);
		expect(() => pickDisplay(displays, 5)).toThrow(/\[0, 1\]/);
		expect(() => pickDisplay(displays, 5)).toThrow(/list_displays/);
	});

	it('throws for negative index', () => {
		expect(() => pickDisplay(displays, -1)).toThrow(/Display index -1 is not valid/);
	});

	it('throws with a helpful message on empty list', () => {
		expect(() => pickDisplay([], 0)).toThrow(/Display index 0 is not valid/);
	});
});
