/**
 * Unit tests for the M6 e-stop core (src/safety/estop.ts).
 *
 * No real timers anywhere: every armed estop runs on an injected fake
 * clock whose poll ticks are fired by hand, and the only fs writes go
 * into a per-test temp dir (D:\dev\Temp\opencode when present, else the
 * OS temp dir) that the afterEach removes.
 */

import {
	existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import type {SidecarClient, SidecarEventLine, SidecarHotkeyRegistration} from '../platform/win/sidecarClient.js';
import {
	createSidecarHotkeyWiring,
	DEFAULT_ESTOP_HOTKEY,
	estopResumeMarkerPath,
	ESTOP_HOTKEY_ENV,
	ESTOP_RESUME_MARKER_SUFFIX,
	ESTOP_STOP_FILE_ENV,
	Estop,
	EstopError,
	type EstopClock,
	type EstopHotkeyWiring,
	type EstopSidecarClient,
	type EstopSignalEmitter,
	type EstopStopState,
	expandHomePath,
	getProcessEstop,
	installProcessEstop,
	parseEstopHotkey,
	parseEstopStopFile,
	resetProcessEstop,
	STOP_FILE_POLL_MS,
	startEstop,
} from './estop.js';

// ─── Scaffolding ────────────────────────────────────────────────────────────────

/** Prefer the approved scratch root; fall back to the OS temp dir (CI/Linux). */
const scratchRoot: string = existsSync('D:\\dev\\Temp\\opencode') ? 'D:\\dev\\Temp\\opencode' : tmpdir();

let tmpRoot: string;

beforeEach(() => {
	resetProcessEstop();
	tmpRoot = mkdtempSync(join(scratchRoot, 'estop-'));
});

afterEach(() => {
	resetProcessEstop();
	rmSync(tmpRoot, {recursive: true, force: true});
});

/**
 * Injectable clock that schedules nothing: tests fire ticks by hand
 * through `scheduled`. `now` is constant so stop `at` stamps are
 * deterministic.
 */
type FakeClock = EstopClock & {
	readonly scheduled: {callback: () => void; ms: number}[];
	readonly cleared: unknown[];
};

function createFakeClock(): FakeClock {
	const scheduled: {callback: () => void; ms: number}[] = [];
	const cleared: unknown[] = [];
	return {
		scheduled,
		cleared,
		now: () => 1_000,
		setTimeout(callback, ms) {
			const timer = {callback, ms};
			scheduled.push(timer);
			return timer;
		},
		clearTimeout(timer) {
			cleared.push(timer);
		},
	};
}

/** Injectable signal emitter recording SIGBREAK listeners. */
type FakeSignals = EstopSignalEmitter & {
	listenerCount(): number;
	fire(): void;
};

function createFakeSignals(): FakeSignals {
	const listeners = new Set<() => void>();
	return {
		listenerCount: () => listeners.size,
		fire() {
			for (const listener of [...listeners]) {
				listener();
			}
		},
		on(event, listener) {
			listeners.add(listener);
			return listeners.size;
		},
		removeListener(event, listener) {
			listeners.delete(listener);
			return listeners.size;
		},
	};
}

/** Injectable hotkey wiring recording register/unregister/close calls. */
type FakeWiring = EstopHotkeyWiring & {
	readonly registered: string[];
	unregistered: number;
	closed: number;
};

function createFakeWiring(): FakeWiring {
	const wiring: FakeWiring = {
		registered: [],
		unregistered: 0,
		closed: 0,
		register(keys) {
			wiring.registered.push(keys);
		},
		unregister() {
			wiring.unregistered += 1;
		},
		close() {
			wiring.closed += 1;
		},
	};
	return wiring;
}

/** A structurally compatible SidecarClient fake with call recording. */
class FakeSidecar implements EstopSidecarClient {
	readonly registeredHotkeys: string[] = [];
	readonly unregisteredHotkeys: number[] = [];
	killCount = 0;

	private readonly hotkeyListeners: ((line: SidecarEventLine) => void)[] = [];
	private readonly exitListeners: ((payload: Record<string, unknown>) => void)[] = [];
	private nextId = 1;

	on(event: 'sidecar-event:hotkey', listener: (line: SidecarEventLine) => void): unknown;
	on(event: 'sidecar-exit', listener: (payload: Record<string, unknown>) => void): unknown;
	on(event: 'sidecar-event:hotkey' | 'sidecar-exit', listener: (...args: never[]) => void): unknown {
		if (event === 'sidecar-event:hotkey') {
			this.hotkeyListeners.push(listener as (line: SidecarEventLine) => void);
			return this.hotkeyListeners.length;
		}

		this.exitListeners.push(listener as (payload: Record<string, unknown>) => void);
		return this.exitListeners.length;
	}

	removeListener(event: 'sidecar-event:hotkey', listener: (line: SidecarEventLine) => void): unknown;
	removeListener(event: 'sidecar-exit', listener: (payload: Record<string, unknown>) => void): unknown;
	removeListener(event: 'sidecar-event:hotkey' | 'sidecar-exit', listener: (...args: never[]) => void): unknown {
		if (event === 'sidecar-event:hotkey') {
			const index = this.hotkeyListeners.indexOf(listener as (line: SidecarEventLine) => void);
			if (index >= 0) {
				this.hotkeyListeners.splice(index, 1);
			}

			return this.hotkeyListeners.length;
		}

		const index = this.exitListeners.indexOf(listener as (payload: Record<string, unknown>) => void);
		if (index >= 0) {
			this.exitListeners.splice(index, 1);
		}

		return this.exitListeners.length;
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

	emitHotkey(id: number): void {
		for (const listener of [...this.hotkeyListeners]) {
			listener({event: 'hotkey', id});
		}
	}

	emitExit(payload: Record<string, unknown>): void {
		for (const listener of [...this.exitListeners]) {
			listener(payload);
		}
	}
}

/** Drain the microtask queue so fire-and-forget wiring promises land; no timers involved. */
async function flushAsyncWork(ticks = 20): Promise<void> {
	if (ticks <= 0) {
		return;
	}

	await Promise.resolve();
	await flushAsyncWork(ticks - 1);
}

/** Capture the EstopError a checkpoint throws, or undefined when it passes. */
function captureCheckpointError(estop: Estop): EstopError | undefined {
	try {
		estop.checkpoint();
		return undefined;
	} catch (error) {
		expect(error).toBeInstanceOf(EstopError);
		return error as EstopError;
	}
}

// ─── Config parsing ──────────────────────────────────────────────────────────────

describe('config parsing', () => {
	it('parseEstopHotkey: default, disabled spellings and custom keys', () => {
		expect(parseEstopHotkey(undefined)).toBe('ctrl+alt+q');
		expect(parseEstopHotkey('')).toBeNull();
		expect(parseEstopHotkey('   ')).toBeNull();
		for (const disabled of ['off', 'OFF', 'off ', 'none', 'None', 'disabled', 'DISABLED']) {
			expect(parseEstopHotkey(disabled)).toBeNull();
		}

		expect(parseEstopHotkey(' ctrl+shift+esc ')).toBe('ctrl+shift+esc');
	});

	it('parseEstopStopFile: the default location, ~ expansion and custom paths', () => {
		const defaultStop = join(homedir(), '.computer-use-mcp', 'STOP');
		expect(parseEstopStopFile(undefined)).toBe(defaultStop);
		expect(parseEstopStopFile('')).toBe(defaultStop);
		expect(parseEstopStopFile('   ')).toBe(defaultStop);
		expect(parseEstopStopFile('~')).toBe(homedir());
		expect(parseEstopStopFile('~/estop/STOP')).toBe(join(homedir(), 'estop', 'STOP'));
		expect(parseEstopStopFile(' D:\\stops\\HALT ')).toBe('D:\\stops\\HALT');
	});

	(process.platform === 'win32' ? it : it.skip)('~\\ home paths expand on win32', () => {
		expect(parseEstopStopFile('~\\estop\\STOP')).toBe(join(homedir(), 'estop', 'STOP'));
	});

	it('expandHomePath leaves non-home paths untouched', () => {
		expect(expandHomePath('C:\\plain\\path')).toBe('C:\\plain\\path');
		expect(expandHomePath('/plain/path')).toBe('/plain/path');
		expect(expandHomePath('~other/STOP')).toBe('~other/STOP');
	});

	it('the resume marker is the stop file plus .resumed', () => {
		expect(ESTOP_RESUME_MARKER_SUFFIX).toBe('.resumed');
		expect(estopResumeMarkerPath('C:\\any\\STOP')).toBe('C:\\any\\STOP.resumed');
	});

	it('the frozen constants match the M6 design', () => {
		expect(DEFAULT_ESTOP_HOTKEY).toBe('ctrl+alt+q');
		expect(ESTOP_HOTKEY_ENV).toBe('COMPUTER_USE_ESTOP_HOTKEY');
		expect(ESTOP_STOP_FILE_ENV).toBe('COMPUTER_USE_ESTOP_STOP_FILE');
		expect(STOP_FILE_POLL_MS).toBe(50);
	});

	it('construction resolves paths and hotkey from the env', () => {
		const stopFile = join(tmpRoot, 'HALT');
		const estop = new Estop({
			env: {
				[ESTOP_STOP_FILE_ENV]: stopFile,
				[ESTOP_HOTKEY_ENV]: 'off',
			},
		});
		expect(estop.stopFile).toBe(stopFile);
		expect(estop.markerFile).toBe(estopResumeMarkerPath(stopFile));
		expect(estop.hotkeyKeys).toBeNull();
		// constructed, not started: inert
		expect(estop.isEngaged()).toBe(false);
		expect(() => {
			estop.checkpoint();
		}).not.toThrow();
	});
});

// ─── Stop-file trigger & checkpoint ──────────────────────────────────────────────

describe('stop-file trigger', () => {
	it('a stop file present at a checkpoint refuses the call and engages once', () => {
		const stopFile = join(tmpRoot, 'STOP');
		const stops: EstopStopState[] = [];
		const estop = startEstop({
			stopFile,
			clock: createFakeClock(),
			signals: null,
			onStop(stop) {
				stops.push(stop);
			},
		});
		expect(() => {
			estop.checkpoint();
		}).not.toThrow(); // clean

		writeFileSync(stopFile, 'human stop\n', 'utf8');
		const error = captureCheckpointError(estop);
		expect(error).toBeDefined();
		expect(estop.isEngaged()).toBe(true);
		expect(stops.length).toBe(1);
		expect(stops[0]?.source).toBe('stop-file');
		expect(stops[0]?.detail).toBe(stopFile);
		expect(error?.stop).toEqual(stops[0]);

		// every later checkpoint still refuses, without re-engaging
		expect(captureCheckpointError(estop)).toBeDefined();
		expect(stops.length).toBe(1);
	});

	it('checkpoint aborts with an EstopError carrying {source, at, detail}', () => {
		const estop = startEstop({stopFile: join(tmpRoot, 'STOP'), clock: createFakeClock(), signals: null});
		estop.engage('hotkey', 'ctrl+alt+q');
		const error = captureCheckpointError(estop);
		expect(error).toBeInstanceOf(EstopError);
		expect(error instanceof Error).toBe(true);
		expect(error?.name).toBe('EstopError');
		expect(error?.stop).toEqual({source: 'hotkey', at: 1_000, detail: 'ctrl+alt+q'});
		expect(error?.message).toContain('e-stop');
	});

	it('engage is idempotent: the first trigger wins and onStop fires once', () => {
		const stops: EstopStopState[] = [];
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock: createFakeClock(),
			signals: null,
			onStop(stop) {
				stops.push(stop);
			},
		});
		estop.engage('hotkey', 'ctrl+alt+q');
		estop.engage('signal', 'SIGBREAK');
		estop.engage('hotkey');
		expect(stops.length).toBe(1);
		expect(stops[0]).toEqual({source: 'hotkey', at: 1_000, detail: 'ctrl+alt+q'});
		// the latch keeps the FIRST state for every later refusal
		expect(captureCheckpointError(estop)?.stop).toEqual(stops[0]);
		// engage persisted the stop file (best-effort mkdir+write)
		expect(existsSync(join(tmpRoot, 'STOP'))).toBe(true);
	});

	it('a broken onStop observer never undoes the stop', () => {
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock: createFakeClock(),
			signals: null,
			onStop() {
				throw new Error('observer crash');
			},
		});
		expect(() => {
			estop.engage('hotkey');
		}).not.toThrow();
		expect(estop.isEngaged()).toBe(true);
		expect(captureCheckpointError(estop)).toBeDefined();
	});
});

