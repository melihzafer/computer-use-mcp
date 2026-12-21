import {describe, it, expect} from 'vitest';
import {
	physicalCenterToApiCoordinate,
	parseUiaJson,
	filterElements,
	toProcessedElement,
	UIA_PS_SCRIPT,
	buildUiaScriptArgs,
	clampUiaCap,
	coerceUiaOutput,
	coerceUiaFoundOutput,
	sidecarElementToRaw,
	sidecarElementsToRaw,
	INTERACTIVE_CONTROL_TYPES,
	DEFAULT_CONTROL_TYPES,
	type PhysicalRect,
	type RawUiaElement,
	type UiaScriptOutput,
} from './uia.helpers.js';
import type {SidecarUiaElement} from '../platform/win/sidecarClient.js';
import {physicalScreenshotFrame} from './screenspace.helpers.js';
import {runPowerShellJson} from '../platform/win/ps.js';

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

// ─── physicalCenterToApiCoordinate — frame form (M3.6 canonical) ──────────────

describe('physicalCenterToApiCoordinate — frame form (M3.6 canonical)', () => {
	it('matches the legacy scale form on a 1:1 frame', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1, apiScale: 1, capturedAt: 0,
		});
		const rect: PhysicalRect = {
			X: 100, Y: 200, Width: 50, Height: 30,
		};
		expect(physicalCenterToApiCoordinate(rect, frame))
			.toEqual(physicalCenterToApiCoordinate(rect, 1, 1));
	});

	it('folds divide-then-scale into the single linear frame map at 125/150/200% DPI', () => {
		const apiScale = 1568 / 1920;
		for (const dpiScale of [1.25, 1.5, 2]) {
			const frame = physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale, apiScale, capturedAt: 0,
			});
			for (const rect of [
				{
					X: 0, Y: 0, Width: 1920, Height: 1080,
				},
				{
					X: 61, Y: 23, Width: 377, Height: 241,
				},
				{
					X: 1901, Y: 1023, Width: 13, Height: 29,
				},
			]) {
				const frameResult = physicalCenterToApiCoordinate(rect, frame);
				const legacyResult = physicalCenterToApiCoordinate(rect, dpiScale, apiScale);
				expect(frameResult).toEqual(legacyResult);
			}
		}
	});

	it('maps a negative-origin secondary display via frame.origin', () => {
		// Birincilin sol-üstünde 150% ikincil monitör: mantıksal yerleşim
		// (-1920, -1080) → fiziksel köken (-2880, -1620). UIA BoundingRectangle
		// fiziksel pikseldir; merkez hesabı kökene göre kayar, özel durum yok.
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080,
			originX: -2880, originY: -1620,
			dpiScale: 1.5, apiScale: 1, capturedAt: 0,
		});
		// Monitörün sol üstündeki 60x30 düğme: merkez (-2850, -1605) → (20, 10)
		const rect: PhysicalRect = {
			X: -2880, Y: -1620, Width: 60, Height: 30,
		};
		expect(physicalCenterToApiCoordinate(rect, frame)).toEqual([20, 10]);
	});
});

// ─── canonical control type lists ─────────────────────────────────────────────

describe('canonical control type lists', () => {
	it('INTERACTIVE_CONTROL_TYPES has no text-only members', () => {
		expect(INTERACTIVE_CONTROL_TYPES).not.toContain('text');
		expect(INTERACTIVE_CONTROL_TYPES).not.toContain('tree');
	});

	it('INTERACTIVE_CONTROL_TYPES covers the clickable core', () => {
		for (const t of ['button', 'edit', 'hyperlink', 'menuitem', 'checkbox', 'radiobutton', 'combobox', 'listitem', 'tabitem', 'slider', 'custom']) {
			expect(INTERACTIVE_CONTROL_TYPES).toContain(t);
		}
	});

	it('DEFAULT_CONTROL_TYPES is INTERACTIVE plus text containers', () => {
		for (const t of INTERACTIVE_CONTROL_TYPES) {
			expect(DEFAULT_CONTROL_TYPES).toContain(t);
		}

		expect(DEFAULT_CONTROL_TYPES).toContain('text');
		expect(DEFAULT_CONTROL_TYPES).toContain('tree');
	});
});

// ─── UIA_PS_SCRIPT (static contract) ─────────────────────────────────────────

