/**
 * M1 F1 — foreground-process identity unit tests.
 *
 * Locks in the security contract of src/utils/foreground.ts:
 * - the PowerShell script is fully STATIC (the only ${...} tokens in the
 *   source are the two sentinel constants; nothing dynamic survives in
 *   the exported script text);
 * - coerceForegroundInfo maps exe/path and degrades every malformed
 *   payload to a fail-closed {exe: null, path: null} shape;
 * - getForegroundProcessExe resolves the exe on success and `undefined`
 *   on EVERY failure path (spawn error, malformed payload, error
 *   payload, non-win32 platform) — the guard then fails closed.
 */
import {
	afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import type * as PowerShellModule from '../platform/win/ps.js';
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';

const {runPowerShellJsonMock} = vi.hoisted(() => ({
	runPowerShellJsonMock: vi.fn(),
}));

vi.mock('../platform/win/ps.js', async (importOriginal) => {
	const actual = await importOriginal<typeof PowerShellModule>();
	return {...actual, runPowerShellJson: runPowerShellJsonMock};
});

import {
	FOREGROUND_EXE_PS_SCRIPT,
	coerceForegroundInfo,
	getForegroundProcessExe,
} from './foreground.js';

type RunCall = [script: string, args: unknown[], opts: Record<string, unknown>];

function lastRunCall(): RunCall {
	const call = runPowerShellJsonMock.mock.calls.at(-1);
	if (call === undefined) {
		throw new Error('runPowerShellJson was never called');
	}

	return call as unknown as RunCall;
}

// ─── FOREGROUND_EXE_PS_SCRIPT (static contract) ───────────────────────────────

describe('FOREGROUND_EXE_PS_SCRIPT', () => {
	it('is fully static: no runtime interpolation survives in the script text', () => {
		expect(FOREGROUND_EXE_PS_SCRIPT).not.toContain('${');
	});

	it('is sentinel-framed with the shared begin/end constants', () => {
		expect(FOREGROUND_EXE_PS_SCRIPT).toContain(`'${PS_JSON_BEGIN}'`);
		expect(FOREGROUND_EXE_PS_SCRIPT).toContain(`'${PS_JSON_END}'`);
	});

	it('resolves the foreground window to a process via P/Invoke + Get-Process', () => {
		expect(FOREGROUND_EXE_PS_SCRIPT).toContain('GetForegroundWindow');
		expect(FOREGROUND_EXE_PS_SCRIPT).toContain('GetWindowThreadProcessId');
		expect(FOREGROUND_EXE_PS_SCRIPT).toContain('Get-Process');
	});

	it('takes no dynamic values: never reads the CU_ARGS env channel', () => {
		expect(FOREGROUND_EXE_PS_SCRIPT).not.toContain('$env:CU_ARGS');
	});
});

// ─── coerceForegroundInfo ─────────────────────────────────────────────────────

describe('coerceForegroundInfo', () => {
	it('maps exe and path from a valid payload', () => {
		expect(coerceForegroundInfo({exe: 'notepad.exe', path: 'C:\\Windows\\System32\\notepad.exe'}))
			.toEqual({exe: 'notepad.exe', path: 'C:\\Windows\\System32\\notepad.exe'});
	});

	it('trims surrounding whitespace on exe and path', () => {
		expect(coerceForegroundInfo({exe: '  notepad.exe  ', path: ' C:\\x\\y.exe '}))
			.toEqual({exe: 'notepad.exe', path: 'C:\\x\\y.exe'});
	});

	it('preserves an error note while keeping exe/path null (failure payload)', () => {
		const info = coerceForegroundInfo({
			exe: null, path: null, error: 'GetForegroundWindow returned null; no foreground window detected.',
		});
		expect(info.exe).toBeNull();
		expect(info.path).toBeNull();
		expect(info.error).toContain('GetForegroundWindow');
	});

	it.each([
		['null', null],
		['an array', ['notepad.exe']],
		['a string', 'notepad.exe'],
		['a number', 42],
	])('degrades %s payload to a fail-closed shape with an error note', (_label, value) => {
		const info = coerceForegroundInfo(value);
		expect(info.exe).toBeNull();
		expect(info.path).toBeNull();
		expect(info.error).toBe('unexpected foreground-process payload');
	});

	it('treats empty, whitespace or non-string exe/path as null', () => {
		expect(coerceForegroundInfo({exe: '', path: null}).exe).toBeNull();
		expect(coerceForegroundInfo({exe: '   ', path: null}).exe).toBeNull();
		expect(coerceForegroundInfo({exe: 7, path: 0}).exe).toBeNull();
		expect(coerceForegroundInfo({exe: 7, path: 0}).path).toBeNull();
		expect(coerceForegroundInfo({}).exe).toBeNull();
		expect(coerceForegroundInfo({}).path).toBeNull();
	});

	it('drops an empty error string instead of surfacing it', () => {
		const info = coerceForegroundInfo({exe: 'a.exe', path: null, error: ''});
		expect(info.error).toBeUndefined();
	});
});

// ─── getForegroundProcessExe ──────────────────────────────────────────────────

describe('getForegroundProcessExe', () => {
	const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

	beforeEach(() => {
		Object.defineProperty(process, 'platform', {value: 'win32', configurable: true});
	});

	afterEach(() => {
		Object.defineProperty(process, 'platform', realPlatform);
	});

	beforeEach(() => {
		runPowerShellJsonMock.mockReset();
	});

	it('resolves the exe from a successful payload and passes no script args', async () => {
		runPowerShellJsonMock.mockResolvedValue({exe: 'notepad.exe', path: 'C:\\Windows\\System32\\notepad.exe'});

		await expect(getForegroundProcessExe()).resolves.toBe('notepad.exe');

		expect(runPowerShellJsonMock).toHaveBeenCalledTimes(1);
		const [script, args] = lastRunCall();
		expect(script).toBe(FOREGROUND_EXE_PS_SCRIPT);
		expect(args).toEqual([]);
	});

	it('resolves undefined when the runner throws (spawn/timeout failure)', async () => {
		runPowerShellJsonMock.mockRejectedValue(new Error('spawn failed'));
		await expect(getForegroundProcessExe()).resolves.toBeUndefined();
	});

	it('resolves undefined on a malformed payload', async () => {
		runPowerShellJsonMock.mockResolvedValue('garbage');
		await expect(getForegroundProcessExe()).resolves.toBeUndefined();
	});

	it('resolves undefined on a failure payload carrying an error note', async () => {
		runPowerShellJsonMock.mockResolvedValue({
			exe: null, path: null, error: 'GetWindowThreadProcessId failed; the foreground window could not be mapped to a process.',
		});
		await expect(getForegroundProcessExe()).resolves.toBeUndefined();
	});

	it('resolves undefined on a non-win32 platform WITHOUT invoking the runner', async () => {
		const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
		if (platformDesc === undefined) {
			throw new Error('process.platform descriptor is not configurable; cannot fake platform');
		}

		Object.defineProperty(process, 'platform', {value: 'linux', configurable: true});
		try {
			await expect(getForegroundProcessExe()).resolves.toBeUndefined();
			expect(runPowerShellJsonMock).not.toHaveBeenCalled();
		} finally {
			Object.defineProperty(process, 'platform', platformDesc);
		}
	});
});
