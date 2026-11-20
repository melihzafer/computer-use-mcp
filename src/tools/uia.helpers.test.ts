import {describe, it, expect} from 'vitest';
import {
	physicalCenterToApiCoordinate,
	parseUiaJson,
	filterElements,
	toProcessedElement,
	type PhysicalRect,
	type RawUiaElement,
	type UiaScriptOutput,
} from './uia.helpers.js';

// ─── physicalCenterToApiCoordinate ───────────────────────────────────────────

describe('physicalCenterToApiCoordinate', () => {
	it('returns center in API-image space with 1:1 scaling', () => {
		const rect: PhysicalRect = {
			X: 100, Y: 200, Width: 50, Height: 30,
		};
		// dpiScale=1 (no DPI scaling), apiScale=1 (no image downscaling)
		expect(physicalCenterToApiCoordinate(rect, 1, 1)).toEqual([125, 215]);
	});

	it('applies DPI scale factor correctly', () => {
		// 150% DPI: physical 300px = 200 logical px
		const rect: PhysicalRect = {
			X: 300, Y: 300, Width: 100, Height: 100,
		};
		// center = (350, 350) physical → (350/1.5, 350/1.5) logical ≈ (233, 233) → apiScale=1
		const [x, y] = physicalCenterToApiCoordinate(rect, 1.5, 1);
		expect(x).toBe(233);
		expect(y).toBe(233);
	});

	it('applies apiScale factor correctly', () => {
		// Logical 1920x1080 screen, apiScale = 1568/1920 ≈ 0.8167
		const rect: PhysicalRect = {
			X: 0, Y: 0, Width: 1920, Height: 1080,
		};
		const apiScale = 1568 / 1920;
		// center = (960, 540) logical → ×apiScale
		const [x, y] = physicalCenterToApiCoordinate(rect, 1, apiScale);
		expect(x).toBe(Math.round(960 * apiScale));
		expect(y).toBe(Math.round(540 * apiScale));
	});

	it('applies both DPI and API scale together', () => {
		// 125% DPI: dpiScale=1.25, logical 2560x1440, apiScale=1568/2560
		const rect: PhysicalRect = {
			X: 1000, Y: 500, Width: 200, Height: 100,
		};
		const dpiScale = 1.25;
		const apiScale = 1568 / 2560;
		const physCX = 1000 + 100; // 1100
		const physCY = 500 + 50; // 550
		const logX = physCX / dpiScale;
		const logY = physCY / dpiScale;
		const [x, y] = physicalCenterToApiCoordinate(rect, dpiScale, apiScale);
		expect(x).toBe(Math.round(logX * apiScale));
		expect(y).toBe(Math.round(logY * apiScale));
	});

	it('handles zero-origin single-pixel rect', () => {
		const rect: PhysicalRect = {
			X: 0, Y: 0, Width: 1, Height: 1,
		};
		const [x, y] = physicalCenterToApiCoordinate(rect, 1, 1);
		// center is (0.5, 0.5) → rounded to (1, 1)? No: round(0.5) = 1
		expect(x).toBe(Math.round(0.5));
		expect(y).toBe(Math.round(0.5));
	});

	it('handles large physical coordinates correctly', () => {
		// Element at 3840x0 (second monitor edge), dpiScale=1.5, apiScale=0.9
		const rect: PhysicalRect = {
			X: 3840, Y: 0, Width: 200, Height: 60,
		};
		const [x, y] = physicalCenterToApiCoordinate(rect, 1.5, 0.9);
		const logX = (3840 + 100) / 1.5;
		const logY = (0 + 30) / 1.5;
		expect(x).toBe(Math.round(logX * 0.9));
		expect(y).toBe(Math.round(logY * 0.9));
	});

	it('returns integers (rounded)', () => {
		const rect: PhysicalRect = {
			X: 1, Y: 1, Width: 3, Height: 3,
		};
		const [x, y] = physicalCenterToApiCoordinate(rect, 1.3, 0.7);
		expect(Number.isInteger(x)).toBe(true);
		expect(Number.isInteger(y)).toBe(true);
	});
});

// ─── parseUiaJson ─────────────────────────────────────────────────────────────

