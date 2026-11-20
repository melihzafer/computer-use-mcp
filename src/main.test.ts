import {pathToFileURL} from 'node:url';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	describe, expect, it, afterEach, beforeEach,
} from 'vitest';
import type {PolicyConfig, PolicyError, PolicyWarning} from './core/types.js';
import {
	armServeEstop,
	formatEstopStatus,
	formatPolicyCheck, formatPolicyPrint, isMainModule, parseCliCommand, policyCheckOk,
} from './main.js';
import type {PolicyLoadResult} from './policy/engine.js';
import type {SidecarEventLine, SidecarHotkeyRegistration} from './platform/win/sidecarClient.js';
import {
	type EstopClock,
	type EstopOptions,
	type EstopSidecarClient,
	resetProcessEstop,
	startEstop,
} from './safety/estop.js';
import type {EstopStatus} from './tools/system.js';

/**
 * M2.5 / WS2.5 CLI expectations — the pure helpers behind `policy print`
 * and `policy check`, plus the entry-module guard that lets these tests
 * import main.ts without starting a server.
 *
 * M6 adds the e-stop surface: the pure argv parse and status formatting
 * behind `estop resume|status`, and the {@link armServeEstop} serve seam
 * exercised through recording fakes (client, install, release) — no real
 * sidecar, no real signals, no real timers, no production executor.
 *
 * The helpers are formatting-only; loadPolicy() owns resolution and has
 * its own exhaustive parity tests (policy/engine.test.ts).
 */

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Minimal policy literal; only the fields under test vary. */
function makePolicy(warnings: readonly PolicyWarning[] = []): PolicyConfig {
	return {
		profile: 'standard',
		toolsets: ['core'],
		allowedApps: [],
		blockedActions: [],
		enableShell: false,
		enableFs: false,
		enableBrowserEval: false,
		enableRecording: false,
		auditMode: 'best-effort',
		allowLocalUrls: false,
		allowPrivateHosts: false,
		confirmMode: 'elicit',
		warnings,
	};
}

function makeWarning(): PolicyWarning {
	return {
		code: 'UNKNOWN_BLOCKED_ACTION',
		message: 'Unrecognised entry in COMPUTER_USE_BLOCKED_ACTIONS: junk.',
		source: 'env',
		hint: 'Use tool or tool:action names from tools/list.',
	};
}

function makeError(): PolicyError {
	return {
		code: 'POLICY_FILE_INVALID_JSON',
		message: 'Policy file is not valid JSON: policy.json (Unexpected token). Falling back to the observe profile.',
		source: 'file',
		hint: 'Fix the JSON syntax, or remove the file.',
	};
}

// ─── policy print ───────────────────────────────────────────────────────────────

describe('formatPolicyPrint', () => {
	it('prints the effective policy JSON plus the fatal errors', () => {
		const result: PolicyLoadResult = {policy: makePolicy(), errors: [makeError()]};

		const payload = JSON.parse(formatPolicyPrint(result)) as {
			policy: {profile: string; toolsets: string[]; warnings: unknown[]};
			errors: {code: string}[];
		};

		expect(payload.policy.profile).toBe('standard');
		expect(payload.policy.toolsets).toEqual(['core']);
		expect(payload.policy.warnings).toEqual([]);
		expect(payload.errors).toEqual([expect.objectContaining({code: 'POLICY_FILE_INVALID_JSON'})]);
	});

	it('round-trips the whole policy without losing fields', () => {
		const result: PolicyLoadResult = {policy: makePolicy([makeWarning()]), errors: []};
		const payload = JSON.parse(formatPolicyPrint(result)) as {policy: PolicyConfig; errors: unknown[]};

		// Every PolicyConfig field survives the JSON round-trip.
		expect(payload.policy).toEqual(makePolicy([makeWarning()]));
		expect(payload.errors).toEqual([]);
	});
});

// ─── policy check ───────────────────────────────────────────────────────────────