describe('UIA_PS_SCRIPT', () => {
	it('is fully static: no runtime interpolation survives in the script text', () => {
		// ${PS_JSON_BEGIN}/${PS_JSON_END} were substituted at module load —
		// the emitted script must contain no template interpolation at all.
		expect(UIA_PS_SCRIPT).not.toContain('${');
	});

	it('is sentinel-framed and reads args from the CU_ARGS env channel', () => {
		expect(UIA_PS_SCRIPT).toContain('<<CU_PS_JSON_BEGIN_V1>>');
		expect(UIA_PS_SCRIPT).toContain('<<CU_PS_JSON_END_V1>>');
		expect(UIA_PS_SCRIPT).toContain('$env:CU_ARGS');
		expect(UIA_PS_SCRIPT).toContain('[System.Convert]::FromBase64String($env:CU_ARGS)');
	});

	it('bakes in the CacheRequest invariants', () => {
		// TreeScope must be Subtree (Descendants/Children poison .Current reads)
		expect(UIA_PS_SCRIPT).toContain('TreeScope = [System.Windows.Automation.TreeScope]::Subtree');
		// Activate/Pop return values must not leak into the pipeline
		expect(UIA_PS_SCRIPT).toContain('$null = $cacheRequest.Activate()');
		expect(UIA_PS_SCRIPT).toContain('$null = $cacheRequest.Pop()');
	});

	it('resolves ControlType via static fields, never [Enum]::Parse', () => {
		expect(UIA_PS_SCRIPT).toContain('[System.Windows.Automation.ControlType].GetField(');
		expect(UIA_PS_SCRIPT).not.toContain('[Enum]::Parse');
	});

	it('guards the CU_ARGS arity', () => {
		expect(UIA_PS_SCRIPT).toContain('CU_ARGS must decode to 5 values');
	});
});

// ─── clampUiaCap ──────────────────────────────────────────────────────────────

describe('clampUiaCap', () => {
	it('defaults to 1 for undefined', () => {
		expect(clampUiaCap(undefined)).toBe(1);
	});

	it('defaults to 1 for non-finite values', () => {
		expect(clampUiaCap(Number.NaN)).toBe(1);
		expect(clampUiaCap(Number.POSITIVE_INFINITY)).toBe(1);
	});

	it('clamps below 1 up to 1', () => {
		expect(clampUiaCap(0)).toBe(1);
		expect(clampUiaCap(-25)).toBe(1);
	});

	it('clamps above 5000 down to 5000', () => {
		expect(clampUiaCap(9999)).toBe(5000);
	});

	it('floors and passes through in-range values', () => {
		expect(clampUiaCap(40.9)).toBe(40);
		expect(clampUiaCap(500)).toBe(500);
	});
});

// ─── buildUiaScriptArgs ───────────────────────────────────────────────────────