// ─── Poll backstop ───────────────────────────────────────────────────────────────

describe('poll backstop', () => {
	it('engages from the poll without any checkpoint, then keeps polling', () => {
		const clock = createFakeClock();
		const stopFile = join(tmpRoot, 'STOP');
		let present = false;
		const stops: EstopStopState[] = [];
		const estop = startEstop({
			stopFile,
			clock,
			signals: null,
			fileExists: (path) => path === stopFile && present,
			onStop(stop) {
				stops.push(stop);
			},
		});
		expect(clock.scheduled.length).toBe(1);
		expect(clock.scheduled[0]?.ms).toBe(STOP_FILE_POLL_MS);

		present = true;
		clock.scheduled[0]?.callback();
		expect(estop.isEngaged()).toBe(true);
		expect(stops.length).toBe(1);
		expect(stops[0]?.source).toBe('stop-file');
		expect(clock.scheduled.length).toBe(2); // the backstop keeps ticking
	});

	it('close clears the pending tick and a stray late tick reschedules nothing', () => {
		const clock = createFakeClock();
		let present = false;
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock,
			signals: null,
			fileExists: () => present,
		});
		expect(clock.scheduled.length).toBe(1);
		estop.close();
		expect(clock.cleared.length).toBe(1); // the pending handle

		present = true;
		const scheduledBeforeStray = clock.scheduled.length;
		clock.scheduled[0]?.callback(); // a tick that fires despite the clear
		expect(clock.scheduled.length).toBe(scheduledBeforeStray); // no reschedule
		expect(estop.isEngaged()).toBe(false); // closed ticks never engage
	});

	it('honours a custom poll cadence', () => {
		const clock = createFakeClock();
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'), clock, signals: null, pollMs: 7,
		});
		expect(clock.scheduled[0]?.ms).toBe(7);
		estop.close();
	});
});

