import {readFileSync} from 'node:fs';
import {
	describe, it, expect, vi,
} from 'vitest';
import {
	sanitizeMacroName,
	parseMacroFile,
	validateActions,
	macroSummary,
	physicalToApiCoordinate,
	parseRecorderLines,
	eventsToActions,
	buildRecorderScript,
	isRecordingEnabled,
	resolveForegroundApp,
	RECORDING_ENABLE_ENV,
	clampRecordingDurationMs,
	MAX_RECORDING_DURATION_MS,
	resolveUniqueMacroName,
	type Macro,
	type RawEvent,
} from './macros.helpers.js';
import {physicalScreenshotFrame} from './screenspace.helpers.js';

// Testlerde kullanılan geçerli aksiyon setleri
const VALID_ACTIONS = new Set([
	'key',
	'type',
	'mouse_move',
	'left_click',
	'left_click_drag',
	'right_click',
	'middle_click',
	'double_click',
	'triple_click',
	'scroll',
	'hold_key',
	'left_mouse_down',
	'left_mouse_up',
	'wait',
	'zoom',
	'get_screenshot',
	'get_cursor_position',
]);

const identity = (p: {x: number; y: number}) => p;

// ─── sanitizeMacroName ────────────────────────────────────────────────────────

describe('sanitizeMacroName', () => {
	it('allows simple alphanumeric names', () => {
		expect(sanitizeMacroName('hello')).toBe('hello');
		expect(sanitizeMacroName('Hello123')).toBe('Hello123');
		expect(sanitizeMacroName('my_macro')).toBe('my_macro');
		expect(sanitizeMacroName('my-macro')).toBe('my-macro');
	});

	it('allows spaces and trims surrounding whitespace', () => {
		expect(sanitizeMacroName('  open browser  ')).toBe('open browser');
	});

	it('strips disallowed characters (dots, colons, etc.)', () => {
		// Nokta ve diğer izinsiz karakterler kaldırılır
		expect(sanitizeMacroName('name.with.dots')).toBe('namewithdots');
		expect(sanitizeMacroName('hello@world!')).toBe('helloworld');
	});

	// Path traversal — bunların hepsi hata fırlatmalı
	it('rejects path with forward slash', () => {
		expect(() => sanitizeMacroName('a/b')).toThrow(/path separator/);
		expect(() => sanitizeMacroName('../etc/passwd')).toThrow(/path separator/);
	});

	it('rejects path with backslash', () => {
		expect(() => sanitizeMacroName('a\\b')).toThrow(/path separator/);
		expect(() => sanitizeMacroName('..\\..\\x')).toThrow(/path separator/);
	});

	it('rejects double-dot without slash', () => {
		expect(() => sanitizeMacroName('a..b')).toThrow(/\.\./);
	});

	it('rejects drive letters', () => {
		expect(() => sanitizeMacroName('C:\\x')).toThrow(/drive letter|path separator/);
		expect(() => sanitizeMacroName('D:')).toThrow(/drive letter/);
	});

	it('rejects null bytes', () => {
		expect(() => sanitizeMacroName('name\0evil')).toThrow(/null byte/);
	});

	it('rejects empty string', () => {
		expect(() => sanitizeMacroName('')).toThrow(/empty/);
	});

	it('rejects whitespace-only string', () => {
		expect(() => sanitizeMacroName('   ')).toThrow(/empty/);
	});

	it('rejects string that becomes empty after sanitization', () => {
		// Sadece özel karakterler
		expect(() => sanitizeMacroName('!@#$%^&*()')).toThrow(/empty/);
	});

	it('does not allow results with path chars even if input would survive strip', () => {
		// Sonuç /^[A-Za-z0-9 _-]+$/ regex'ini geçmeli
		const result = sanitizeMacroName('hello world');
		expect(/^[A-Za-z0-9 _-]+$/.test(result)).toBe(true);
	});
});

// ─── parseMacroFile ───────────────────────────────────────────────────────────

