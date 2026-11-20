import {describe, it, expect} from 'vitest';
import {parseDisplaysJson, pickDisplay, DISPLAYS_PS_SCRIPT} from './displays.helpers.js';
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';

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

	it('parses the per-monitor Scale field', () => {
		const raw = JSON.stringify([
			{
				DeviceName: '\\\\.\\DISPLAY1', X: 0, Y: 0, Width: 2880, Height: 1620, Primary: true, Scale: 1.5,
			},
			{
				DeviceName: '\\\\.\\DISPLAY2', X: 2880, Y: 0, Width: 1920, Height: 1080, Primary: false, Scale: 1,
			},
		]);
		const result = parseDisplaysJson(raw);
		expect(result[0]).toMatchObject({id: 0, scale: 1.5});
		expect(result[1]).toMatchObject({id: 1, scale: 1});
	});

	it('defaults scale to 1 when the field is missing', () => {
		const raw = JSON.stringify([{
			DeviceName: 'D1', X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true,
		}]);
		const result = parseDisplaysJson(raw);
		expect(result[0]?.scale).toBe(1);
	});

	it('falls back to scale 1 for non-finite or non-positive Scale values', () => {
		const raw = JSON.stringify([
			{
				DeviceName: 'A', X: 0, Y: 0, Width: 100, Height: 100, Primary: true, Scale: 'big',
			},
			{
				DeviceName: 'B', X: 0, Y: 0, Width: 100, Height: 100, Primary: false, Scale: 0,
			},
			{
				DeviceName: 'C', X: 0, Y: 0, Width: 100, Height: 100, Primary: false, Scale: -1.5,
			},
			{
				DeviceName: 'D', X: 0, Y: 0, Width: 100, Height: 100, Primary: false, Scale: null,
			},
		]);
		const result = parseDisplaysJson(raw);
		expect(result.map((d) => d.scale)).toEqual([1, 1, 1, 1]);
	});
});

describe('DISPLAYS_PS_SCRIPT (multi-monitor display script)', () => {
	it('is fully static: contains no dynamic template interpolation', () => {
		// The only ${...} tokens allowed are the compile-time sentinel constants.
		// The expected values deliberately contain template syntax, so the lint
		// rule guarding against ACCIDENTAL template syntax is disabled here.
		const tokens = DISPLAYS_PS_SCRIPT.match(/\$\{[^}]*\}/g) ?? [];
		// eslint-disable-next-line no-template-curly-in-string
		expect(tokens).toEqual(['${PS_JSON_BEGIN}', '${PS_JSON_END}']);
	});

	it('keeps statements on separate lines so foreach blocks stay intact', () => {
		// The old code joined all statements with spaces, which broke the
		// foreach block. The runner sends this via -EncodedCommand, so real
		// newlines must survive.
		expect(DISPLAYS_PS_SCRIPT).toMatch(/foreach \(\$s in \$screens\) \{\n/);
		expect(DISPLAYS_PS_SCRIPT).toMatch(/\}\nWrite-Output/);
		const foreachStart = DISPLAYS_PS_SCRIPT.indexOf('foreach ($s in $screens) {');
		const foreachEnd = DISPLAYS_PS_SCRIPT.indexOf('$arr +=', foreachStart);
		expect(foreachEnd).toBeGreaterThan(foreachStart);
	});

	it('emits each display origin and per-monitor DPI scale', () => {
		expect(DISPLAYS_PS_SCRIPT).toContain('X = $s.Bounds.X');
		expect(DISPLAYS_PS_SCRIPT).toContain('Y = $s.Bounds.Y');
		expect(DISPLAYS_PS_SCRIPT).toContain('Width = $s.Bounds.Width');
		expect(DISPLAYS_PS_SCRIPT).toContain('Height = $s.Bounds.Height');
		expect(DISPLAYS_PS_SCRIPT).toContain('Primary = $s.Primary');
		expect(DISPLAYS_PS_SCRIPT).toContain('Scale = $scale');
	});

	it('is Per-Monitor-V2 aware with graceful fallbacks', () => {
		expect(DISPLAYS_PS_SCRIPT).toContain('SetProcessDpiAwarenessContext([IntPtr]::new(-4))');
		expect(DISPLAYS_PS_SCRIPT).toContain('SetProcessDpiAwareness(2)');
		expect(DISPLAYS_PS_SCRIPT).toContain('SetProcessDPIAware()');
		expect(DISPLAYS_PS_SCRIPT).toContain('GetDpiForMonitor');
	});

	it('frames its JSON output with the runner sentinels', () => {
		expect(DISPLAYS_PS_SCRIPT).toContain(`Write-Output '${PS_JSON_BEGIN}'`);
		expect(DISPLAYS_PS_SCRIPT).toContain(`Write-Output '${PS_JSON_END}'`);
	});

	it('serializes the array with -InputObject so single-monitor output stays an array', () => {
		expect(DISPLAYS_PS_SCRIPT).toContain('ConvertTo-Json -InputObject $arr');
	});
});

describe('pickDisplay', () => {
	const displays = [
		{
			id: 0, name: 'D0', x: 0, y: 0, width: 1920, height: 1080, primary: true, is_primary: true, scale: 1,
		},
		{
			id: 1, name: 'D1', x: 1920, y: 0, width: 2560, height: 1440, primary: false, is_primary: false, scale: 1.5,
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