describe('formatPolicyCheck and policyCheckOk', () => {
	it('reports OK with zero issues', () => {
		const result: PolicyLoadResult = {policy: makePolicy(), errors: []};

		expect(formatPolicyCheck(result)).toBe('Policy check: OK (0 warnings, 0 fatal errors)');
		expect(policyCheckOk(result)).toBe(true);
	});

	it('reports warnings without failing the check', () => {
		const result: PolicyLoadResult = {policy: makePolicy([makeWarning()]), errors: []};

		const text = formatPolicyCheck(result);
		expect(text).toContain('Policy check: OK (1 warning, 0 fatal errors)');
		expect(text).toContain('warning [UNKNOWN_BLOCKED_ACTION] (env)');
		expect(text).toContain('Unrecognised entry in COMPUTER_USE_BLOCKED_ACTIONS: junk.');
		expect(text).toContain('hint: Use tool or tool:action names from tools/list.');
		expect(policyCheckOk(result)).toBe(true);
	});

	it('reports fatal errors and fails the check (CLI exit 1)', () => {
		const result: PolicyLoadResult = {policy: makePolicy([makeWarning()]), errors: [makeError()]};

		const text = formatPolicyCheck(result);
		expect(text).toContain('Policy check: FAILED (1 warning, 1 fatal error)');
		expect(text).toContain('error [POLICY_FILE_INVALID_JSON] (file)');
		expect(policyCheckOk(result)).toBe(false);
	});
});

// ─── The entry-module guard ─────────────────────────────────────────────────────

describe('isMainModule', () => {
	// An entry path in the current OS's native form; deliberately NOT on
	// disk so the literal-compare fallback is exercised too.
	const entryPath = process.platform === 'win32'
		? 'D:\\definitely\\not\\on\\disk\\dist\\main.js'
		: '/definitely/not/on/disk/dist/main.js';

	it('detects the module as the process entry by argv[1]', () => {
		expect(isMainModule(['node', entryPath], pathToFileURL(entryPath).href)).toBe(true);
	});

	it('rejects a different entry module (tests, bundlers, require chains)', () => {
		const otherPath = process.platform === 'win32'
			? 'D:\\other\\dist\\main.js'
			: '/other/dist/main.js';
		expect(isMainModule(['node', otherPath], pathToFileURL(entryPath).href)).toBe(false);
	});

	it('rejects an empty or missing argv[1]', () => {
		const selfUrl = pathToFileURL(entryPath).href;
		expect(isMainModule(['node'], selfUrl)).toBe(false);
		expect(isMainModule([], selfUrl)).toBe(false);
	});
});

// ─── estop CLI (M6): parse ─────────────────────────────────────────────────────

describe('parseCliCommand', () => {
	it('parses serve — no arguments, the explicit word, or trailing noise', () => {
		expect(parseCliCommand([])).toEqual({kind: 'serve'});
		expect(parseCliCommand(['serve'])).toEqual({kind: 'serve'});
		// historical leniency: args after `serve` are not diagnosed
		expect(parseCliCommand(['serve', 'extra'])).toEqual({kind: 'serve'});
	});

	it('parses policy print/check', () => {
		expect(parseCliCommand(['policy', 'print'])).toEqual({kind: 'policy-print'});
		expect(parseCliCommand(['policy', 'check'])).toEqual({kind: 'policy-check'});
	});

	it('parses estop resume/status', () => {
		expect(parseCliCommand(['estop', 'resume'])).toEqual({kind: 'estop-resume'});
		expect(parseCliCommand(['estop', 'status'])).toEqual({kind: 'estop-status'});
	});

	it('errors on unknown commands and subcommands with the historical copy', () => {
		expect(parseCliCommand(['junk'])).toEqual({kind: 'error', message: 'Unknown command: junk.'});
		expect(parseCliCommand(['policy'])).toEqual({kind: 'error', message: 'Unknown policy subcommand: (none).'});
		expect(parseCliCommand(['policy', 'junk'])).toEqual({kind: 'error', message: 'Unknown policy subcommand: junk.'});
		expect(parseCliCommand(['estop'])).toEqual({kind: 'error', message: 'Unknown estop subcommand: (none).'});
		expect(parseCliCommand(['estop', 'junk'])).toEqual({kind: 'error', message: 'Unknown estop subcommand: junk.'});
	});
});