describe('parseMacroFile', () => {
	const validMacro: Macro = {
		name: 'test',
		created_at: '2026-06-11T10:00:00.000Z',
		actions: [{action: 'left_click', coordinate: [100, 200]}],
	};

	it('parses a valid macro object', () => {
		const result = parseMacroFile(validMacro, VALID_ACTIONS);
		expect(result.name).toBe('test');
		expect(result.actions).toHaveLength(1);
	});

	it('parses a macro with optional description', () => {
		const withDesc = {...validMacro, description: 'Test macro'};
		const result = parseMacroFile(withDesc, VALID_ACTIONS);
		expect(result.description).toBe('Test macro');
	});

	it('throws for null input', () => {
		expect(() => parseMacroFile(null, VALID_ACTIONS)).toThrow(/malformed/);
	});

	it('throws for array input', () => {
		expect(() => parseMacroFile([], VALID_ACTIONS)).toThrow(/malformed/);
	});

	it('throws for missing name', () => {
		const bad = {...validMacro, name: undefined};
		expect(() => parseMacroFile(bad, VALID_ACTIONS)).toThrow(/"name"/);
	});

	it('throws for empty name', () => {
		const bad = {...validMacro, name: ''};
		expect(() => parseMacroFile(bad, VALID_ACTIONS)).toThrow(/"name"/);
	});

	it('throws for invalid created_at', () => {
		const bad = {...validMacro, created_at: 'not-a-date'};
		expect(() => parseMacroFile(bad, VALID_ACTIONS)).toThrow(/"created_at"/);
	});

	it('throws for missing actions', () => {
		const bad = {...validMacro, actions: undefined};
		expect(() => parseMacroFile(bad as unknown as Record<string, unknown>, VALID_ACTIONS)).toThrow(/"actions"/);
	});

	it('throws for empty actions array', () => {
		const bad = {...validMacro, actions: []};
		expect(() => parseMacroFile(bad, VALID_ACTIONS)).toThrow(/at least one/);
	});

	it('throws for non-object description', () => {
		const bad = {...validMacro, description: 42};
		expect(() => parseMacroFile(bad as unknown as Record<string, unknown>, VALID_ACTIONS)).toThrow(/"description"/);
	});

	it('throws for unknown action type', () => {
		const bad = {...validMacro, actions: [{action: 'fly_to_moon', coordinate: [0, 0]}]};
		expect(() => parseMacroFile(bad, VALID_ACTIONS)).toThrow(/unknown action type/);
	});

	it('throws for action missing action field', () => {
		const bad = {...validMacro, actions: [{coordinate: [0, 0]}] as unknown[]};
		expect(() => parseMacroFile(bad as unknown as Record<string, unknown>, VALID_ACTIONS)).toThrow(/missing the "action"/);
	});
});

// ─── validateActions ──────────────────────────────────────────────────────────

describe('validateActions', () => {
	it('passes for valid action list', () => {
		expect(() => {
			validateActions(
				[{action: 'left_click'}, {action: 'type', text: 'hi'}],
				VALID_ACTIONS,
			);
		}).not.toThrow();
	});

	it('throws for non-object item', () => {
		expect(() => {
			validateActions(['left_click'], VALID_ACTIONS);
		}).toThrow(/not an object/);
	});

	it('throws for missing action field', () => {
		expect(() => {
			validateActions([{x: 1}], VALID_ACTIONS);
		}).toThrow(/missing the "action"/);
	});

	it('throws for unknown action', () => {
		expect(() => {
			validateActions([{action: 'unknown_action'}], VALID_ACTIONS);
		}).toThrow(/unknown action type/);
	});

	it('reports correct index in error', () => {
		expect(() => {
			validateActions([
				{action: 'left_click'},
				{action: 'bad_action'},
			], VALID_ACTIONS);
		}).toThrow(/index 1/);
	});
});

// ─── macroSummary ─────────────────────────────────────────────────────────────

describe('macroSummary', () => {
	it('returns summary without description', () => {
		const macro: Macro = {
			name: 'login',
			created_at: '2026-01-01T00:00:00.000Z',
			actions: [{action: 'type'}, {action: 'key'}],
		};
		const summary = macroSummary(macro);
		expect(summary.name).toBe('login');
		expect(summary.action_count).toBe(2);
		expect(summary.description).toBeUndefined();
		expect(summary.created_at).toBe('2026-01-01T00:00:00.000Z');
	});

	it('includes description when present', () => {
		const macro: Macro = {
			name: 'login',
			created_at: '2026-01-01T00:00:00.000Z',
			description: 'Logs into the app',
			actions: [{action: 'type'}],
		};
		expect(macroSummary(macro).description).toBe('Logs into the app');
	});
});