// ─── SIGBREAK trigger ────────────────────────────────────────────────────────────

describe('SIGBREAK trigger', () => {
	it('wires on win32, engages on the signal and unwires on close', () => {
		const signals = createFakeSignals();
		const stops: EstopStopState[] = [];
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock: createFakeClock(),
			signals,
			platform: 'win32',
			onStop(stop) {
				stops.push(stop);
			},
		});
		expect(signals.listenerCount()).toBe(1);
		expect(estop.hotkeyKeys).toBe('ctrl+alt+q'); // env default, no wiring armed

		signals.fire();
		expect(estop.isEngaged()).toBe(true);
		expect(stops[0]).toEqual({source: 'signal', at: 1_000, detail: 'SIGBREAK'});
		expect(captureCheckpointError(estop)).toBeDefined();

		estop.close();
		expect(signals.listenerCount()).toBe(0);
	});

	it('never wires on non-win32 platforms', () => {
		const signals = createFakeSignals();
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock: createFakeClock(),
			signals,
			platform: 'linux',
		});
		expect(signals.listenerCount()).toBe(0);
		signals.fire();
		expect(estop.isEngaged()).toBe(false);
		estop.close();
		expect(signals.listenerCount()).toBe(0);
	});

	it('signals: null disables the trigger even on win32', () => {
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock: createFakeClock(),
			signals: null,
			platform: 'win32',
		});
		expect(() => {
			estop.checkpoint();
		}).not.toThrow();
		expect(estop.isEngaged()).toBe(false);
		estop.close(); // closing an unwired signal trigger is a clean no-op
	});
});