// ─── estop CLI (M6): status formatting ─────────────────────────────────────────

/** One EstopStatus literal; only the fields under test vary. */
function makeEstopStatus(overrides: Partial<EstopStatus> = {}): EstopStatus {
	return {
		stopped: false,
		stopped_source: null,
		hotkey: 'ctrl+alt+q',
		hotkey_registered: true,
		stop_file: 'C:\\stops\\STOP',
		stop_file_present: false,
		...overrides,
	};
}

describe('formatEstopStatus', () => {
	it('renders a clear status: hotkey, absent stop file, no resume or pending lines', () => {
		const text = formatEstopStatus(makeEstopStatus());
		const lines = text.split('\n');
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe('E-stop: clear');
		expect(lines[1]).toBe('Hotkey: ctrl+alt+q');
		expect(lines[2]).toBe('Stop file: absent (C:\\stops\\STOP)');
		expect(text).not.toContain('Resume:');
		expect(text).not.toContain('Pending:');
	});

	it('renders ENGAGED by source with the rename resume hint', () => {
		for (const source of ['hotkey', 'stop-file', 'signal'] as const) {
			const text = formatEstopStatus(makeEstopStatus({stopped: true, stopped_source: source}));
			expect(text).toContain(`E-stop: ENGAGED by ${source}`);
		}

		// a defensive default for a latch without a readable source
		expect(formatEstopStatus(makeEstopStatus({stopped: true})))
			.toContain('E-stop: ENGAGED by unknown');
	});

	it('carries the resume hint only while engaged: rename to <stop>.resumed', () => {
		const text = formatEstopStatus(makeEstopStatus({stopped: true, stopped_source: 'hotkey', stop_file_present: true}));
		expect(text).toContain('Resume: rename the stop file to C:\\stops\\STOP.resumed');
		expect(text).toContain('deleting it does NOT resume');
		expect(text).toContain('estop resume');
		expect(text).not.toContain('Pending:');
	});

	it('renders a disabled hotkey', () => {
		const text = formatEstopStatus(makeEstopStatus({hotkey: null, hotkey_registered: false}));
		expect(text).toContain('Hotkey: disabled (COMPUTER_USE_ESTOP_HOTKEY)');
		expect(text).not.toContain('ctrl');
	});

	it('renders a configured but unregistered hotkey', () => {
		const text = formatEstopStatus(makeEstopStatus({hotkey_registered: false}));
		expect(text).toContain('Hotkey: ctrl+alt+q (not registered)');
	});

	it('notes a pending out-of-band stop file while the latch is still clear', () => {
		const text = formatEstopStatus(makeEstopStatus({stop_file_present: true}));
		expect(text).toContain('E-stop: clear');
		expect(text).toContain('Stop file: present (C:\\stops\\STOP)');
		expect(text).toContain('Pending: the stop file is on disk');
		expect(text).toContain('next checkpoint');
		expect(text).toContain('Delete the file before then to cancel the stop');
		expect(text).not.toContain('Resume:');
	});
});

// ─── armServeEstop (M6 serve seam) ──────────────────────────────────────────────

/** Injectable clock that schedules nothing: no real timers in these tests. */
const silentClock: EstopClock = {
	now: () => 1_000,
	setTimeout(callback, ms) {
		return {callback, ms};
	},
	clearTimeout() {
		// Nothing was ever scheduled.
	},
};

/**
 * Recording structural sidecar client: the seam armServeEstop consumes.
 * The wiring registers listeners on construction and hotkeys on arm.
 */