// ─── physicalToApiCoordinate ──────────────────────────────────────────────────

describe('physicalToApiCoordinate', () => {
	it('identity on a 1:1 frame (100% DPI, no API downscale)', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1, apiScale: 1, capturedAt: 0,
		});
		expect(physicalToApiCoordinate({x: 100, y: 200}, frame)).toEqual({x: 100, y: 200});
	});

	it('halves coordinates at dpiScale=2, apiScale=1', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 2, apiScale: 1, capturedAt: 0,
		});
		expect(physicalToApiCoordinate({x: 200, y: 400}, frame)).toEqual({x: 100, y: 200});
	});

	it('applies apiScale after dpiScale (frame scale = apiScale / dpiScale)', () => {
		// 200 fiziksel / 2 dpi = 100 mantıksal; 100 * 0.5 api = 50
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 2, apiScale: 0.5, capturedAt: 0,
		});
		expect(physicalToApiCoordinate({x: 200, y: 400}, frame)).toEqual({x: 50, y: 100});
	});

	it('rounds to nearest integer', () => {
		// 100 / 3 ≈ 33.33; round → 33
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 3, apiScale: 1, capturedAt: 0,
		});
		const result = physicalToApiCoordinate({x: 100, y: 99}, frame);
		expect(result.x).toBe(33);
		expect(result.y).toBe(33);
	});

	it('handles zero coordinates', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.5, apiScale: 0.8, capturedAt: 0,
		});
		expect(physicalToApiCoordinate({x: 0, y: 0}, frame)).toEqual({x: 0, y: 0});
	});

	it('maps a negative-origin secondary display via frame.origin', () => {
		// Birincilin sol-üstünde 150% ikincil monitör: mantıksal yerleşim
		// (-1920, -1080) → fiziksel köken (-2880, -1620). GetCursorPos fiziksel
		// piksel yazar; köken frame'den gelir, özel durum yok.
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080,
			originX: -2880, originY: -1620,
			dpiScale: 1.5, apiScale: 1, capturedAt: 0,
		});
		// Monitörün sol üst köşesi → görüntüde (0, 0)
		expect(physicalToApiCoordinate({x: -2880, y: -1620}, frame)).toEqual({x: 0, y: 0});
		// Monitör içinde 60x30 fiziksel piksel → 60/1.5=40, 30/1.5=20
		expect(physicalToApiCoordinate({x: -2820, y: -1590}, frame)).toEqual({x: 40, y: 20});
	});

	it('matches the v1 divide-then-scale formula at 125/150/200% DPI', () => {
		const apiScale = 1568 / 2400;
		for (const dpiScale of [1.25, 1.5, 2]) {
			const frame = physicalScreenshotFrame({
				logicalWidth: 2400, logicalHeight: 1600, dpiScale, apiScale, capturedAt: 0,
			});
			for (const p of [
				{x: 37, y: 11},
				{x: 2400, y: 1600},
				{x: 1234, y: 777},
				{x: 999, y: 501},
			]) {
				const expected = {
					x: Math.round((p.x / dpiScale) * apiScale),
					y: Math.round((p.y / dpiScale) * apiScale),
				};
				expect(physicalToApiCoordinate(p, frame)).toEqual(expected);
			}
		}
	});
});

// ─── parseRecorderLines ───────────────────────────────────────────────────────