describe('buildUiaScriptArgs', () => {
	it('builds foreground args with empty title and query', () => {
		expect(buildUiaScriptArgs({mode: 'foreground', cap: 25, controlTypes: ['Button']}))
			.toEqual(['foreground', '', 25, ['Button'], '']);
	});

	it('builds title args preserving the filter', () => {
		expect(buildUiaScriptArgs({
			mode: 'title', titleFilter: 'Notepad', cap: 10, controlTypes: ['button', 'edit'],
		}))
			.toEqual(['title', 'Notepad', 10, ['button', 'edit'], '']);
	});

	it('keeps the query for the early-exit Found/MatchName shape', () => {
		expect(buildUiaScriptArgs({
			mode: 'foreground', cap: 1, controlTypes: [], query: 'file',
		}))
			.toEqual(['foreground', '', 1, [], 'file']);
	});

	it('drops empty and whitespace-only control type entries', () => {
		const args = buildUiaScriptArgs({mode: 'foreground', cap: 5, controlTypes: ['Button', '', '   ', 'Edit']});
		expect(args[3]).toEqual(['Button', 'Edit']);
	});

	it('uses an empty control type list when none is given', () => {
		const args = buildUiaScriptArgs({mode: 'foreground', cap: 5});
		expect(args[3]).toEqual([]);
	});

	it('clears the title filter for foreground mode', () => {
		const args = buildUiaScriptArgs({mode: 'foreground', titleFilter: 'Oops', cap: 5});
		expect(args[1]).toBe('');
	});

	it('clamps the cap into range', () => {
		expect(buildUiaScriptArgs({mode: 'foreground', cap: -3})[2]).toBe(1);
		expect(buildUiaScriptArgs({mode: 'foreground', cap: 60.7})[2]).toBe(60);
	});

	it('preserves U+2019 in the title filter (env channel, no escaping needed)', () => {
		const title = '\u2019no-such-window-\u2019-quote';
		const args = buildUiaScriptArgs({
			mode: 'title', titleFilter: title, cap: 10, controlTypes: ['button'], query: '',
		});
		expect(args[1]).toBe(title);

		// CU_ARGS transport: base64(UTF-8(JSON)) round-trip must be lossless
		const encoded = Buffer.from(JSON.stringify(args), 'utf8').toString('base64');
		const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as unknown[];
		expect(decoded[1]).toBe(title);
		expect(decoded).toEqual(args);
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
			Hwnd: 0,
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

	it('passes the Error field through', () => {
		const raw = JSON.stringify({
			Elements: [],
			WindowTitle: null,
			ScreenPhysicalWidth: 1920,
			ScreenPhysicalHeight: 1080,
			Hwnd: 0,
			Error: 'No window found matching title: Whatever',
		});
		const result = parseUiaJson(raw);
		expect(result.Error).toBe('No window found matching title: Whatever');
	});

	it('omits Error when absent', () => {
		const raw = JSON.stringify({Elements: [], ScreenPhysicalWidth: 1920, ScreenPhysicalHeight: 1080});
		const result = parseUiaJson(raw);
		expect(result.Error).toBeUndefined();
	});

	it('passes the Hwnd field through', () => {
		const raw = JSON.stringify({
			Elements: [], Hwnd: 197084, ScreenPhysicalWidth: 1920, ScreenPhysicalHeight: 1080,
		});
		const result = parseUiaJson(raw);
		expect(result.Hwnd).toBe(197084);
	});

	it('defaults Hwnd to 0 when missing', () => {
		const result = parseUiaJson('');
		expect(result.Hwnd).toBe(0);
	});
});

// ─── coerceUiaOutput ──────────────────────────────────────────────────────────

describe('coerceUiaOutput', () => {
	it('coerces a well-formed payload', () => {
		const payload = {
			Elements: [{
				Name: 'OK', ControlType: 'ControlType.Button', BoundingRectangle: {
					X: 0, Y: 0, Width: 10, Height: 10,
				},
			}],
			WindowTitle: 'Calculator',
			ScreenPhysicalWidth: 2560,
			ScreenPhysicalHeight: 1440,
			Hwnd: 1234,
		};
		const result = coerceUiaOutput(payload);
		expect(result.Elements).toHaveLength(1);
		expect(result.WindowTitle).toBe('Calculator');
		expect(result.ScreenPhysicalWidth).toBe(2560);
		expect(result.Hwnd).toBe(1234);
		expect(result.Error).toBeUndefined();
	});

	it('carries the script Error through', () => {
		const result = coerceUiaOutput({
			Elements: [],
			WindowTitle: null,
			ScreenPhysicalWidth: 1920,
			ScreenPhysicalHeight: 1080,
			Hwnd: 0,
			Error: 'GetForegroundWindow returned null; no foreground window detected.',
		});
		expect(result.Error).toBe('GetForegroundWindow returned null; no foreground window detected.');
	});

	it('returns the safe fallback for non-object payloads without throwing', () => {
		for (const payload of [null, 'str', 42, [], [{Elements: []}]]) {
			const result = coerceUiaOutput(payload);
			expect(result.Elements).toEqual([]);
			expect(result.ScreenPhysicalWidth).toBeGreaterThan(0);
			expect(result.Hwnd).toBe(0);
		}
	});

	it('skips non-object entries in a malformed Elements array', () => {
		const result = coerceUiaOutput({Elements: [{Name: 'A'}, 'junk', 3, null, {Name: 'B'}]});
		expect(result.Elements).toHaveLength(2);
	});

	it('falls back to default screen dimensions when numbers are missing', () => {
		const result = coerceUiaOutput({Elements: []});
		expect(result.ScreenPhysicalWidth).toBe(1920);
		expect(result.ScreenPhysicalHeight).toBe(1080);
		expect(result.Hwnd).toBe(0);
		expect(result.WindowTitle).toBeNull();
	});
});

// ─── coerceUiaFoundOutput ─────────────────────────────────────────────────────

describe('coerceUiaFoundOutput', () => {
	it('coerces a positive match with name and hwnd', () => {
		const result = coerceUiaFoundOutput({Found: true, MatchName: 'File', Hwnd: 42});
		expect(result.Found).toBe(true);
		expect(result.MatchName).toBe('File');
		expect(result.Hwnd).toBe(42);
		expect(result.Error).toBeUndefined();
	});

	it('coerces a no-match payload', () => {
		const result = coerceUiaFoundOutput({Found: false, MatchName: null, Hwnd: 42});
		expect(result.Found).toBe(false);
		expect(result.MatchName).toBeNull();
	});

	it('carries the script Error through', () => {
		const result = coerceUiaFoundOutput({Found: false, MatchName: null, Error: 'boom'});
		expect(result.Found).toBe(false);
		expect(result.Error).toBe('boom');
	});

	it('returns a safe not-found for garbage payloads without throwing', () => {
		for (const payload of [null, 'x', 7, [], {}]) {
			const result = coerceUiaFoundOutput(payload);
			expect(result.Found).toBe(false);
			expect(result.MatchName).toBeNull();
			expect(result.Hwnd).toBe(0);
		}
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

	it('accepts the canonical const list without spreading', () => {
		const result = filterElements([makeEl()], {controlTypes: INTERACTIVE_CONTROL_TYPES});
		expect(result).toHaveLength(1);
	});
});

// ─── filter-before-cap: realistic window fixtures ─────────────────────────────

/**
 * Deterministic synthetic window dump. CYCLE repeats every 13 elements; the
 * interactive members are Button (1), Edit (3), Hyperlink (5), ListItem (7)
 * and Custom (10) — 5 interactive per full cycle.
 */
const CYCLE = [
	'Pane',
	'Button',
	'Document',
	'Edit',
	'Thumb',
	'Hyperlink',
	'TitleBar',
	'ListItem',
	'Text',
	'ToolBar',
	'Custom',
	'DataItem',
	'StatusBar',
];
const INTERACTIVE_CYCLE_TYPES = new Set(['Button', 'Edit', 'Hyperlink', 'ListItem', 'Custom']);

function buildWindowFixture(total: number): RawUiaElement[] {
	return Array.from({length: total}, (_, i) => {
		const type = CYCLE[i % CYCLE.length]!;
		return makeEl({
			Name: `Node ${i}`,
			ControlType: `ControlType.${type}`,
			BoundingRectangle: {
				X: (i % 40) * 30,
				Y: Math.floor(i / 40) * 20,
				Width: 20,
				Height: 10,
			},
		});
	});
}

describe('filterElements — filter-before-cap on window fixtures', () => {
	it('returns ALL interactive elements from a 1238-node fixture', () => {
		const fixture = buildWindowFixture(1238);

		// 1238 = 13*95 + 3: full cycles contribute 95*5 interactive elements,
		// the 3-node remainder (Pane, Button, Document) adds one Button.
		const expectedInteractive = (95 * 5) + 1;
		expect(expectedInteractive).toBe(476);

		const result = filterElements(fixture, {
			controlTypes: INTERACTIVE_CONTROL_TYPES,
			maxElements: 500,
		});

		expect(result).toHaveLength(expectedInteractive);

		// Dönen her eleman gerçekten interaktif tipte olmalı
		for (const el of result) {
			const bare = (el.ControlType ?? '').replace(/^ControlType\./i, '');
			expect(INTERACTIVE_CYCLE_TYPES.has(bare)).toBe(true);
		}
	});

	it('caps AFTER filtering: interactive elements past the raw cap position are still returned', () => {
		// Eski (kırık) davranış: ham liste önce kesilir, sonra filtrelenirdi —
		// son 100 düğümdeki butonlar kaybolurdu.
		const panes = Array.from({length: 900}, (_, i) => makeEl({
			Name: `Pane ${i}`,
			ControlType: 'ControlType.Pane',
		}));
		const buttons = Array.from({length: 100}, (_, i) => makeEl({
			Name: `Button ${i}`,
			ControlType: 'ControlType.Button',
		}));

		const result = filterElements([...panes, ...buttons], {
			controlTypes: INTERACTIVE_CONTROL_TYPES,
			maxElements: 200,
		});

		expect(result).toHaveLength(100);
		expect(result.every((el) => el.ControlType === 'ControlType.Button')).toBe(true);
	});

	it('still enforces the cap when matching elements exceed it', () => {
		// 1300 = 13*100 → tam 500 interaktif eleman; cap 500
		const fixture = buildWindowFixture(1300);
		const result = filterElements(fixture, {
			controlTypes: INTERACTIVE_CONTROL_TYPES,
			maxElements: 500,
		});
		expect(result).toHaveLength(500);
	});

	it('default filter keeps Text elements for list_ui_elements semantics', () => {
		const textEl = makeEl({Name: 'Some label', ControlType: 'ControlType.Text'});
		const treeEl = makeEl({Name: 'Tree thing', ControlType: 'ControlType.Tree'});
		expect(filterElements([textEl], {})).toHaveLength(1);
		expect(filterElements([treeEl], {})).toHaveLength(1);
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

// ─── toProcessedElement — frame form (M3.6 canonical) ──────────────────────────

describe('toProcessedElement — frame form (M3.6 canonical)', () => {
	it('matches the legacy scale form on a 1:1 frame', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1, apiScale: 1, capturedAt: 0,
		});
		const el = makeEl({
			BoundingRectangle: {
				X: 100, Y: 200, Width: 80, Height: 30,
			},
		});
		expect(toProcessedElement(el, frame)).toEqual(toProcessedElement(el, 1, 1));
	});

	it('produces identical values to the legacy scale form at 125/150/200% DPI', () => {
		const apiScale = 1568 / 1920;
		for (const dpiScale of [1.25, 1.5, 2]) {
			const frame = physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale, apiScale, capturedAt: 0,
			});
			const el = makeEl({
				BoundingRectangle: {
					X: 61, Y: 23, Width: 377, Height: 241,
				},
			});
			expect(toProcessedElement(el, frame)).toEqual(toProcessedElement(el, dpiScale, apiScale));
		}
	});

	it('keeps the data shaping (name/type/enabled/automation_id) intact on the frame path', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1, apiScale: 1, capturedAt: 0,
		});
		const el = makeEl({
			Name: 'OK',
			ControlType: 'ControlType.Button',
			AutomationId: 'btnOk',
			BoundingRectangle: {
				X: 100, Y: 200, Width: 80, Height: 30,
			},
		});
		const result = toProcessedElement(el, frame);
		expect(result.name).toBe('OK');
		expect(result.control_type).toBe('Button');
		expect(result.enabled).toBe(true);
		expect(result.automation_id).toBe('btnOk');
		expect(result.coordinate).toEqual([140, 215]);
	});
});