// ─── Sidecar hotkey wiring ───────────────────────────────────────────────────────

describe('sidecar hotkey wiring', () => {
	it('matches sidecar hotkey events by registration id', async () => {
		const client = new FakeSidecar();
		const fired: string[] = [];
		const wiring = createSidecarHotkeyWiring(client, {
			onHotkey(keys) {
				fired.push(keys);
			},
		});
		await wiring.register('ctrl+alt+q');
		expect(client.registeredHotkeys).toEqual(['ctrl+alt+q']);

		client.emitHotkey(999); // another hotkey on the same sidecar
		expect(fired).toEqual([]);
		client.emitHotkey(1); // ours
		expect(fired).toEqual(['ctrl+alt+q']);
	});

	it('re-registers on an unexpected sidecar exit and matches the new id only', async () => {
		const client = new FakeSidecar();
		const fired: string[] = [];
		const wiring = createSidecarHotkeyWiring(client, {
			onHotkey(keys) {
				fired.push(keys);
			},
		});
		await wiring.register('ctrl+alt+q');
		client.emitExit({
			code: 1, signal: null, expected: false, respawned: true,
		});
		await flushAsyncWork();
		expect(client.registeredHotkeys).toEqual(['ctrl+alt+q', 'ctrl+alt+q']); // re-registered

		client.emitHotkey(1); // the old id died with the old process
		expect(fired).toEqual([]);
		client.emitHotkey(2); // the respawned registration
		expect(fired).toEqual(['ctrl+alt+q']);
	});

	it('an expected exit never re-registers', async () => {
		const client = new FakeSidecar();
		const fired: string[] = [];
		const wiring = createSidecarHotkeyWiring(client, {
			onHotkey(keys) {
				fired.push(keys);
			},
		});
		await wiring.register('ctrl+alt+q');
		client.emitExit({code: 0, signal: null, expected: true});
		await flushAsyncWork();
		expect(client.registeredHotkeys).toEqual(['ctrl+alt+q']);
	});

	it('close unregisters, kills the sidecar and stops listening', async () => {
		const client = new FakeSidecar();
		const fired: string[] = [];
		const wiring = createSidecarHotkeyWiring(client, {
			onHotkey(keys) {
				fired.push(keys);
			},
		});
		await wiring.register('ctrl+alt+q');
		wiring.close?.();
		await flushAsyncWork();
		expect(client.unregisteredHotkeys).toEqual([1]);
		expect(client.killCount).toBe(1);

		client.emitHotkey(1); // listeners removed: no fire even on our id
		expect(fired).toEqual([]);
		client.emitExit({
			code: 1, signal: null, expected: false, respawned: true,
		});
		await flushAsyncWork();
		expect(client.registeredHotkeys).toEqual(['ctrl+alt+q']); // closed: no re-register
	});

	it('a disabled hotkey never registers through the estop', () => {
		const wiring = createFakeWiring();
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock: createFakeClock(),
			signals: null,
			hotkey: wiring,
			hotkeyKeys: null,
		});
		expect(wiring.registered).toEqual([]);
		estop.close();
		expect(wiring.registered).toEqual([]);
	});

	it('the real SidecarClient structurally satisfies the wiring client surface', () => {
		// Compile-time guard: this assignment fails to build if the sidecar
		// drifts away from the surface the wiring consumes. The runtime
		// value is irrelevant (nothing on it is called).
		const surface: EstopSidecarClient = {} as SidecarClient;
		expect(surface).toBeDefined();
	});
});