describe('parseRecorderLines', () => {
	it('parses click events', () => {
		const lines = [
			JSON.stringify({
				type: 'left_click', x: 100, y: 200, ts: 1000,
			}),
		];
		const events = parseRecorderLines(lines);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({type: 'left_click', x: 100, y: 200});
	});

	it('parses key events', () => {
		const lines = [
			JSON.stringify({type: 'keydown', key: 'a', ts: 1000}),
			JSON.stringify({type: 'keyup', key: 'a', ts: 1010}),
		];
		const events = parseRecorderLines(lines);
		expect(events).toHaveLength(2);
		expect(events[0]).toMatchObject({type: 'keydown', key: 'a'});
	});

	it('skips empty lines', () => {
		const lines = ['', '   ', JSON.stringify({
			type: 'left_click', x: 0, y: 0, ts: 0,
		})];
		expect(parseRecorderLines(lines)).toHaveLength(1);
	});

	it('skips invalid JSON', () => {
		const lines = ['not json', '{broken'];
		expect(parseRecorderLines(lines)).toHaveLength(0);
	});

	it('skips events with unknown type', () => {
		const lines = [JSON.stringify({
			type: 'double_spin', x: 0, y: 0, ts: 0,
		})];
		expect(parseRecorderLines(lines)).toHaveLength(0);
	});

	it('skips click events missing coordinates', () => {
		const lines = [JSON.stringify({type: 'left_click', ts: 0})];
		expect(parseRecorderLines(lines)).toHaveLength(0);
	});

	it('handles mouse_move events', () => {
		const lines = [JSON.stringify({
			type: 'mouse_move', x: 50, y: 60, ts: 0,
		})];
		const events = parseRecorderLines(lines);
		expect(events[0]).toMatchObject({type: 'mouse_move', x: 50, y: 60});
	});

	it('returns empty array for empty input', () => {
		expect(parseRecorderLines([])).toHaveLength(0);
	});
});

// ─── eventsToActions ──────────────────────────────────────────────────────────

describe('eventsToActions', () => {
	it('converts a left_click to left_click action', () => {
		const events: RawEvent[] = [{
			type: 'left_click', x: 100, y: 200, ts: 0,
		}];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({action: 'left_click', coordinate: [100, 200]});
	});

	it('converts right_click and middle_click', () => {
		const events: RawEvent[] = [
			{
				type: 'right_click', x: 10, y: 20, ts: 0,
			},
			{
				type: 'middle_click', x: 30, y: 40, ts: 1,
			},
		];
		const actions = eventsToActions(events, identity);
		expect(actions[0]?.action).toBe('right_click');
		expect(actions[1]?.action).toBe('middle_click');
	});

	it('coalesces consecutive char keydowns into a single type action', () => {
		const events: RawEvent[] = [
			{type: 'keydown', key: 'h', ts: 0},
			{type: 'keydown', key: 'i', ts: 10},
		];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({action: 'type', text: 'hi'});
	});

	it('flushes char buffer before special key', () => {
		const events: RawEvent[] = [
			{type: 'keydown', key: 'h', ts: 0},
			{type: 'keydown', key: 'i', ts: 10},
			{type: 'keydown', key: 'Return', ts: 20},
		];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(2);
		expect(actions[0]).toMatchObject({action: 'type', text: 'hi'});
		expect(actions[1]).toMatchObject({action: 'key', text: 'Return'});
	});

	it('flushes char buffer before a click', () => {
		const events: RawEvent[] = [
			{type: 'keydown', key: 'a', ts: 0},
			{
				type: 'left_click', x: 50, y: 50, ts: 10,
			},
		];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(2);
		expect(actions[0]?.action).toBe('type');
		expect(actions[1]?.action).toBe('left_click');
	});

	it('applies coordinate converter to click events', () => {
		const scale2x = (p: {x: number; y: number}) => ({x: p.x * 2, y: p.y * 2});
		const events: RawEvent[] = [{
			type: 'left_click', x: 100, y: 50, ts: 0,
		}];
		const actions = eventsToActions(events, scale2x);
		expect(actions[0]?.coordinate).toEqual([200, 100]);
	});

	it('converts mouse_move events', () => {
		const events: RawEvent[] = [{
			type: 'mouse_move', x: 300, y: 400, ts: 0,
		}];
		const actions = eventsToActions(events, identity);
		expect(actions[0]).toMatchObject({action: 'mouse_move', coordinate: [300, 400]});
	});

	it('ignores keyup events', () => {
		const events: RawEvent[] = [
			{type: 'keydown', key: 'a', ts: 0},
			{type: 'keyup', key: 'a', ts: 5},
		];
		const actions = eventsToActions(events, identity);
		// Sadece type aksiyonu olmalı, keyup yoksayılır
		expect(actions).toHaveLength(1);
		expect(actions[0]?.action).toBe('type');
	});

	it('returns empty array for empty events', () => {
		expect(eventsToActions([], identity)).toHaveLength(0);
	});

	it('handles only mouse_move events', () => {
		const events: RawEvent[] = [
			{
				type: 'mouse_move', x: 0, y: 0, ts: 0,
			},
			{
				type: 'mouse_move', x: 10, y: 10, ts: 50,
			},
		];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(2);
		expect(actions.every((a) => a.action === 'mouse_move')).toBe(true);
	});

	it('handles a complex sequence', () => {
		const events: RawEvent[] = [
			{
				type: 'left_click', x: 200, y: 100, ts: 0,
			},
			{type: 'keydown', key: 'h', ts: 100},
			{type: 'keydown', key: 'e', ts: 110},
			{type: 'keydown', key: 'l', ts: 120},
			{type: 'keydown', key: 'l', ts: 130},
			{type: 'keydown', key: 'o', ts: 140},
			{type: 'keydown', key: 'Return', ts: 200},
		];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(3);
		expect(actions[0]?.action).toBe('left_click');
		expect(actions[1]).toMatchObject({action: 'type', text: 'hello'});
		expect(actions[2]).toMatchObject({action: 'key', text: 'Return'});
	});

	it('flushes remaining chars at end of event stream', () => {
		const events: RawEvent[] = [
			{type: 'keydown', key: 'a', ts: 0},
			{type: 'keydown', key: 'b', ts: 10},
		];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({action: 'type', text: 'ab'});
	});

	it('handles space character', () => {
		const events: RawEvent[] = [
			{type: 'keydown', key: 'h', ts: 0},
			{type: 'keydown', key: ' ', ts: 10},
			{type: 'keydown', key: 'i', ts: 20},
		];
		const actions = eventsToActions(events, identity);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({action: 'type', text: 'h i'});
	});

	it('handles unknown keys as key actions', () => {
		const events: RawEvent[] = [
			{type: 'keydown', key: 'F5', ts: 0},
		];
		const actions = eventsToActions(events, identity);
		expect(actions[0]).toMatchObject({action: 'key', text: 'F5'});
	});
});