// ─── sidecarElementToRaw / sidecarElementsToRaw (M5a schema mapping) ─────────

// Real sidecar shape: runtimeId is the raw UIA int[] (e.g. [42,1234]).
const SIDECAR_ELEMENT: SidecarUiaElement = {
	runtimeId: [42, 1234],
	name: 'OK',
	controlType: 'ControlType.Button',
	localizedControlType: 'button',
	automationId: 'btnOk',
	bounds: {
		x: 100, y: 200, width: 80, height: 30,
	},
	enabled: false,
	hwnd: 4242,
};

describe('sidecarElementToRaw', () => {
	it('maps a validated sidecar element onto the M1 row shape, carrying the runtimeId array', () => {
		expect(sidecarElementToRaw(SIDECAR_ELEMENT)).toEqual({
			Name: 'OK',
			ControlType: 'ControlType.Button',
			LocalizedControlType: 'button',
			BoundingRectangle: {
				X: 100, Y: 200, Width: 80, Height: 30,
			},
			IsEnabled: false,
			AutomationId: 'btnOk',
			RuntimeId: [42, 1234],
		});
	});

	it('carries the runtimeId array without losing identity (copied, never aliased)', () => {
		const element: SidecarUiaElement = {...SIDECAR_ELEMENT, runtimeId: [42, 1234]};
		const raw = sidecarElementToRaw(element);
		element.runtimeId!.push(9_999);
		expect(raw.RuntimeId).toEqual([42, 1234]);
	});

	it('maps the sidecar bounds:null / runtimeId:null rows to a null rect and no RuntimeId', () => {
		const raw = sidecarElementToRaw({...SIDECAR_ELEMENT, bounds: null, runtimeId: null});
		expect(raw.BoundingRectangle).toBeNull();
		expect('RuntimeId' in raw).toBe(false);
	});

	it('maps empty strings (normalized sidecar nulls) without inventing values', () => {
		const raw = sidecarElementToRaw({
			...SIDECAR_ELEMENT, name: '', localizedControlType: '', automationId: '',
		});
		expect(raw.Name).toBe('');
		expect(raw.LocalizedControlType).toBe('');
		expect(raw.AutomationId).toBe('');
	});

	it('feeds the shared filter/convert tail identically to a hand-written M1 row', () => {
		const handWritten: RawUiaElement = {
			Name: 'OK',
			ControlType: 'ControlType.Button',
			LocalizedControlType: 'button',
			BoundingRectangle: {
				X: 100, Y: 200, Width: 80, Height: 30,
			},
			IsEnabled: false,
			AutomationId: 'btnOk',
		};
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.5, apiScale: 1, capturedAt: 0,
		});
		const mapped = sidecarElementToRaw(SIDECAR_ELEMENT);
		// M1 satırı RuntimeId taşımaz; eşlenen satırın tek fazlalığı kimlik taşımasıdır.
		expect({...mapped, RuntimeId: undefined}).toEqual(handWritten);
		expect(mapped.RuntimeId).toEqual([42, 1234]);
		expect(toProcessedElement(mapped, frame))
			.toEqual(toProcessedElement(handWritten, frame));
	});

	it('keeps whatever controlType prefix form the sidecar sends (consumers strip it)', () => {
		const bare = sidecarElementToRaw({...SIDECAR_ELEMENT, controlType: 'Button'});
		expect(bare.ControlType).toBe('Button');
		// matchesControlType normalize eder — iki form da aynı filtre sonucunu verir
		expect(filterElements([sidecarElementToRaw(SIDECAR_ELEMENT)], {controlTypes: ['button']})).toHaveLength(1);
		expect(filterElements([bare], {controlTypes: ['button']})).toHaveLength(1);
	});

	it('keeps the carried runtimeId through the shared filter tail', () => {
		const filtered = filterElements([sidecarElementToRaw(SIDECAR_ELEMENT)], {controlTypes: ['button']});
		expect(filtered).toHaveLength(1);
		expect(filtered[0]?.RuntimeId).toEqual([42, 1234]);
	});
});