// ─── Resume ──────────────────────────────────────────────────────────────────────

describe('resume', () => {
	it('resumeByRenamingStopFile renames STOP onto the marker; the next checkpoint resumes', () => {
		const stopFile = join(tmpRoot, 'STOP');
		const estop = startEstop({stopFile, clock: createFakeClock(), signals: null});
		estop.engage('hotkey', 'ctrl+alt+q');
		expect(existsSync(stopFile)).toBe(true); // engage persisted it
		expect(captureCheckpointError(estop)).toBeDefined();

		estop.resumeByRenamingStopFile();
		expect(existsSync(stopFile)).toBe(false);
		expect(existsSync(estop.markerFile)).toBe(true);

		expect(() => {
			estop.checkpoint();
		}).not.toThrow(); // marker detected → resume
		expect(estop.isEngaged()).toBe(false);
		expect(existsSync(estop.markerFile)).toBe(false); // the marker is one-shot
	});

	it('resume() clears the latch only through the marker', () => {
		const stopFile = join(tmpRoot, 'STOP');
		const estop = startEstop({stopFile, clock: createFakeClock(), signals: null});
		estop.engage('signal', 'SIGBREAK'); // writes the stop file
		unlinkSync(stopFile); // the human removed it without producing a marker

		expect(estop.resume()).toBe(false); // deleting STOP alone is not a resume
		expect(estop.isEngaged()).toBe(true);

		writeFileSync(estop.markerFile, 'resume\n', 'utf8'); // the marker, however it got there
		expect(estop.resume()).toBe(true);
		expect(estop.isEngaged()).toBe(false);
		expect(() => {
			estop.checkpoint();
		}).not.toThrow();
	});

	it('deleting the stop file without a marker stays engaged', () => {
		const stopFile = join(tmpRoot, 'STOP');
		const estop = startEstop({stopFile, clock: createFakeClock(), signals: null});
		estop.engage('hotkey', 'ctrl+alt+q');
		unlinkSync(stopFile); // the human deletes instead of renaming

		expect(estop.resume()).toBe(false);
		expect(estop.isEngaged()).toBe(true);
		expect(captureCheckpointError(estop)).toBeDefined();
	});

	it('resumeByRenamingStopFile throws when there is no stop file', () => {
		const estop = startEstop({stopFile: join(tmpRoot, 'STOP'), clock: createFakeClock(), signals: null});
		expect(() => {
			estop.resumeByRenamingStopFile();
		}).toThrow(/no stop file/);
	});

	it('resumeByRenamingStopFile drops a stale marker and preserves the stop content', () => {
		const stopFile = join(tmpRoot, 'STOP');
		// unarmed is fine: the rename helper is a raw fs utility
		const estop = new Estop({stopFile, signals: null});
		writeFileSync(stopFile, 'stop content\n', 'utf8');
		writeFileSync(estop.markerFile, 'stale marker\n', 'utf8');

		estop.resumeByRenamingStopFile();
		expect(existsSync(stopFile)).toBe(false);
		expect(readFileSync(estop.markerFile, 'utf8')).toBe('stop content\n'); // a rename, not a rewrite
	});

	it('a fresh engage drops a stale resume marker', () => {
		const stopFile = join(tmpRoot, 'STOP');
		const estop = startEstop({stopFile, clock: createFakeClock(), signals: null});
		writeFileSync(estop.markerFile, 'stale from an old cycle\n', 'utf8');

		estop.engage('hotkey', 'ctrl+alt+q');
		expect(existsSync(estop.markerFile)).toBe(false);
		expect(captureCheckpointError(estop)).toBeDefined(); // no auto-resume from the stale marker
	});
});