// ─── buildRecorderScript ──────────────────────────────────────────────────────

describe('buildRecorderScript', () => {
	it('returns a non-empty STATIC string with no arguments', () => {
		const script = buildRecorderScript();
		expect(typeof script).toBe('string');
		expect(script.length).toBeGreaterThan(100);
		// Dinamik değerler betik metnine interpolate edilmez
		expect(script).not.toContain('${');
	});

	it('reads all runtime values from CU_ARGS (base64 JSON)', () => {
		const script = buildRecorderScript();
		expect(script).toContain('$env:CU_ARGS');
		expect(script).toContain('FromBase64String');
		expect(script).toContain('ConvertFrom-Json');
		expect(script).toContain('$cfg.eventsFile');
		expect(script).toContain('$cfg.sentinelFile');
		expect(script).toContain('$cfg.captureMoves');
		expect(script).toContain('$cfg.maxDurationMs');
		expect(script).toContain('$cfg.targetPid');
	});

	it('scopes capture to the active app (foreground PID check)', () => {
		const script = buildRecorderScript();
		expect(script).toContain('GetForegroundWindow');
		expect(script).toContain('GetWindowThreadProcessId');
		expect(script).toContain('Test-TargetFocus');
	});

	it('detects fast taps via the pressed-since-last-poll bit (programmatic input between polls)', () => {
		const script = buildRecorderScript();
		// Her tuş bloğu (özel, harf, rakam, boşluk) için bir $tapped kontrolü olmalı.
		expect(script.match(/\$tapped\s+= \(\(\$state -band 1\) -ne 0\)/g)).toHaveLength(4);
		expect(script.match(/\(\$isDown -and -not \$wasDown\) -or \$tapped/g)).toHaveLength(4);
		expect(script).toContain('Start-Sleep -Milliseconds 15');
	});

	it('does not die without a console handle (detached, stdio ignored)', () => {
		const script = buildRecorderScript();
		expect(script).toContain('try { [Console]::OutputEncoding');
		expect(script).not.toMatch(/^\[Console\]::OutputEncoding/m);
	});

	it('signals readiness after Add-Type via readyFile (config, not interpolation)', () => {
		const script = buildRecorderScript();
		expect(script).toContain('$readyFile = [string]$cfg.readyFile');
		expect(script.indexOf('Set-Content -Path $readyFile')).toBeGreaterThan(script.indexOf('Add-Type'));
		expect(script.indexOf('Set-Content -Path $readyFile')).toBeLessThan(script.indexOf('while ($true)'));
	});

	it('enforces a maximum duration inside the script', () => {
		const script = buildRecorderScript();
		expect(script).toContain('$deadline');
		expect(script).toContain('AddMilliseconds');
		expect(script).toContain('(Get-Date) -ge $deadline');
	});

	it('supports mouse_move capture at runtime without interpolating it', () => {
		const script = buildRecorderScript();
		expect(script).toContain('if ($captureMoves)');
		expect(script).toContain('mouse_move');
	});

	it('includes click and key capture code, but no screenshot capture', () => {
		const script = buildRecorderScript();
		expect(script).toContain('left_click');
		expect(script).toContain('right_click');
		expect(script).toContain('keydown');
		expect(script).not.toContain('CopyFromScreen');
		expect(script).not.toMatch(/screenshot/i);
	});
});