describe('sidecarElementsToRaw', () => {
	it('maps every element preserving order, length and per-element identity', () => {
		const second: SidecarUiaElement = {
			...SIDECAR_ELEMENT,
			runtimeId: [43, 1234],
			name: 'Cancel',
			bounds: {
				x: 200, y: 200, width: 80, height: 30,
			},
		};
		const raw = sidecarElementsToRaw([SIDECAR_ELEMENT, second]);
		expect(raw).toHaveLength(2);
		expect(raw[0]?.Name).toBe('OK');
		expect(raw[1]?.Name).toBe('Cancel');
		expect(raw[0]?.RuntimeId).toEqual([42, 1234]);
		expect(raw[1]?.RuntimeId).toEqual([43, 1234]);
	});

	it('returns an empty array for an empty snapshot', () => {
		expect(sidecarElementsToRaw([])).toEqual([]);
	});
});

// ─── Integration: real powershell.exe round-trip (Windows only) ────────────────

const IS_WINDOWS = process.platform === 'win32';

describe.skipIf(!IS_WINDOWS)('UIA_PS_SCRIPT integration (real powershell.exe)', () => {
	// U+2019 klasik "naif tırnak kaçışı" payload'ıdır: CU_ARGS env kanalı
	// üzerinden gittiği için betik metninden kopma imkânı yoktur; betik hata
	// mesajında başlığı bozulmadan geri vermeli.
	it('round-trips a U+2019 title through CU_ARGS without breaking out', async () => {
		const title = '\u2019no-such-window-\u2019-quote';
		const payload = await runPowerShellJson(
			UIA_PS_SCRIPT,
			buildUiaScriptArgs({
				mode: 'title', titleFilter: title, cap: 10, controlTypes: ['button', 'edit'], query: '',
			}),
			{timeout: 30_000, maxBuffer: 8 * 1024 * 1024},
		);

		const out = coerceUiaOutput(payload);
		expect(out.Elements).toEqual([]);
		expect(out.Error).toContain('No window found matching title');
		expect(out.Error).toContain(title);
	}, 60_000);

	it('returns a well-formed framed payload for the foreground window', async () => {
		const payload = await runPowerShellJson(
			UIA_PS_SCRIPT,
			buildUiaScriptArgs({mode: 'foreground', cap: 25, controlTypes: ['button', 'edit']}),
			{timeout: 30_000, maxBuffer: 8 * 1024 * 1024},
		);

		const out = coerceUiaOutput(payload);
		expect(Array.isArray(out.Elements)).toBe(true);
		expect(out.ScreenPhysicalWidth).toBeGreaterThan(0);
		expect(out.ScreenPhysicalHeight).toBeGreaterThan(0);
		expect(out.Hwnd).toBeGreaterThanOrEqual(0);
		expect(out.Error).toBeUndefined();
	}, 60_000);
});