// ─── Start/close cleanup ────────────────────────────────────────────────────────

describe('start/close cleanup', () => {
	it('close unwires every trigger and ends the backstop chain', () => {
		const clock = createFakeClock();
		const signals = createFakeSignals();
		const wiring = createFakeWiring();
		const estop = startEstop({
			stopFile: join(tmpRoot, 'STOP'),
			clock,
			signals,
			platform: 'win32',
			hotkey: wiring,
			hotkeyKeys: 'ctrl+alt+q',
		});
		expect(clock.scheduled.length).toBe(1); // backstop scheduled
		expect(signals.listenerCount()).toBe(1); // SIGBREAK wired
		expect(wiring.registered).toEqual(['ctrl+alt+q']);

		clock.scheduled[0]?.callback(); // one tick: re-schedules
		expect(clock.scheduled.length).toBe(2);

		estop.close();
		expect(clock.cleared.length).toBe(1); // the pending poll handle
		expect(signals.listenerCount()).toBe(0);
		expect(wiring.unregistered).toBe(1);
		expect(wiring.closed).toBe(1);

		const scheduledBeforeStray = clock.scheduled.length;
		clock.scheduled[1]?.callback(); // a stray late tick after close
		expect(clock.scheduled.length).toBe(scheduledBeforeStray); // reschedules nothing
		expect(estop.isEngaged()).toBe(false);
	});

	it('closing never resumes: a latched stop keeps refusing checkpoints', () => {
		const estop = startEstop({stopFile: join(tmpRoot, 'STOP'), clock: createFakeClock(), signals: null});
		estop.engage('hotkey', 'ctrl+alt+q');
		estop.close();
		expect(estop.isEngaged()).toBe(true);
		expect(captureCheckpointError(estop)).toBeDefined();
	});
});

// ─── Process singleton ───────────────────────────────────────────────────────────

describe('process singleton', () => {
	it('getProcessEstop hands out an unarmed, inert placeholder', () => {
		const estop = getProcessEstop();
		expect(estop.isEngaged()).toBe(false);
		expect(() => {
			estop.checkpoint();
		}).not.toThrow();

		// even a direct engage is dropped while unarmed: nothing is wired
		// and the placeholder stays a no-op until installed
		estop.engage('hotkey', 'ctrl+alt+q');
		expect(estop.isEngaged()).toBe(false);
		expect(() => {
			estop.checkpoint();
		}).not.toThrow();
	});

	it('the placeholder is stable until install replaces it', () => {
		expect(getProcessEstop()).toBe(getProcessEstop());
	});

	it('installProcessEstop arms the singleton; reset restores the placeholder', () => {
		const stopFile = join(tmpRoot, 'STOP');
		const installed = installProcessEstop({stopFile, clock: createFakeClock(), signals: null});
		expect(getProcessEstop()).toBe(installed);

		writeFileSync(stopFile, 'stop\n', 'utf8');
		expect(captureCheckpointError(getProcessEstop())).toBeDefined();

		resetProcessEstop();
		expect(getProcessEstop().isEngaged()).toBe(false);
		expect(() => {
			getProcessEstop().checkpoint();
		}).not.toThrow();
	});
});