// ─── recording policy ─────────────────────────────────────────────────────────

describe('isRecordingEnabled', () => {
	it('accepts the policy boolean and the env spellings "1"/"true" only', () => {
		expect(RECORDING_ENABLE_ENV).toBe('COMPUTER_USE_ENABLE_RECORDING');
		// Policy (resolved enableRecording) değeri
		expect(isRecordingEnabled(true)).toBe(true);
		expect(isRecordingEnabled(false)).toBe(false);
		// Env değerleri (manifest boolean'ı "true" olarak gönderir)
		expect(isRecordingEnabled('1')).toBe(true);
		expect(isRecordingEnabled('true')).toBe(true);
		expect(isRecordingEnabled(' TRUE ')).toBe(true);
		expect(isRecordingEnabled('0')).toBe(false);
		expect(isRecordingEnabled('false')).toBe(false);
		expect(isRecordingEnabled('')).toBe(false);
		expect(isRecordingEnabled('yes')).toBe(false);
		expect(isRecordingEnabled(undefined)).toBe(false);
	});
});

describe('resolveForegroundApp', () => {
	const noSleep = async () => undefined;

	it('returns pid and name on the first successful lookup', async () => {
		const lookup = vi.fn(async () => ({pid: 4242, name: 'notepad.exe'}));
		const result = await resolveForegroundApp(lookup, {sleep: noSleep});
		expect(result).toEqual({ok: true, pid: 4242, name: 'notepad.exe'});
		expect(lookup).toHaveBeenCalledTimes(1);
	});

	it('falls back to "unknown app" when only the name is missing', async () => {
		const result = await resolveForegroundApp(async () => ({pid: 7, name: null}), {sleep: noSleep});
		expect(result).toEqual({ok: true, pid: 7, name: 'unknown app'});
	});

	it('retries after a transient failure (timeout / pid 0) and then succeeds', async () => {
		const lookup = vi.fn()
			.mockRejectedValueOnce(new Error('powershell timed out'))
			.mockResolvedValueOnce({pid: 0, name: null})
			.mockResolvedValueOnce({pid: 99, name: 'calc.exe'});
		const result = await resolveForegroundApp(lookup, {sleep: noSleep, attempts: 3});
		expect(result).toEqual({ok: true, pid: 99, name: 'calc.exe'});
		expect(lookup).toHaveBeenCalledTimes(3);
	});

	it('never throws: reports ok:false with the last reason after all attempts fail', async () => {
		const lookup = vi.fn(async () => {
			throw new Error('powershell timed out');
		});
		const result = await resolveForegroundApp(lookup, {sleep: noSleep, attempts: 2});
		expect(result.ok).toBe(false);
		expect(lookup).toHaveBeenCalledTimes(2);
		if (!result.ok) {
			expect(result.reason).toContain('powershell timed out');
		}
	});

	it('reports a pid-0 foreground (no focused window) as a failure with a reason', async () => {
		const result = await resolveForegroundApp(async () => ({pid: 0, name: null}), {sleep: noSleep, attempts: 2});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toMatch(/foreground/i);
		}
	});
});