describe('parseUiaJson', () => {
	it('parses a well-formed script output', () => {
		const input: UiaScriptOutput = {
			Elements: [
				{
					Name: 'OK', ControlType: 'ControlType.Button', BoundingRectangle: {
						X: 10, Y: 20, Width: 80, Height: 30,
					}, IsEnabled: true, AutomationId: 'btnOk',
				},
			],
			WindowTitle: 'My Dialog',
			ScreenPhysicalWidth: 1920,
			ScreenPhysicalHeight: 1080,
		};
		const result = parseUiaJson(JSON.stringify(input));
		expect(result.WindowTitle).toBe('My Dialog');
		expect(result.ScreenPhysicalWidth).toBe(1920);
		expect(result.Elements).toHaveLength(1);
		expect(result.Elements[0]?.Name).toBe('OK');
	});

	it('returns safe fallback on empty string', () => {
		const result = parseUiaJson('');
		expect(result.Elements).toEqual([]);
		expect(result.ScreenPhysicalWidth).toBeGreaterThan(0);
	});

	it('returns safe fallback on invalid JSON', () => {
		const result = parseUiaJson('not json {{');
		expect(result.Elements).toEqual([]);
	});

	it('returns safe fallback on JSON array (wrong shape)', () => {
		const result = parseUiaJson('[]');
		expect(result.Elements).toEqual([]);
	});

	it('returns safe fallback on JSON null', () => {
		const result = parseUiaJson('null');
		expect(result.Elements).toEqual([]);
	});

	it('skips non-object entries in Elements array', () => {
		const raw = JSON.stringify({
			Elements: [
				{Name: 'Good', ControlType: 'Button'},
				'bad string',
				42,
				null,
				{Name: 'Also Good', ControlType: 'Edit'},
			],
			ScreenPhysicalWidth: 1920,
			ScreenPhysicalHeight: 1080,
		});
		const result = parseUiaJson(raw);
		expect(result.Elements).toHaveLength(2);
	});

	it('handles missing Elements key gracefully', () => {
		const raw = JSON.stringify({WindowTitle: 'X', ScreenPhysicalWidth: 1920, ScreenPhysicalHeight: 1080});
		const result = parseUiaJson(raw);
		expect(result.Elements).toEqual([]);
	});

	it('handles missing screen dimensions by using defaults', () => {
		const raw = JSON.stringify({Elements: []});
		const result = parseUiaJson(raw);
		expect(result.ScreenPhysicalWidth).toBeGreaterThan(0);
		expect(result.ScreenPhysicalHeight).toBeGreaterThan(0);
	});

	it('trims leading/trailing whitespace from raw string', () => {
		const inner = {Elements: [], ScreenPhysicalWidth: 1920, ScreenPhysicalHeight: 1080};
		const result = parseUiaJson(`\n  ${JSON.stringify(inner)}  \n`);
		expect(result.Elements).toEqual([]);
	});
});

// ─── filterElements ───────────────────────────────────────────────────────────

const makeEl = (overrides: Partial<RawUiaElement> = {}): RawUiaElement => ({
	Name: 'Test Button',
	ControlType: 'ControlType.Button',
	BoundingRectangle: {
		X: 10, Y: 10, Width: 100, Height: 40,
	},
	IsEnabled: true,
	AutomationId: '',
	...overrides,
});

