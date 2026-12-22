/**
 * Handler-level tests for record_start: the recording gate must follow the
 * policy value (not only env '1'), and a failing foreground-app lookup must
 * retry, then fail closed with the real reason (never start an unscoped logger).
 */
import {EventEmitter} from 'node:events';
import {
	existsSync, mkdtempSync, readFileSync, rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import type * as PsModule from '../platform/win/ps.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';

const policyState = {enableRecording: false};
const runPowerShellJson = vi.fn();
const spawnMock = vi.fn();

vi.mock('@nut-tree-fork/nut-js', () => ({screen: {}}));
vi.mock('../utils/guard.js', () => ({assertActionAllowed: vi.fn(), auditLog: vi.fn()}));
vi.mock('../policy/engine.js', () => ({
	loadPolicy: () => ({policy: {enableRecording: policyState.enableRecording}}),
}));
vi.mock('../platform/win/ps.js', async (importOriginal) => ({
	...(await importOriginal<typeof PsModule>()),
	runPowerShellJson: (...args: unknown[]) => runPowerShellJson(...args) as unknown,
}));
vi.mock('node:child_process', () => ({spawn: (...args: unknown[]) => spawnMock(...args) as unknown}));
vi.mock('./notify.js', () => ({
	showNotification: vi.fn(async () => ({ok: true, method: 'mock'})),
	attributedTitle: (t: string) => t,
}));

const {registerMacros} = await import('./macros.js');

type Handler = (args: unknown) => Promise<unknown>;

function getRecordStart(): Handler {
	const handlers = new Map<string, Handler>();
	const server = {
		registerTool(name: string, _config: unknown, h: Handler) {
			handlers.set(name, h);
		},
	} as unknown as McpServer;
	registerMacros(server);
	const h = handlers.get('record_start');
	if (h === undefined) {
		throw new Error('record_start not registered');
	}

	return h;
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const realEnv = process.env.COMPUTER_USE_ENABLE_RECORDING;

describe('record_start gate and foreground lookup', () => {
	beforeEach(() => {
		policyState.enableRecording = false;
		delete process.env.COMPUTER_USE_ENABLE_RECORDING;
		runPowerShellJson.mockReset();
		spawnMock.mockReset();
		Object.defineProperty(process, 'platform', {value: 'win32', configurable: true});
	});

	afterEach(() => {
		if (realPlatform !== undefined) {
			Object.defineProperty(process, 'platform', realPlatform);
		}

		if (realEnv === undefined) {
			delete process.env.COMPUTER_USE_ENABLE_RECORDING;
		} else {
			process.env.COMPUTER_USE_ENABLE_RECORDING = realEnv;
		}
	});

	it('is refused when neither the policy nor env enables recording', async () => {
		await expect(getRecordStart()({name: 'x'})).rejects.toThrow(/record_start is disabled/);
		expect(runPowerShellJson).not.toHaveBeenCalled();
	});

	it('passes the gate when only the policy value enables recording', async () => {
		policyState.enableRecording = true;
		runPowerShellJson.mockRejectedValue(new Error('boom'));
		// Kapıyı geçti: hata artık "disabled" değil, ön plan arama hatası.
		await expect(getRecordStart()({name: 'x'})).rejects.toThrow(/Could not determine the active application/);
	});

	it('passes the gate when env is "true" (manifest boolean) even if policy says false', async () => {
		process.env.COMPUTER_USE_ENABLE_RECORDING = 'true';
		runPowerShellJson.mockRejectedValue(new Error('boom'));
		await expect(getRecordStart()({name: 'x'})).rejects.toThrow(/Could not determine the active application/);
	});

	it('retries the foreground lookup and reports the real reason, never spawning an unscoped recorder', async () => {
		policyState.enableRecording = true;
		runPowerShellJson.mockRejectedValue(new Error('powershell timed out'));
		await expect(getRecordStart()({name: 'x'})).rejects.toThrow(/powershell timed out.*Refusing to start an unscoped/s);
		expect(runPowerShellJson.mock.calls.length).toBeGreaterThan(1);
		// Zaman aşımı seçeneği geçirilir
		expect((runPowerShellJson.mock.calls[0] as unknown[])[2]).toMatchObject({timeout: expect.any(Number) as number});
		expect(spawnMock).not.toHaveBeenCalled();
	}, 15_000);
});

describe('record_start when the recorder never becomes ready', () => {
	beforeEach(() => {
		Object.defineProperty(process, 'platform', {value: 'win32', configurable: true});
	});

	afterEach(() => {
		Object.defineProperty(process, 'platform', realPlatform!);
	});

	it('fails with BACKEND_UNAVAILABLE and leaves no control file instead of reporting recording:true', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'cu-rec-'));
		const prevDir = process.env.COMPUTER_USE_MACRO_DIR;
		process.env.COMPUTER_USE_MACRO_DIR = dir;
		policyState.enableRecording = true;
		runPowerShellJson.mockResolvedValue({pid: 4321, name: 'notepad.exe'});
		spawnMock.mockImplementation(() => {
			const child = new EventEmitter() as EventEmitter & {pid: number; unref: () => void};
			child.pid = 2_147_483_000; // never a live process → readiness poll gives up immediately
			child.unref = () => undefined;
			setTimeout(() => child.emit('spawn'), 0);
			return child;
		});
		try {
			await expect(getRecordStart()({name: 'never ready'})).rejects.toMatchObject({code: 'BACKEND_UNAVAILABLE'});
			expect(existsSync(join(dir, '.recording.json'))).toBe(false);
		} finally {
			if (prevDir === undefined) {
				delete process.env.COMPUTER_USE_MACRO_DIR;
			} else {
				process.env.COMPUTER_USE_MACRO_DIR = prevDir;
			}

			rmSync(dir, {recursive: true, force: true});
		}
	});
});

describe('recorder spawn contract', () => {
	it('never spawns the PowerShell recorder detached (detached powershell.exe never runs the script)', () => {
		const src = readFileSync(new URL('./macros.ts', import.meta.url), 'utf8');
		const spawnBlock = /spawn\(\s*'powershell\.exe'[\s\S]*?\);/.exec(src)?.[0] ?? '';
		expect(spawnBlock).toContain('windowsHide: true');
		expect(spawnBlock).not.toContain('detached: true');
	});
});