describe('clampRecordingDurationMs', () => {
	it('defaults to the hard maximum for missing/invalid values', () => {
		expect(clampRecordingDurationMs(undefined)).toBe(MAX_RECORDING_DURATION_MS);
		expect(clampRecordingDurationMs(Number.NaN)).toBe(MAX_RECORDING_DURATION_MS);
		expect(clampRecordingDurationMs(-5)).toBe(MAX_RECORDING_DURATION_MS);
		expect(clampRecordingDurationMs(0)).toBe(MAX_RECORDING_DURATION_MS);
	});

	it('caps requested durations at 5 minutes', () => {
		expect(clampRecordingDurationMs(60_000)).toBe(60_000);
		expect(clampRecordingDurationMs(MAX_RECORDING_DURATION_MS * 10)).toBe(MAX_RECORDING_DURATION_MS);
	});

	it('floors fractional values', () => {
		expect(clampRecordingDurationMs(1234.9)).toBe(1234);
	});
});

describe('resolveUniqueMacroName', () => {
	it('keeps the original name when no file exists', () => {
		expect(resolveUniqueMacroName('login', () => false)).toEqual({name: 'login', suffix: 0});
	});

	it('adds -2, -3 ... suffix instead of overwriting', () => {
		const taken = new Set(['login', 'login-2']);
		const result = resolveUniqueMacroName('login', (name) => taken.has(name));
		expect(result).toEqual({name: 'login-3', suffix: 3});
	});

	it('skips gaps and handles many collisions', () => {
		const taken = new Set(['flow', 'flow-2', 'flow-4']);
		expect(resolveUniqueMacroName('flow', (name) => taken.has(name)).name).toBe('flow-3');
	});
});

// ─── Kayıt bildirimleri attribution (M1 F6) ───────────────────────────────────

describe('record notifications carry attribution (M1 F6)', () => {
	const source = readFileSync(new URL('./macros.ts', import.meta.url), 'utf8');

	it('imports attributedTitle from notify.js', () => {
		expect(source).toContain('attributedTitle} from \'./notify.js\'');
	});

	it('wraps EVERY showNotification title with attributedTitle()', () => {
		// F6: record_start/record_stop bildirimleri artık "Computer Use MCP:"
		// önekini taşır — showNotification attribution eklemez, çağıran ekler.
		// Her çağrının İLK argümanı attributedTitle(...) ile sarılı olmalı.
		const calls = [...source.matchAll(/showNotification\(\s*([^,\n]+?),/g)];
		expect(calls.length).toBeGreaterThanOrEqual(2);

		for (const call of calls) {
			expect(call[1]).toMatch(/^attributedTitle\(/);
		}
	});
});

// ─── macros.ts record_stop wiring (M3.6 source contract) ───────────────────────

describe('macros.ts record_stop frame wiring (M3.6)', () => {
	const source = readFileSync(new URL('./macros.ts', import.meta.url), 'utf8');

	it('resolves the DPI scale from the env override and the OS primary display', () => {
		expect(source).toContain('resolveDpiScale(');
		expect(source).toContain('await readPrimaryDisplayScale()');
	});

	it('mints the conversion frame and converts via physicalToApiCoordinate', () => {
		expect(source).toContain('physicalScreenshotFrame({');
		expect(source).toContain('physicalToApiCoordinate(p, frame)');
	});

	it('has no leftover hand-rolled env DPI parse or local getSizeToApiScale import', () => {
		expect(source).not.toContain('parseFloat(envDpi)');
		expect(source).not.toMatch(/import[^;]*getSizeToApiScale/s);
	});
});