describe('filterElements', () => {
	it('passes through a valid button with default control types', () => {
		const result = filterElements([makeEl()], {});
		expect(result).toHaveLength(1);
	});

	it('rejects elements with zero-width BoundingRectangle', () => {
		const el = makeEl({
			BoundingRectangle: {
				X: 0, Y: 0, Width: 0, Height: 30,
			},
		});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('rejects elements with zero-height BoundingRectangle', () => {
		const el = makeEl({
			BoundingRectangle: {
				X: 0, Y: 0, Width: 30, Height: 0,
			},
		});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('rejects elements with missing BoundingRectangle', () => {
		const el = makeEl({BoundingRectangle: null});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('rejects elements with null BoundingRectangle', () => {
		const el = makeEl({BoundingRectangle: null});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('rejects phantom off-screen elements (X < -10000)', () => {
		const el = makeEl({
			BoundingRectangle: {
				X: -32768, Y: -32768, Width: 100, Height: 40,
			},
		});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('allows slightly off-screen elements (X = -100)', () => {
		const el = makeEl({
			BoundingRectangle: {
				X: -100, Y: 0, Width: 200, Height: 40,
			},
		});
		// Only rejected if off-screen by more than 10000px
		expect(filterElements([el], {})).toHaveLength(1);
	});

	it('rejects elements with no Name and no AutomationId', () => {
		const el = makeEl({Name: '', AutomationId: ''});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('rejects elements with whitespace-only Name and no AutomationId', () => {
		const el = makeEl({Name: '   ', AutomationId: ''});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('keeps elements that have an AutomationId even if Name is empty', () => {
		const el = makeEl({Name: '', AutomationId: 'btnSubmit'});
		expect(filterElements([el], {})).toHaveLength(1);
	});

	it('rejects elements not in the default control-type list (e.g. Pane)', () => {
		const el = makeEl({ControlType: 'ControlType.Pane'});
		expect(filterElements([el], {})).toHaveLength(0);
	});

	it('respects a custom controlTypes filter', () => {
		const button = makeEl({ControlType: 'ControlType.Button'});
		const edit = makeEl({ControlType: 'ControlType.Edit'});
		const result = filterElements([button, edit], {controlTypes: ['Edit']});
		expect(result).toHaveLength(1);
		expect(result[0]?.ControlType).toBe('ControlType.Edit');
	});

	it('is case-insensitive for control type matching', () => {
		const el = makeEl({ControlType: 'ControlType.Button'});
		expect(filterElements([el], {controlTypes: ['button']})).toHaveLength(1);
		expect(filterElements([el], {controlTypes: ['BUTTON']})).toHaveLength(1);
		expect(filterElements([el], {controlTypes: ['Button']})).toHaveLength(1);
	});

	it('handles LocalizedControlType when ControlType is missing', () => {
		const el = makeEl({ControlType: undefined, LocalizedControlType: 'Button'});
		expect(filterElements([el], {})).toHaveLength(1);
	});

	it('respects maxElements cap', () => {
		const elements = Array.from({length: 300}, (_, i) => makeEl({Name: `El${i}`}));
		const result = filterElements(elements, {maxElements: 50});
		expect(result).toHaveLength(50);
	});

	it('hard-caps at 500 regardless of maxElements input', () => {
		const elements = Array.from({length: 600}, (_, i) => makeEl({Name: `El${i}`}));
		const result = filterElements(elements, {maxElements: 600});
		expect(result).toHaveLength(500);
	});

	it('defaults maxElements to 200', () => {
		const elements = Array.from({length: 300}, (_, i) => makeEl({Name: `El${i}`}));
		const result = filterElements(elements, {});
		expect(result).toHaveLength(200);
	});

	it('returns empty array for empty input', () => {
		expect(filterElements([], {})).toEqual([]);
	});
});

// ─── toProcessedElement ───────────────────────────────────────────────────────

describe('toProcessedElement', () => {
	it('produces the expected shape for a simple button', () => {
		const el: RawUiaElement = {
			Name: 'OK',
			ControlType: 'ControlType.Button',
			BoundingRectangle: {
				X: 100, Y: 200, Width: 80, Height: 30,
			},
			IsEnabled: true,
			AutomationId: '',
		};
		const result = toProcessedElement(el, 1, 1);
		expect(result.name).toBe('OK');
		expect(result.control_type).toBe('Button');
		expect(result.enabled).toBe(true);
		expect(result.coordinate).toEqual([140, 215]);
		expect(result.automation_id).toBeUndefined();
	});

	it('strips "ControlType." prefix from control_type', () => {
		const el = makeEl({ControlType: 'ControlType.Edit'});
		const result = toProcessedElement(el, 1, 1);
		expect(result.control_type).toBe('Edit');
	});

	it('includes automation_id when non-empty', () => {
		const el = makeEl({AutomationId: 'txtEmail'});
		const result = toProcessedElement(el, 1, 1);
		expect(result.automation_id).toBe('txtEmail');
	});

	it('omits automation_id when empty', () => {
		const el = makeEl({AutomationId: ''});
		const result = toProcessedElement(el, 1, 1);
		expect(result.automation_id).toBeUndefined();
	});

	it('treats IsEnabled=false correctly', () => {
		const el = makeEl({IsEnabled: false});
		const result = toProcessedElement(el, 1, 1);
		expect(result.enabled).toBe(false);
	});

	it('defaults enabled to true when IsEnabled is null', () => {
		const el = makeEl({IsEnabled: null});
		const result = toProcessedElement(el, 1, 1);
		expect(result.enabled).toBe(true);
	});

	it('falls back to AutomationId as name when Name is empty', () => {
		const el = makeEl({Name: '', AutomationId: 'myBtn'});
		const result = toProcessedElement(el, 1, 1);
		expect(result.name).toBe('myBtn');
	});

	it('applies DPI and API scale correctly to coordinate', () => {
		const el = makeEl({
			BoundingRectangle: {
				X: 300, Y: 300, Width: 100, Height: 100,
			},
		});
		// center = (350, 350); dpiScale=1.5 → logical (233.3, 233.3); apiScale=0.8 → (187, 187)
		const [x, y] = toProcessedElement(el, 1.5, 0.8).coordinate;
		const logX = 350 / 1.5;
		const logY = 350 / 1.5;
		expect(x).toBe(Math.round(logX * 0.8));
		expect(y).toBe(Math.round(logY * 0.8));
	});

	it('falls back to LocalizedControlType when ControlType is missing', () => {
		const el: RawUiaElement = {
			...makeEl(),
			ControlType: undefined,
			LocalizedControlType: 'Hyperlink',
		};
		const result = toProcessedElement(el, 1, 1);
		expect(result.control_type).toBe('Hyperlink');
	});

	it('returns coordinate as a tuple of integers', () => {
		const el = makeEl({
			BoundingRectangle: {
				X: 1, Y: 1, Width: 3, Height: 3,
			},
		});
		const [x, y] = toProcessedElement(el, 1.3, 0.7).coordinate;
		expect(Number.isInteger(x)).toBe(true);
		expect(Number.isInteger(y)).toBe(true);
	});
});