class RecordingSidecar implements EstopSidecarClient {
	readonly registeredHotkeys: string[] = [];
	readonly unregisteredHotkeys: number[] = [];
	killCount = 0;
	hotkeyListenerCount = 0;
	exitListenerCount = 0;

	private hotkeyHandlers: ((line: SidecarEventLine) => void)[] = [];
	private exitHandlers: ((payload: Record<string, unknown>) => void)[] = [];
	private nextId = 1;

	on(event: 'sidecar-event:hotkey', listener: (line: SidecarEventLine) => void): unknown;
	on(event: 'sidecar-exit', listener: (payload: Record<string, unknown>) => void): unknown;
	on(event: 'sidecar-event:hotkey' | 'sidecar-exit', listener: (...args: never[]) => void): unknown {
		if (event === 'sidecar-event:hotkey') {
			this.hotkeyHandlers.push(listener as (line: SidecarEventLine) => void);
			this.hotkeyListenerCount = this.hotkeyHandlers.length;
			return this.hotkeyListenerCount;
		}

		this.exitHandlers.push(listener as (payload: Record<string, unknown>) => void);
		this.exitListenerCount = this.exitHandlers.length;
		return this.exitListenerCount;
	}

	removeListener(event: 'sidecar-event:hotkey', listener: (line: SidecarEventLine) => void): unknown;
	removeListener(event: 'sidecar-exit', listener: (payload: Record<string, unknown>) => void): unknown;
	removeListener(event: 'sidecar-event:hotkey' | 'sidecar-exit', listener: (...args: never[]) => void): unknown {
		if (event === 'sidecar-event:hotkey') {
			this.hotkeyHandlers = this.hotkeyHandlers.filter((handler) => handler !== listener);
			this.hotkeyListenerCount = this.hotkeyHandlers.length;
			return this.hotkeyListenerCount;
		}

		this.exitHandlers = this.exitHandlers.filter((handler) => handler !== listener);
		this.exitListenerCount = this.exitHandlers.length;
		return this.exitListenerCount;
	}

	async registerHotkey(keys: string): Promise<SidecarHotkeyRegistration> {
		this.registeredHotkeys.push(keys);
		const id = this.nextId;
		this.nextId += 1;
		return {id};
	}

	async unregisterHotkey(id: number): Promise<void> {
		this.unregisteredHotkeys.push(id);
	}

	async kill(): Promise<void> {
		this.killCount += 1;
	}

	/** Fire the hotkey for a registration id, as the sidecar process would. */
	emitHotkey(id: number): void {
		for (const handler of [...this.hotkeyHandlers]) {
			handler({event: 'hotkey', id});
		}
	}
}

/** Drain microtask turns so fire-and-forget wiring promises land. */
async function flushAsyncWork(ticks = 20): Promise<void> {
	for (let turn = 0; turn < ticks; turn += 1) {
		// eslint-disable-next-line no-await-in-loop
		await Promise.resolve();
	}
}

describe('armServeEstop (M6 serve seam)', () => {
	/** Prefer the approved scratch root; fall back to the OS temp dir (CI/Linux). */
	const scratchRoot: string = existsSync('D:\\dev\\Temp\\opencode') ? 'D:\\dev\\Temp\\opencode' : tmpdir();

	let tmpRoot: string;
	let installed: ReturnType<typeof startEstop>[];

	beforeEach(() => {
		resetProcessEstop();
		tmpRoot = mkdtempSync(join(scratchRoot, 'main-estop-'));
		installed = [];
	});

	afterEach(() => {
		for (const estop of installed) {
			estop.close();
		}

		resetProcessEstop();
		rmSync(tmpRoot, {recursive: true, force: true});
	});

	/**
	 * The install seam: records the options armServeEstop built and arms a
	 * REAL estop over them — with test-safe deps (no signals, no timers,
	 * no fs probes), so the wiring behaves exactly as in serve.
	 */
	function recordingInstall(recorded: EstopOptions[]): (options: EstopOptions) => ReturnType<typeof startEstop> {
		return (options) => {
			recorded.push(options);
			const estop = startEstop({
				...options,
				env: {},
				signals: null,
				clock: silentClock,
				fileExists: () => false,
				stopFile: join(tmpRoot, 'STOP'),
			});
			installed.push(estop);
			return estop;
		};
	}

	it('win32: wires the provided client hotkey, installs armed, and releases held input on engage', async () => {
		const recorded: EstopOptions[] = [];
		const client = new RecordingSidecar();
		const releaseCalls: string[] = [];
		const estop = armServeEstop({
			platform: 'win32',
			client,
			install: recordingInstall(recorded),
			async release() {
				releaseCalls.push('released');
			},
		});

		// the install saw the win32 platform, the sidecar wiring and the
		// engage observer
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.platform).toBe('win32');
		expect(recorded[0]?.hotkey).toBeDefined();
		expect(recorded[0]?.onStop).toBeDefined();

		// arm registered the default hotkey on the provided client
		await flushAsyncWork();
		expect(client.registeredHotkeys).toEqual(['ctrl+alt+q']);
		expect(client.hotkeyListenerCount).toBe(1);

		// the operator hits the hotkey: the latch engages by 'hotkey' and
		// the best-effort release runs once
		client.emitHotkey(1);
		await flushAsyncWork();
		expect(estop.isEngaged()).toBe(true);
		expect(releaseCalls).toEqual(['released']);

		// engage is idempotent: a second fire neither re-latches nor re-releases
		client.emitHotkey(1);
		await flushAsyncWork();
		expect(releaseCalls).toEqual(['released']);

		// teardown unwires through the SAME client: unregister + kill
		estop.close();
		expect(client.unregisteredHotkeys).toEqual([1]);
		expect(client.killCount).toBe(1);
		expect(client.hotkeyListenerCount).toBe(0);
	});

	it('non-win32: installs armed with NO hotkey wiring and never touches a client', async () => {
		const recorded: EstopOptions[] = [];
		const client = new RecordingSidecar();
		const releaseCalls: string[] = [];
		const estop = armServeEstop({
			platform: 'linux',
			client,
			install: recordingInstall(recorded),
			async release() {
				releaseCalls.push('released');
			},
		});

		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.platform).toBe('linux');
		expect(recorded[0]?.hotkey).toBeUndefined();

		// the provided client is never wired, listened to or registered
		expect(client.registeredHotkeys).toEqual([]);
		expect(client.hotkeyListenerCount).toBe(0);
		await flushAsyncWork();
		expect(client.registeredHotkeys).toEqual([]);
		expect(estop.isEngaged()).toBe(false);
		expect(releaseCalls).toEqual([]);

		// and the no-deps path constructs no client either (no crash)
		const bare: EstopOptions[] = [];
		const bareEstop = armServeEstop({platform: 'linux', install: recordingInstall(bare)});
		expect(bare[0]?.hotkey).toBeUndefined();
		expect(bareEstop.isEngaged()).toBe(false);
	});

	it('a failing held-input release never breaks (or undoes) the engage', async () => {
		const recorded: EstopOptions[] = [];
		const client = new RecordingSidecar();
		const estop = armServeEstop({
			platform: 'win32',
			client,
			install: recordingInstall(recorded),
			async release() {
				throw new Error('backend gone');
			},
		});

		await flushAsyncWork();
		client.emitHotkey(1);
		await flushAsyncWork();

		// the latch is the source of truth: the broken release path neither
		// failed the engage nor surfaced anywhere
		expect(estop.isEngaged()).toBe(true);

		// the observer detaches its promise: calling onStop directly never throws
		expect(() => recorded[0]?.onStop?.({source: 'hotkey', at: 0})).not.toThrow();
		await flushAsyncWork();
		expect(estop.isEngaged()).toBe(true);
	});
});
