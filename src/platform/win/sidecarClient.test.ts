/* eslint-disable max-lines -- one cohesive suite for the sidecar wire contract; splitting would duplicate the fake-child harness */
/**
 * Unit tests for the Windows sidecar client (M4.2 / WS4.2).
 *
 * Everything runs against a fake child process (`EventEmitter` plus
 * `PassThrough` streams) and a manual clock — no real subprocesses, no real
 * timers, Windows-only behaviour tested on any host.
 */
import {describe, expect, it} from 'vitest';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {
	DEFAULT_CAPTURE_TIMEOUT_MS,
	DEFAULT_REQUEST_TIMEOUT_MS,
	DEFAULT_UIA_ACTION_TIMEOUT_MS,
	KILL_SETTLE_TIMEOUT_MS,
	MAX_RESPAWNS_PER_WINDOW,
	SIDECAR_PATH_ENV_VAR,
	SIDECAR_SHA256_ENV_VAR,
	SidecarClient,
	SidecarError,
	UIA_WAIT_FOR_SLACK_MS,
	type SidecarEventLine,
	type SidecarFailureKind,
	type SidecarSpawn,
	type SidecarSpawnOptions,
	type SidecarUiaQuery,
} from './sidecarClient.js';

type ParsedRequest = {id: number; method: string; params: unknown};

type SpawnCall = {
	command: string;
	argv: readonly string[];
	options: SidecarSpawnOptions;
};

/**
 * Minimal child-process fake: `EventEmitter` for lifecycle events plus
 * `PassThrough` streams for stdio, mirroring what `child_process.spawn`
 * provides with `stdio: 'pipe'`.
 */
class FakeSidecarProcess extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	killed = false;
	/** Request lines the client wrote to stdin, parsed. */
	readonly requests: ParsedRequest[] = [];

	get pid(): number {
		return 4242;
	}

	constructor() {
		super();
		this.stdin.setEncoding('utf8');
		let buffer = '';
		this.stdin.on('data', (chunk: string) => {
			buffer += chunk;
			let newlineIndex = buffer.indexOf('\n');
			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
				buffer = buffer.slice(newlineIndex + 1);
				if (line !== '') {
					this.requests.push(JSON.parse(line) as ParsedRequest);
				}

				newlineIndex = buffer.indexOf('\n');
			}
		});
	}

	kill(): boolean {
		if (this.killed) {
			return false;
		}

		this.killed = true;
		this.emit('exit', 0, null);
		return true;
	}

	/** Answer a request id with a success result. */
	respond(id: number, result: unknown): void {
		this.stdout.write(`${JSON.stringify({id, ok: true, result})}\n`);
	}

	/** Answer a request id with a sidecar failure. */
	respondError(id: number, code: string, message: string): void {
		this.stdout.write(`${JSON.stringify({id, ok: false, error: {code, message}})}\n`);
	}

	/** Emit a sidecar event line. */
	emitEvent(event: string, extra: Record<string, unknown> = {}): void {
		this.stdout.write(`${JSON.stringify({event, ...extra})}\n`);
	}

	writeStderr(text: string): void {
		this.stderr.write(text);
	}

	/** Crash the process with the given exit code (unexpected exit). */
	exitWithCode(code: number): void {
		this.emit('exit', code, null);
	}

	/** Surface a child_process 'error' (e.g. ENOENT). */
	failToSpawn(error: Error): void {
		this.emit('error', error);
	}
}

type FakeSpawnHarness = {
	spawn: SidecarSpawn;
	processes: FakeSidecarProcess[];
	calls: SpawnCall[];
};

function createFakeSpawn(): FakeSpawnHarness {
	const processes: FakeSidecarProcess[] = [];
	const calls: SpawnCall[] = [];
	const fakeSpawn: SidecarSpawn = (command, argv, options) => {
		expect(argv).toEqual([]);
		expect(options).toEqual({windowsHide: true, stdio: 'pipe'});
		calls.push({command, argv, options});
		const proc = new FakeSidecarProcess();
		processes.push(proc);
		return proc;
	};

	return {spawn: fakeSpawn, processes, calls};
}

/** Deterministic clock: `advance` fires due timers in scheduling order. */
class ManualClock {
	private time = 1_000_000;
	private nextHandle = 1;
	private readonly timers = new Map<number, {at: number; callback: () => void}>();

	now(): number {
		return this.time;
	}

	setTimeout(callback: () => void, ms: number): unknown {
		const handle = this.nextHandle;
		this.nextHandle += 1;
		this.timers.set(handle, {at: this.time + Math.max(0, ms), callback});
		return handle;
	}

	clearTimeout(handle: unknown): void {
		if (typeof handle === 'number') {
			this.timers.delete(handle);
		}
	}

	advance(ms: number): void {
		this.time += Math.max(0, ms);
		for (let round = 0; round < 10_000; round += 1) {
			const due = [...this.timers.entries()]
				.filter(([, timer]) => timer.at <= this.time)
				.sort((a, b) => a[1].at - b[1].at);
			if (due.length === 0) {
				return;
			}

			for (const [handle, timer] of due) {
				this.timers.delete(handle);
				timer.callback();
			}
		}
	}
}

/**
 * Pump the event loop (microtasks, with an occasional macrotask) until
 * `condition` holds or the tick budget runs out. Every async step the client
 * takes is either a microtask or a stream tick under the manual clock.
 */
async function pumpUntil(condition: () => boolean, ticks: number): Promise<void> {
	const step = async (tick: number): Promise<void> => {
		if (tick >= ticks || condition()) {
			return;
		}

		await Promise.resolve();
		if (tick % 10 === 9) {
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
		}

		await step(tick + 1);
	};

	await step(0);
}

async function until(condition: () => boolean, what: string): Promise<void> {
	await pumpUntil(condition, 200);
	if (!condition()) {
		throw new Error(`timed out waiting for ${what}`);
	}
}

/** Let pending async work settle: enough ticks for spawn/respawn chains to land. */
async function settle(): Promise<void> {
	await pumpUntil(() => false, 50);
}

async function waitForProcess(harness: FakeSpawnHarness, index: number): Promise<FakeSidecarProcess> {
	await until(() => harness.processes.length > index, `sidecar process ${index} to spawn`);
	const proc = harness.processes[index];
	if (proc === undefined) {
		throw new Error(`sidecar process ${index} missing`);
	}

	return proc;
}

async function expectSidecarError(promise: Promise<unknown>, kind: SidecarFailureKind, code: string): Promise<SidecarError> {
	const error = await promise.then(
		() => {
			throw new Error('expected the request to reject');
		},
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(SidecarError);
	const sidecarError = error as SidecarError;
	expect(sidecarError.kind).toBe(kind);
	expect(sidecarError.code).toBe(code);
	return sidecarError;
}

function createClient(overrides: {
	env?: Record<string, string | undefined>;
	platform?: NodeJS.Platform;
	readFile?: (path: string) => Promise<Buffer>;
} = {}): {client: SidecarClient; harness: FakeSpawnHarness; clock: ManualClock} {
	const harness = createFakeSpawn();
	const clock = new ManualClock();
	const client = new SidecarClient({
		env: {[SIDECAR_PATH_ENV_VAR]: 'C:\\fake\\sidecar.exe', ...(overrides.env ?? {})},
		platform: overrides.platform ?? 'win32',
		spawn: harness.spawn,
		clock,
		readFile: overrides.readFile ?? (async () => Buffer.from('fake sidecar binary')),
	});
	return {client, harness, clock};
}

/** Drive one wrapper call end-to-end and pin its protocol line. */
async function roundTrip<T>(
	harness: FakeSpawnHarness,
	method: string,
	params: Record<string, unknown>,
	result: unknown,
	invoke: () => Promise<T>,
): Promise<T> {
	const proc = harness.processes[0];
	if (proc === undefined) {
		throw new Error('no sidecar process was spawned');
	}

	const before = proc.requests.length;
	const promise = invoke();
	await until(() => proc.requests.length === before + 1, `${method} request line`);
	const request = proc.requests[before];
	if (request === undefined) {
		throw new Error(`${method} request line missing`);
	}

	expect(request.method).toBe(method);
	expect(request.params).toEqual(params);
	proc.respond(request.id, result);
	return promise;
}

/** Spawn the lazily-created sidecar with a ping so roundTrip can attach to it. */
async function primeClient(harness: FakeSpawnHarness, client: SidecarClient): Promise<void> {
	const boot = client.ping();
	const first = await waitForProcess(harness, 0);
	await until(() => first.requests.length === 1, 'the ping request line');
	first.respond(1, {});
	await boot;
}

const DISPLAY = {
	id: 1,
	name: 'Primary',
	x: -1920,
	y: 0,
	width: 1920,
	height: 1080,
	scale: 1.5,
	primary: true,
};

describe('SidecarClient lazy spawn', () => {
	it('never spawns at construction and starts lazily on the first request', async () => {
		const defaults = new SidecarClient();
		expect(defaults.isRunning()).toBe(false);

		const {client, harness} = createClient();
		expect(harness.processes.length).toBe(0);
		expect(client.isRunning()).toBe(false);

		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the ping request line');
		expect(harness.calls.length).toBe(1);
		expect(harness.calls[0]?.command).toBe('C:\\fake\\sidecar.exe');
		expect(harness.calls[0]?.argv).toEqual([]);
		expect(harness.calls[0]?.options).toEqual({windowsHide: true, stdio: 'pipe'});
		first.respond(1, {});
		await ping;
		expect(client.isRunning()).toBe(true);
	});

	it('defaults the executable path to native/win-sidecar/sidecar.exe under the package root', async () => {
		const {client, harness} = createClient({env: {[SIDECAR_PATH_ENV_VAR]: undefined}});
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the ping request line');
		const command = harness.calls[0]?.command ?? '';
		expect(command.replace(/\\/g, '/')).toContain('native/win-sidecar/sidecar.exe');
		first.respond(1, {});
		await ping;
	});
});

describe('request/response correlation', () => {
	it('writes {"id":1,"method":"ping","params":{}} and resolves on the correlated response', async () => {
		const {client, harness} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the ping request line');
		expect(first.requests[0]).toEqual({id: 1, method: 'ping', params: {}});
		first.respond(1, {});
		await expect(ping).resolves.toBeUndefined();
	});

	it('resolves responses arriving out of order', async () => {
		const {client, harness} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the first request line');

		const displays = client.listDisplays();
		await until(() => first.requests.length === 2, 'the second request line');
		expect(first.requests[1]?.id).toBe(2);

		first.respond(2, [DISPLAY]); // second request answered first
		first.respond(1, {}); // then the first
		await expect(ping).resolves.toBeUndefined();
		await expect(displays).resolves.toEqual([DISPLAY]);
	});

	it('rejects ok:false responses with the sidecar code and message', async () => {
		const {client, harness} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');
		first.respondError(1, 'INVALID_INPUT', 'amount must be positive');
		const error = await expectSidecarError(ping, 'remote', 'INVALID_INPUT');
		expect(error.message).toBe('amount must be positive');
	});

	it('drops duplicate, unsolicited and late responses', async () => {
		const {client, harness} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		first.respond(99, {}); // unsolicited id
		first.respond(1, {}); // the real answer
		await ping;
		first.respond(1, {again: true}); // duplicate after settlement
		const second = client.ping();
		await until(() => first.requests.length === 2, 'the second request line');
		first.respond(2, {});
		await second;
	});
});

describe('per-request deadlines', () => {
	it('rejects a silent request after the default 2 s deadline', async () => {
		const {client, harness, clock} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		let settled = false;
		void ping.then(() => {
			settled = true;
		}, () => {
			settled = true;
		});
		clock.advance(DEFAULT_REQUEST_TIMEOUT_MS - 1);
		expect(settled).toBe(false);
		clock.advance(1);
		const error = await expectSidecarError(ping, 'timeout', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('"ping"');
		expect(error.message).toContain(`${DEFAULT_REQUEST_TIMEOUT_MS} ms`);

		first.respond(1, {}); // late answer for a dead request: ignored
		const second = client.ping();
		await until(() => first.requests.length === 2, 'the second request line');
		first.respond(2, {});
		await second;
	});

	it('gives capture a 5 s deadline', async () => {
		const {client, harness, clock} = createClient();
		const shot = client.capture();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the capture request line');

		let settled = false;
		void shot.then(() => {
			settled = true;
		}, () => {
			settled = true;
		});
		clock.advance(DEFAULT_CAPTURE_TIMEOUT_MS - 1);
		expect(settled).toBe(false);
		clock.advance(1);
		const error = await expectSidecarError(shot, 'timeout', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain(`${DEFAULT_CAPTURE_TIMEOUT_MS} ms`);
	});
});

describe('process failures', () => {
	it('rejects pending requests on exit, attaches stderr, and respawns eagerly', async () => {
		const {client, harness} = createClient();
		const exits: Record<string, unknown>[] = [];
		client.on('sidecar-exit', (payload: Record<string, unknown>) => {
			exits.push(payload);
		});

		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		first.writeStderr('sidecar: DWM stall, giving up\r\n');
		first.exitWithCode(1);
		const error = await expectSidecarError(ping, 'exit', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('code=1');
		expect(error.stderr).toBe('sidecar: DWM stall, giving up');

		const second = await waitForProcess(harness, 1);
		expect(client.isRunning()).toBe(true);
		expect(exits.at(-1)).toMatchObject({code: 1, expected: false, respawned: true});

		const recovered = client.ping();
		await until(() => second.requests.length === 1, 'the recovery request line');
		second.respond(2, {});
		await recovered;
	});

	it('caps the stderr tail attached to crash errors', async () => {
		const {client, harness} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		first.writeStderr(`${'x'.repeat(3_000)}marker`);
		first.exitWithCode(3);
		const error = await expectSidecarError(ping, 'exit', 'BACKEND_UNAVAILABLE');
		expect(error.stderr?.length ?? 0).toBeLessThanOrEqual(2_000);
		expect(error.stderr?.endsWith('marker')).toBe(true);
	});

	it('rejects pending requests on a spawn error and does not respawn', async () => {
		const {client, harness} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		first.failToSpawn(Object.assign(new Error('spawn sidecar.exe ENOENT'), {code: 'ENOENT'}));
		const error = await expectSidecarError(ping, 'spawn', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('ENOENT');

		await settle();
		expect(harness.processes.length).toBe(1);
	});

	it('kill() fails pending requests without respawning; the next request restarts the sidecar', async () => {
		const {client, harness} = createClient();
		const exits: Record<string, unknown>[] = [];
		client.on('sidecar-exit', (payload: Record<string, unknown>) => {
			exits.push(payload);
		});

		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		await client.kill();
		const error = await expectSidecarError(ping, 'exit', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('kill()');
		expect(exits.at(-1)).toMatchObject({expected: true});

		await settle();
		expect(harness.processes.length).toBe(1);

		const next = client.ping();
		const second = await waitForProcess(harness, 1);
		await until(() => second.requests.length === 1, 'the restart request line');
		second.respond(2, {});
		await next;
	});

	it('kill() is a no-op when nothing is running', async () => {
		const {client, harness} = createClient();
		await expect(client.kill()).resolves.toBeUndefined();
		expect(harness.processes.length).toBe(0);
	});

	it('kill() detaches a child that ignores the signal', async () => {
		const {client, harness, clock} = createClient();
		// Long deadline so the kill-settle timer fires long before the
		// request's own timeout — the kill path must win the race.
		const ping = client.request('ping', {}, {timeoutMs: 60_000});
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');
		first.kill = () => false; // stubborn child: no exit event ever

		const killPromise = client.kill();
		clock.advance(KILL_SETTLE_TIMEOUT_MS);
		await killPromise;
		await expectSidecarError(ping, 'exit', 'BACKEND_UNAVAILABLE');
		expect(client.isRunning()).toBe(false);

		const next = client.ping();
		const second = await waitForProcess(harness, 1);
		await until(() => second.requests.length === 1, 'the restart request line');
		second.respond(2, {});
		await next;
	});
});

describe('watchdog respawn limit', () => {
	it(`respawns at most ${MAX_RESPAWNS_PER_WINDOW} times per minute, then refuses until the window slides`, async () => {
		const {client, harness, clock} = createClient();

		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		first.exitWithCode(1); // respawn #1
		await expectSidecarError(ping, 'exit', 'BACKEND_UNAVAILABLE');
		const second = await waitForProcess(harness, 1);

		clock.advance(30_000);
		second.exitWithCode(1); // respawn #2
		const third = await waitForProcess(harness, 2);

		clock.advance(29_000);
		third.exitWithCode(1); // respawn #3
		const fourth = await waitForProcess(harness, 3);

		fourth.exitWithCode(1); // still inside the minute: refused
		await settle();
		expect(harness.processes.length).toBe(4); // 1 initial + 3 respawns

		const blocked = client.ping();
		const error = await expectSidecarError(blocked, 'respawn-limit', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain(`${MAX_RESPAWNS_PER_WINDOW} times`);
		expect(harness.processes.length).toBe(4);

		clock.advance(1_000); // the first respawn leaves the window
		const recovered = client.ping();
		const fifth = await waitForProcess(harness, 4);
		await until(() => fifth.requests.length === 1, 'the recovery request line');
		const request = fifth.requests[0];
		if (request === undefined) {
			throw new Error('recovery request line missing');
		}

		fifth.respond(request.id, {});
		await recovered;
	});
});

describe('SHA-256 pin', () => {
	it('refuses to spawn on a digest mismatch', async () => {
		const reads: string[] = [];
		const {client, harness} = createClient({
			env: {[SIDECAR_SHA256_ENV_VAR]: '0'.repeat(64)},
			async readFile(path: string) {
				reads.push(path);
				return Buffer.from('fake sidecar binary');
			},
		});

		const ping = client.ping();
		const error = await expectSidecarError(ping, 'sha256', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('SHA-256 mismatch');
		expect(error.message).toContain('0'.repeat(64));
		expect(reads).toEqual(['C:\\fake\\sidecar.exe']);
		expect(harness.processes.length).toBe(0);
	});

	it('spawns normally when the pin matches (prefix and case tolerated)', async () => {
		const binary = Buffer.from('fake sidecar binary');
		const digest = createHash('sha256').update(binary).digest('hex');
		const {client, harness} = createClient({
			env: {[SIDECAR_SHA256_ENV_VAR]: `SHA256:${digest.toUpperCase()}`},
			readFile: async () => binary,
		});
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');
		first.respond(1, {});
		await ping;
		expect(harness.processes.length).toBe(1);
	});

	it('fails closed on a malformed pin', async () => {
		const {client, harness} = createClient({env: {[SIDECAR_SHA256_ENV_VAR]: 'not-a-digest'}});
		const ping = client.ping();
		const error = await expectSidecarError(ping, 'sha256', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('64-character hex');
		expect(harness.processes.length).toBe(0);
	});

	it('fails closed when the pinned binary cannot be read', async () => {
		const {client, harness} = createClient({
			env: {[SIDECAR_SHA256_ENV_VAR]: 'a'.repeat(64)},
			async readFile() {
				throw new Error('ENOENT: sidecar.exe');
			},
		});
		const ping = client.ping();
		const error = await expectSidecarError(ping, 'sha256', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('cannot read the sidecar binary');
		expect(error.message).toContain('ENOENT');
		expect(harness.processes.length).toBe(0);
	});

	it('skips hashing entirely when no pin is configured', async () => {
		let reads = 0;
		const {client, harness} = createClient({
			async readFile() {
				reads += 1;
				return Buffer.alloc(0);
			},
		});
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the ping request line');
		first.respond(1, {});
		await ping;
		expect(reads).toBe(0);
	});
});

describe('capture', () => {
	it('decodes pngBase64 into a Buffer with typed metadata', async () => {
		const {client, harness} = createClient();
		const pngBase64 = Buffer.from('PNGDATA').toString('base64');
		const region = {
			x: 1,
			y: 2,
			width: 3,
			height: 4,
		};
		const shot = client.capture({displayId: 2, region});
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the capture request line');
		expect(first.requests[0]).toEqual({
			id: 1,
			method: 'capture',
			params: {displayId: 2, region},
		});
		first.respond(1, {
			width: 800,
			height: 600,
			origin: {x: -1920, y: 0},
			scale: 1.5,
			displayId: 2,
			pngBase64,
		});

		const result = await shot;
		expect(result.data.equals(Buffer.from('PNGDATA'))).toBe(true);
		expect(result.width).toBe(800);
		expect(result.height).toBe(600);
		expect(result.origin).toEqual({x: -1920, y: 0});
		expect(result.scale).toBe(1.5);
		expect(result.displayId).toBe(2);
	});

	it('rejects malformed capture results as protocol errors', async () => {
		const {client, harness} = createClient();
		const firstShot = client.capture();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the capture request line');
		first.respond(1, {
			width: 'wide',
			height: 600,
			origin: {x: 0, y: 0},
			scale: 1,
			displayId: 0,
			pngBase64: 'aGk=',
		});
		const error = await expectSidecarError(firstShot, 'protocol', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('width/height');

		const secondShot = client.capture();
		await until(() => first.requests.length === 2, 'the second request line');
		first.respond(2, {
			width: 1,
			height: 1,
			origin: {x: 0, y: 0},
			scale: 1,
			displayId: 0,
			pngBase64: '',
		});
		await expectSidecarError(secondShot, 'protocol', 'BACKEND_UNAVAILABLE');
	});
});

describe('event lines', () => {
	it('forwards event lines and never settles a request, even on a colliding id', async () => {
		const {client, harness} = createClient();
		const events: SidecarEventLine[] = [];
		const hotkeys: SidecarEventLine[] = [];
		client.on('sidecar-event', (line: SidecarEventLine) => {
			events.push(line);
		});
		client.on('sidecar-event:hotkey', (line: SidecarEventLine) => {
			hotkeys.push(line);
		});

		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		first.emitEvent('hotkey', {id: 1}); // collides with the pending request id
		let settled = false;
		void ping.then(() => {
			settled = true;
		}, () => {
			settled = true;
		});
		await settle();

		expect(settled).toBe(false); // events never settle requests
		expect(events).toEqual([{event: 'hotkey', id: 1}]);
		expect(hotkeys).toEqual([{event: 'hotkey', id: 1}]);

		first.respond(1, {});
		await ping;
	});

	it('ignores junk stdout lines without breaking the parser', async () => {
		const {client, harness} = createClient();
		const protocol: string[] = [];
		client.on('sidecar-protocol', (line: string) => {
			protocol.push(line);
		});

		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the request line');

		first.stdout.write('this is not json\n');
		first.stdout.write('42\n');
		first.stdout.write('\n');
		first.stdout.write('{"id":1,"ok":true,"result":{}}\n');
		await ping;
		expect(protocol.length).toBe(2); // the blank line is skipped silently
		expect(protocol[0]).toContain('unparseable');
		expect(protocol[1]).toContain('not a JSON object');
	});
});

describe('platform gate', () => {
	it('rejects with PLATFORM_UNSUPPORTED on non-win32 hosts without spawning', async () => {
		const {client, harness} = createClient({platform: 'linux'});
		const error = await expectSidecarError(client.ping(), 'platform', 'PLATFORM_UNSUPPORTED');
		expect(error.message).toContain('linux');
		await expectSidecarError(client.ping(), 'platform', 'PLATFORM_UNSUPPORTED');
		expect(harness.processes.length).toBe(0);
		expect(client.isRunning()).toBe(false);
	});
});

describe('typed method wrappers', () => {
	it('maps every typed wrapper onto the exact protocol method and params', async () => {
		const {client, harness} = createClient();
		const ping = client.ping();
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the ping request line');
		first.respond(1, {});
		await ping;

		expect(await roundTrip(harness, 'displays', {}, [DISPLAY], async () => client.listDisplays())).toEqual([DISPLAY]);
		await roundTrip(harness, 'move', {x: 10, y: 20}, {}, async () => client.move(10, 20));
		await roundTrip(harness, 'click', {button: 'right'}, {}, async () => client.click('right'));
		await roundTrip(harness, 'down', {button: 'left'}, {}, async () => client.down());
		await roundTrip(harness, 'up', {button: 'left'}, {}, async () => client.up());
		// Wire shapes below are the C# sidecar's truth (Input.cs / Windows.cs / Hotkey.cs):
		// scroll {dx,dy} (120 per notch, dy>0 up), key {key,action}, windows.* {hwnd}, hotkey {modifiers,key}.
		await roundTrip(harness, 'scroll', {dx: 0, dy: -360}, {dx: 0, dy: -360}, async () => client.scroll('down', 3));
		await roundTrip(harness, 'type', {text: 'ğüşiöç 🚀'}, {}, async () => client.typeText('ğüşiöç 🚀'));
		await roundTrip(harness, 'key', {key: 'enter', action: 'press'}, {key: 'enter', action: 'press'}, async () => client.pressKey(['enter']));

		// windows.list wire records are {hwnd,title,pid,exe}; the client maps hwnd->id, exe->process/exe.
		const wire = {
			hwnd: 4242, title: 'Notepad', pid: 1234, exe: String.raw`C:\Windows\System32\notepad.exe`,
		};
		expect(await roundTrip(harness, 'windows.list', {}, [wire], async () => client.listWindows())).toEqual([{
			id: 4242, title: 'Notepad', pid: 1234, exe: String.raw`C:\Windows\System32\notepad.exe`, process: 'notepad.exe',
		}]);
		await roundTrip(harness, 'windows.focus', {hwnd: 4242}, {hwnd: 4242, focused: true}, async () => client.focusWindow(4242));
		await roundTrip(harness, 'windows.close', {hwnd: 4242}, {hwnd: 4242, posted: true}, async () => client.closeWindow(4242));
		await roundTrip(harness, 'windows.minimize', {hwnd: 4242}, {hwnd: 4242, minimized: true}, async () => client.minimizeWindow(4242));
		await roundTrip(harness, 'windows.restore', {hwnd: 4242}, {hwnd: 4242, restored: true}, async () => client.restoreWindow(4242));
		expect(await roundTrip(harness, 'hotkey.register', {modifiers: 'ctrl+alt', key: 'q'}, {id: 9}, async () => client.registerHotkey('ctrl+alt+q'))).toEqual({id: 9});
		await roundTrip(harness, 'hotkey.unregister', {id: 9}, {}, async () => client.unregisterHotkey(9));
	});
});

describe('windowAtPoint', () => {
	it('maps a found window result (with and without an exe) through the exact protocol line', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const found = {
			found: true,
			hwnd: 4242,
			title: 'Notepad',
			pid: 1234,
			exe: 'C:\\Windows\\System32\\notepad.exe',
		};
		expect(await roundTrip(harness, 'windowAtPoint', {x: 100, y: 200}, found, async () => client.windowAtPoint(100, 200))).toEqual(found);

		const foundWithoutExe = {
			found: true,
			hwnd: 505,
			title: '',
			pid: 42,
			exe: null,
		};
		expect(await roundTrip(harness, 'windowAtPoint', {x: -1, y: 0}, foundWithoutExe, async () => client.windowAtPoint(-1, 0))).toEqual(foundWithoutExe);
	});

	it('maps a not-found result to {found:false} without error', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'windowAtPoint', {x: 9999, y: 9999}, {found: false}, async () => client.windowAtPoint(9999, 9999));
		expect(result).toEqual({found: false});
	});

	it('rejects malformed results as protocol errors', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const badFound = await expectSidecarError(
			roundTrip(harness, 'windowAtPoint', {x: 1, y: 2}, {found: 'yes'}, async () => client.windowAtPoint(1, 2)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badFound.message).toContain('found');

		const badFields = await expectSidecarError(
			roundTrip(harness, 'windowAtPoint', {x: 3, y: 4}, {
				found: true,
				hwnd: 'nope',
				title: 'x',
				pid: 1,
				exe: null,
			}, async () => client.windowAtPoint(3, 4)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badFields.message).toContain('hwnd/pid');

		const badExe = await expectSidecarError(
			roundTrip(harness, 'windowAtPoint', {x: 5, y: 6}, {
				found: true,
				hwnd: 1,
				title: 'x',
				pid: 1,
				exe: 7,
			}, async () => client.windowAtPoint(5, 6)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badExe.message).toContain('exe');
	});
});

// ─── perception method wrappers (M5a) ──────────────────────────────────────────

// Real C# sidecar element shape (UiaElementInfo serialisation): runtimeId is
// the raw UIA int[] — e.g. [42,1234] here, [42,2363836] live — never a scalar.
const ELEMENT = {
	runtimeId: [42, 1234],
	name: 'Save',
	controlType: 'ControlType.Button',
	localizedControlType: 'button',
	automationId: 'btnSave',
	bounds: {
		x: 100, y: 200, width: 80, height: 30,
	},
	enabled: true,
	hwnd: 4242,
};

const OCR_LINE = {
	text: 'Hello world',
	x: 1,
	y: 2,
	width: 300,
	height: 20,
	words: [{
		text: 'Hello', x: 1, y: 2, width: 100, height: 20,
	}, {
		text: 'world', x: 105, y: 2, width: 196, height: 20,
	}],
};

describe('uia.snapshot', () => {
	it('maps the exact protocol line and decodes a validated result', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.snapshot', {
			hwnd: 4242,
			maxElements: 50,
			controlTypes: ['Button', 'Edit'],
		}, {
			root: {
				hwnd: 4242, title: 'Notepad', name: 'Notepad', pid: 1234,
			},
			elements: [ELEMENT],
			count: 1,
			matched: 3,
			truncated: true,
			elapsedMs: 12,
		}, async () => client.uiaSnapshot({
			hwnd: 4242,
			maxElements: 50,
			controlTypes: ['Button', 'Edit'],
		}));
		expect(result).toEqual({elements: [ELEMENT], hwnd: 4242, truncated: true});
	});

	it('reads the window hwnd from root.hwnd (the C# shape) and falls back to a top-level hwnd', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const nested = await roundTrip(harness, 'uia.snapshot', {}, {
			root: {
				hwnd: 987_904, title: 'x', name: 'x', pid: 1,
			}, elements: [], count: 0, matched: 0, truncated: false,
		}, async () => client.uiaSnapshot());
		expect(nested).toEqual({elements: [], hwnd: 987_904, truncated: false});

		const legacy = await roundTrip(harness, 'uia.snapshot', {}, {elements: [], hwnd: 55}, async () => client.uiaSnapshot());
		expect(legacy.hwnd).toBe(55);
	});

	it('accepts the null bounds and null runtimeId the sidecar emits for off-screen / unidentifiable elements', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.snapshot', {}, {
			root: {hwnd: 7},
			elements: [{...ELEMENT, bounds: null}, {...ELEMENT, runtimeId: null}],
		}, async () => client.uiaSnapshot());
		expect(result.elements[0]?.bounds).toBeNull();
		expect(result.elements[0]?.runtimeId).toEqual([42, 1234]);
		expect(result.elements[1]?.runtimeId).toBeNull();
		expect(result.elements[1]?.bounds).toEqual(ELEMENT.bounds);
	});

	it('sends a string query as the native {nameContains} object (a bare string is silently dropped by Rpc.GetDict)', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		await roundTrip(harness, 'uia.snapshot', {query: {nameContains: 'save'}}, {root: {hwnd: 1}, elements: []}, async () => client.uiaSnapshot({query: 'save'}));
		const structured: SidecarUiaQuery = {automationId: 'btnSave', controlType: 'Button'};
		await roundTrip(harness, 'uia.snapshot', {query: structured}, {root: {hwnd: 1}, elements: []}, async () => client.uiaSnapshot({query: structured}));
	});

	it('sends only the params that were given and defaults truncated to false', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.snapshot', {maxElements: 10}, {elements: [], hwnd: 0}, async () => client.uiaSnapshot({maxElements: 10}));
		expect(result).toEqual({elements: [], hwnd: 0, truncated: false});
	});

	it('tolerates UIA-null text fields by coercing them to empty strings', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.snapshot', {}, {
			elements: [{
				...ELEMENT, name: null, localizedControlType: null, automationId: null,
			}],
			hwnd: 4242,
		}, async () => client.uiaSnapshot());
		const element = result.elements[0];
		expect(element?.name).toBe('');
		expect(element?.localizedControlType).toBe('');
		expect(element?.automationId).toBe('');
		expect(element?.controlType).toBe('ControlType.Button');
	});

	it('rejects malformed snapshot results as protocol errors', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const badElements = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: 'nope', hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badElements.message).toContain('elements');

		const badBounds = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [{...ELEMENT, bounds: {x: 0, y: 0}}], hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badBounds.message).toContain('bounds');

		const badEnabled = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [{...ELEMENT, enabled: 'yes'}], hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badEnabled.message).toContain('enabled');

		const badHwnd = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [ELEMENT], hwnd: 'x'}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badHwnd.message).toContain('hwnd');

		// runtimeId must be the sidecar's real shape: a non-empty integer array.
		// A scalar (the old wrong assumption), an empty array or a fractional /
		// non-numeric entry is a protocol error — never a silent fallback.
		const badRuntimeIdScalar = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [{...ELEMENT, runtimeId: 42}], hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badRuntimeIdScalar.message).toContain('runtimeId');

		const badRuntimeIdEmpty = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [{...ELEMENT, runtimeId: []}], hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badRuntimeIdEmpty.message).toContain('runtimeId');

		const badRuntimeIdEntry = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [{...ELEMENT, runtimeId: [42, 'x']}], hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badRuntimeIdEntry.message).toContain('integer');

		const badRuntimeIdFractional = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [{...ELEMENT, runtimeId: [42, 1.5]}], hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badRuntimeIdFractional.message).toContain('integer');

		const badTruncated = await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [ELEMENT], hwnd: 1, truncated: 'yes'}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badTruncated.message).toContain('truncated');

		await expectSidecarError(
			roundTrip(harness, 'uia.snapshot', {}, {elements: [{...ELEMENT, name: 'x'.repeat(5_000)}], hwnd: 1}, async () => client.uiaSnapshot()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
	});
});

describe('uia.waitFor', () => {
	it('maps the query/timeoutMs params and a found result', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		// Native protocol requires a query OBJECT: a bare string would be
		// dropped by Rpc.GetDict. The string shorthand means an exact name.
		const result = await roundTrip(harness, 'uia.waitFor', {query: {name: 'save'}, timeoutMs: 1_500}, {
			found: true, matchName: 'Save', hwnd: 77,
		}, async () => client.uiaWaitFor('save', 1_500));
		expect(result).toEqual({found: true, matchName: 'Save', hwnd: 77});
	});

	it('passes a structured query object through unchanged', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const structured: SidecarUiaQuery = {nameContains: 'sav', controlType: 'Button'};
		const result = await roundTrip(harness, 'uia.waitFor', {query: structured, timeoutMs: 2_000}, {
			found: true, matchName: 'Save', hwnd: 9,
		}, async () => client.uiaWaitFor(structured, 2_000));
		expect(result).toEqual({found: true, matchName: 'Save', hwnd: 9});
	});

	it('normalizes an absent matchName/hwnd to null on a not-found result', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.waitFor', {query: {name: 'zzz'}, timeoutMs: 0}, {found: false}, async () => client.uiaWaitFor('zzz', 0));
		expect(result).toEqual({found: false, matchName: null, hwnd: null});
	});

	it('rejects a malformed waitFor result as a protocol error', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const badFound = await expectSidecarError(
			roundTrip(harness, 'uia.waitFor', {query: {name: 'q'}, timeoutMs: 10}, {matchName: 'x'}, async () => client.uiaWaitFor('q', 10)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badFound.message).toContain('found');

		await expectSidecarError(
			roundTrip(harness, 'uia.waitFor', {query: {name: 'q'}, timeoutMs: 10}, {found: false, matchName: 7}, async () => client.uiaWaitFor('q', 10)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
	});

	it('deadlines the request at timeoutMs + slack so a punctual answer is never cut off', async () => {
		const {client, harness, clock} = createClient();
		const wait = client.uiaWaitFor('save', 1_000);
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the waitFor request line');

		let settled = false;
		void wait.then(() => {
			settled = true;
		}, () => {
			settled = true;
		});
		clock.advance(1_000 + UIA_WAIT_FOR_SLACK_MS - 1);
		expect(settled).toBe(false);
		clock.advance(1);
		const error = await expectSidecarError(wait, 'timeout', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('uia.waitFor');
		expect(error.message).toContain(`${1_000 + UIA_WAIT_FOR_SLACK_MS} ms`);
	});
});

describe('uia.focused', () => {
	it('maps the focused element through the exact protocol line', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.focused', {}, {element: ELEMENT}, async () => client.uiaFocused());
		expect(result).toEqual({element: ELEMENT});
	});

	it('rejects a malformed focused result as a protocol error', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const badElement = await expectSidecarError(
			roundTrip(harness, 'uia.focused', {}, {element: 42}, async () => client.uiaFocused()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badElement.message).toContain('element');

		const badRuntimeIdScalar = await expectSidecarError(
			roundTrip(harness, 'uia.focused', {}, {element: {...ELEMENT, runtimeId: 42}}, async () => client.uiaFocused()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badRuntimeIdScalar.message).toContain('runtimeId');

		const badRuntimeIdEmpty = await expectSidecarError(
			roundTrip(harness, 'uia.focused', {}, {element: {...ELEMENT, runtimeId: []}}, async () => client.uiaFocused()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badRuntimeIdEmpty.message).toContain('runtimeId');
	});
});

// ─── UIA act method wrappers (M5b) ──────────────────────────────────────────────

const RID = [42, 4242];

describe('uia.invoke', () => {
	it('maps the exact protocol line for every pattern and validates the result', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		expect(await roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'Invoke'}, {invoked: true, pattern: 'Invoke'}, async () => client.uiaInvoke(RID, 'Invoke'))).toEqual({invoked: true, pattern: 'Invoke'});
		expect(await roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'Select'}, {invoked: true, pattern: 'Select'}, async () => client.uiaInvoke(RID, 'Select'))).toEqual({invoked: true, pattern: 'Select'});
		expect(await roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'Toggle'}, {invoked: true, pattern: 'Toggle'}, async () => client.uiaInvoke(RID, 'Toggle'))).toEqual({invoked: true, pattern: 'Toggle'});
	});

	it('carries expand for ExpandCollapse in both directions', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		expect(await roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'ExpandCollapse', expand: false}, {invoked: true, pattern: 'ExpandCollapse', expand: false}, async () => client.uiaInvoke(RID, 'ExpandCollapse', {expand: false}))).toEqual({invoked: true, pattern: 'ExpandCollapse', expand: false});
		expect(await roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'ExpandCollapse', expand: true}, {invoked: true, pattern: 'ExpandCollapse', expand: true}, async () => client.uiaInvoke(RID, 'ExpandCollapse', {expand: true}))).toEqual({invoked: true, pattern: 'ExpandCollapse', expand: true});
	});

	it('passes sidecar failures through verbatim (pattern unavailable)', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const proc = harness.processes[0];
		if (proc === undefined) {
			throw new Error('no sidecar process was spawned');
		}

		const invoke = client.uiaInvoke(RID, 'Invoke');
		await until(() => proc.requests.length >= 1, 'the invoke request line');
		const request = proc.requests.at(-1);
		if (request === undefined) {
			throw new Error('the invoke request line is missing');
		}

		proc.respondError(request.id, 'PATTERN_UNAVAILABLE', 'the element does not support the Invoke pattern');
		const error = await expectSidecarError(invoke, 'remote', 'PATTERN_UNAVAILABLE');
		expect(error.message).toBe('the element does not support the Invoke pattern');
	});

	it('deadlines the act call so a hung target cannot wedge the tool', async () => {
		const {client, harness, clock} = createClient();
		const invoke = client.uiaInvoke(RID, 'Toggle');
		const first = await waitForProcess(harness, 0);
		await until(() => first.requests.length === 1, 'the invoke request line');

		let settled = false;
		void invoke.then(() => {
			settled = true;
		}, () => {
			settled = true;
		});
		clock.advance(DEFAULT_UIA_ACTION_TIMEOUT_MS - 1);
		expect(settled).toBe(false);
		clock.advance(1);
		const error = await expectSidecarError(invoke, 'timeout', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('uia.invoke');
		expect(error.message).toContain(`${DEFAULT_UIA_ACTION_TIMEOUT_MS} ms`);
	});

	it('rejects malformed invoke results as protocol errors', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const badInvoked = await expectSidecarError(
			roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'Invoke'}, {pattern: 'Invoke'}, async () => client.uiaInvoke(RID, 'Invoke')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badInvoked.message).toContain('invoked');

		const badPattern = await expectSidecarError(
			roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'Invoke'}, {invoked: true, pattern: 'Warp'}, async () => client.uiaInvoke(RID, 'Invoke')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badPattern.message).toContain('pattern');

		const badExpand = await expectSidecarError(
			roundTrip(harness, 'uia.invoke', {runtimeId: RID, pattern: 'ExpandCollapse', expand: true}, {invoked: true, pattern: 'ExpandCollapse'}, async () => client.uiaInvoke(RID, 'ExpandCollapse', {expand: true})),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badExpand.message).toContain('expand');
	});
});

describe('uia.setValue', () => {
	it('maps the exact protocol line and reports the read-back value', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.setValue', {runtimeId: RID, value: 'hello world'}, {value: 'hello world'}, async () => client.uiaSetValue(RID, 'hello world'));
		expect(result).toEqual({value: 'hello world'});
	});

	it('passes sidecar failures through verbatim (element not found)', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const proc = harness.processes[0];
		if (proc === undefined) {
			throw new Error('no sidecar process was spawned');
		}

		const setValue = client.uiaSetValue(RID, 'typed');
		await until(() => proc.requests.length >= 1, 'the setValue request line');
		const request = proc.requests.at(-1);
		if (request === undefined) {
			throw new Error('the setValue request line is missing');
		}

		proc.respondError(request.id, 'ELEMENT_NOT_FOUND', 'no live element with runtime id 42,4242 (the window may have closed or rebuilt)');
		const error = await expectSidecarError(setValue, 'remote', 'ELEMENT_NOT_FOUND');
		expect(error.message).toContain('42,4242');
	});

	it('rejects malformed setValue results as protocol errors', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const badValue = await expectSidecarError(
			roundTrip(harness, 'uia.setValue', {runtimeId: RID, value: 'x'}, {value: 7}, async () => client.uiaSetValue(RID, 'x')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badValue.message).toContain('value');

		await expectSidecarError(
			roundTrip(harness, 'uia.setValue', {runtimeId: RID, value: 'x'}, {value: 'x'.repeat(5_000)}, async () => client.uiaSetValue(RID, 'x')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
	});
});

describe('uia.getProperty', () => {
	it('maps the exact protocol line and decodes every property type', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'name'}, {property: 'name', value: 'Save'}, async () => client.uiaGetProperty(RID, 'name'))).toEqual({property: 'name', value: 'Save'});
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'automationId'}, {property: 'automationId', value: 'btnSave'}, async () => client.uiaGetProperty(RID, 'automationId'))).toEqual({property: 'automationId', value: 'btnSave'});
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'controlType'}, {property: 'controlType', value: 'Button'}, async () => client.uiaGetProperty(RID, 'controlType'))).toEqual({property: 'controlType', value: 'Button'});
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'enabled'}, {property: 'enabled', value: true}, async () => client.uiaGetProperty(RID, 'enabled'))).toEqual({property: 'enabled', value: true});
		const bounds = {
			x: 1, y: 2, width: 3, height: 4,
		};
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'bounds'}, {property: 'bounds', value: bounds}, async () => client.uiaGetProperty(RID, 'bounds'))).toEqual({property: 'bounds', value: bounds});
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'bounds'}, {property: 'bounds', value: null}, async () => client.uiaGetProperty(RID, 'bounds'))).toEqual({property: 'bounds', value: null});
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'value'}, {property: 'value', value: ''}, async () => client.uiaGetProperty(RID, 'value'))).toEqual({property: 'value', value: ''});
		expect(await roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'value'}, {property: 'value', value: null}, async () => client.uiaGetProperty(RID, 'value'))).toEqual({property: 'value', value: null});
	});

	it('rejects a result that does not echo the requested property', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const mismatch = await expectSidecarError(
			roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'enabled'}, {property: 'name', value: 'Save'}, async () => client.uiaGetProperty(RID, 'enabled')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(mismatch.message).toContain('enabled');
	});

	it('rejects malformed values per property as protocol errors', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const badName = await expectSidecarError(
			roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'name'}, {property: 'name', value: 7}, async () => client.uiaGetProperty(RID, 'name')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badName.message).toContain('name');

		const badValue = await expectSidecarError(
			roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'value'}, {property: 'value', value: 7}, async () => client.uiaGetProperty(RID, 'value')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badValue.message).toContain('value');

		const badEnabled = await expectSidecarError(
			roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'enabled'}, {property: 'enabled', value: 'yes'}, async () => client.uiaGetProperty(RID, 'enabled')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badEnabled.message).toContain('enabled');

		const badBounds = await expectSidecarError(
			roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'bounds'}, {property: 'bounds', value: {x: 0, y: 0}}, async () => client.uiaGetProperty(RID, 'bounds')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badBounds.message).toContain('bounds');

		await expectSidecarError(
			roundTrip(harness, 'uia.getProperty', {runtimeId: RID, property: 'name'}, {property: 'name', value: 'x'.repeat(5_000)}, async () => client.uiaGetProperty(RID, 'name')),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
	});
});

describe('uia.focus', () => {
	it('maps the exact protocol line and echoes the focused runtime id', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.focus', {runtimeId: RID}, {runtimeId: RID}, async () => client.uiaFocus(RID));
		expect(result).toEqual({runtimeId: RID});
	});

	it('rejects malformed focus results as protocol errors', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const missing = await expectSidecarError(
			roundTrip(harness, 'uia.focus', {runtimeId: RID}, {}, async () => client.uiaFocus(RID)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(missing.message).toContain('runtimeId');

		await expectSidecarError(
			roundTrip(harness, 'uia.focus', {runtimeId: RID}, {runtimeId: '42'}, async () => client.uiaFocus(RID)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);

		await expectSidecarError(
			roundTrip(harness, 'uia.focus', {runtimeId: RID}, {runtimeId: []}, async () => client.uiaFocus(RID)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);

		const badEntry = await expectSidecarError(
			roundTrip(harness, 'uia.focus', {runtimeId: RID}, {runtimeId: [42, 'x']}, async () => client.uiaFocus(RID)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badEntry.message).toContain('integer');
	});
});

describe('ocr.recognize', () => {
	it('carries the PNG as pngBase64 and maps the validated result', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const pngBase64 = Buffer.from('PNGDATA').toString('base64');
		const result = await roundTrip(harness, 'ocr.recognize', {pngBase64}, {
			text: 'Hello world',
			language_used: 'en-US',
			available_languages: ['en-US', 'tr-TR'],
			lines: [OCR_LINE],
		}, async () => client.ocrRecognize(pngBase64));
		expect(result.text).toBe('Hello world');
		expect(result.language_used).toBe('en-US');
		expect(result.available_languages).toEqual(['en-US', 'tr-TR']);
		expect(result.lines).toEqual([OCR_LINE]);
	});

	it('passes a non-empty language through and omits an empty one', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const pngBase64 = Buffer.from('PNGDATA').toString('base64');
		await roundTrip(harness, 'ocr.recognize', {pngBase64, language: 'tr-TR'}, {
			text: 'selam',
			language_used: 'tr-TR',
			available_languages: [],
			lines: [],
		}, async () => client.ocrRecognize(pngBase64, 'tr-TR'));

		await roundTrip(harness, 'ocr.recognize', {pngBase64}, {
			text: 'hi',
			language_used: 'en-US',
			available_languages: [],
			lines: [],
		}, async () => client.ocrRecognize(pngBase64, ''));
	});

	it('rejects malformed OCR results as protocol errors', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const pngBase64 = Buffer.from('PNGDATA').toString('base64');
		const badText = await expectSidecarError(
			roundTrip(harness, 'ocr.recognize', {pngBase64}, {lines: []}, async () => client.ocrRecognize(pngBase64)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badText.message).toContain('text');

		const badLines = await expectSidecarError(
			roundTrip(harness, 'ocr.recognize', {pngBase64}, {text: 'x', lines: 'no'}, async () => client.ocrRecognize(pngBase64)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badLines.message).toContain('lines');

		const badLineBox = await expectSidecarError(
			roundTrip(harness, 'ocr.recognize', {pngBase64}, {
				text: 'x', lines: [{
					text: 'x', x: 0, y: 0, width: 0, height: 'h', words: [],
				}],
			}, async () => client.ocrRecognize(pngBase64)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badLineBox.message).toContain('box');

		const badWords = await expectSidecarError(
			roundTrip(harness, 'ocr.recognize', {pngBase64}, {
				text: 'x', lines: [{
					text: 'x', x: 0, y: 0, width: 0, height: 0, words: 'no',
				}],
			}, async () => client.ocrRecognize(pngBase64)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badWords.message).toContain('words');

		const badWord = await expectSidecarError(
			roundTrip(harness, 'ocr.recognize', {pngBase64}, {
				text: 'x', lines: [{
					text: 'x', x: 0, y: 0, width: 0, height: 0, words: [{
						text: 'x', x: 'a', y: 0, width: 0, height: 0,
					}],
				}],
			}, async () => client.ocrRecognize(pngBase64)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badWord.message).toContain('word');

		const badLanguages = await expectSidecarError(
			roundTrip(harness, 'ocr.recognize', {pngBase64}, {text: 'x', lines: [], available_languages: 'en-US'}, async () => client.ocrRecognize(pngBase64)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badLanguages.message).toContain('available_languages');

		const badLanguageUsed = await expectSidecarError(
			roundTrip(harness, 'ocr.recognize', {pngBase64}, {text: 'x', lines: [], language_used: 7}, async () => client.ocrRecognize(pngBase64)),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(badLanguageUsed.message).toContain('language_used');
	});
});

describe('input wire shapes (Input.cs / Hotkey.cs are the contract)', () => {
	/** Answer the next `count` request lines (after `before`) with `{}` and return them. */
	async function collectRequests(harness: FakeSpawnHarness, before: number, count: number): Promise<ParsedRequest[]> {
		const proc = harness.processes[0]!;
		const seen: ParsedRequest[] = [];
		for (let index = 0; index < count; index += 1) {
			// eslint-disable-next-line no-await-in-loop
			await until(() => proc.requests.length === before + index + 1, `request line ${index + 1}`);
			const request = proc.requests[before + index]!;
			seen.push(request);
			proc.respond(request.id, {});
		}

		return seen;
	}

	it('maps scroll directions onto the dx/dy wheel deltas (120 per notch, dy>0 scrolls up, dx>0 right)', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		await roundTrip(harness, 'scroll', {dx: 0, dy: 240}, {}, async () => client.scroll('up', 2));
		await roundTrip(harness, 'scroll', {dx: 0, dy: -120}, {}, async () => client.scroll('down', 1));
		await roundTrip(harness, 'scroll', {dx: 360, dy: 0}, {}, async () => client.scroll('right', 3));
		await roundTrip(harness, 'scroll', {dx: -120, dy: 0}, {}, async () => client.scroll('left', 1));
	});

	it('sends a single key as one press request', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		await roundTrip(harness, 'key', {key: 's', action: 'press'}, {}, async () => client.pressKey(['s']));
	});

	it('sends a chord as down(modifiers) -> press(last) -> up(modifiers reversed)', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const proc = harness.processes[0]!;
		const before = proc.requests.length;
		const done = client.pressKey(['ctrl', 'shift', 's']);
		const seen = await collectRequests(harness, before, 5);
		await done;
		expect(seen.map((request) => [request.method, request.params])).toEqual([
			['key', {key: 'ctrl', action: 'down'}],
			['key', {key: 'shift', action: 'down'}],
			['key', {key: 's', action: 'press'}],
			['key', {key: 'shift', action: 'up'}],
			['key', {key: 'ctrl', action: 'up'}],
		]);
	});

	it('releases already-held modifiers when a later chord step fails', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const proc = harness.processes[0]!;
		const before = proc.requests.length;
		const failure = client.pressKey(['ctrl', 'nosuchkey']).then(() => 'resolved', (error: unknown) => error);
		await until(() => proc.requests.length === before + 1, 'ctrl down');
		proc.respond(proc.requests[before]!.id, {});
		await until(() => proc.requests.length === before + 2, 'nosuchkey press');
		proc.respondError(proc.requests[before + 1]!.id, 'INVALID_PARAMS', 'unknown key "nosuchkey"');
		await until(() => proc.requests.length === before + 3, 'ctrl release');
		expect(proc.requests[before + 2]).toMatchObject({method: 'key', params: {key: 'ctrl', action: 'up'}});
		proc.respond(proc.requests[before + 2]!.id, {});
		expect(await failure).toBeInstanceOf(SidecarError);
	});

	it('rejects an empty key list before touching the sidecar', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const proc = harness.processes[0]!;
		const before = proc.requests.length;
		await expect(client.pressKey([])).rejects.toThrow(/at least one key/u);
		expect(proc.requests).toHaveLength(before);
	});

	it('splits an xdotool-style hotkey string into {modifiers, key}', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		await roundTrip(harness, 'hotkey.register', {modifiers: 'ctrl+alt', key: 'q'}, {id: 3}, async () => client.registerHotkey('Ctrl+Alt+Q'));
		await roundTrip(harness, 'hotkey.register', {modifiers: '', key: 'f9'}, {id: 4}, async () => client.registerHotkey('f9'));
		await expect(client.registerHotkey('')).rejects.toThrow(/key/u);
	});
});

describe('windows.* wire shapes', () => {
	it('maps the C# {hwnd,title,pid,exe} record, tolerating a null exe', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const list = await roundTrip(harness, 'windows.list', {}, [
			{
				hwnd: 988_208, title: 'paste.txt - Comet', pid: 17_300, exe: 'C:\\Program Files\\Perplexity\\Comet\\Application\\comet.exe',
			},
			{
				hwnd: 12, title: 'Elevated', pid: 4, exe: null,
			},
		], async () => client.listWindows());
		expect(list).toEqual([
			{
				id: 988_208, title: 'paste.txt - Comet', pid: 17_300, exe: 'C:\\Program Files\\Perplexity\\Comet\\Application\\comet.exe', process: 'comet.exe',
			},
			{id: 12, title: 'Elevated', pid: 4},
		]);
	});

	it('registerHotkey rejects modifier-only / trailing-plus specs instead of registering a bare modifier', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		for (const spec of ['ctrl+', 'ctrl+alt++', 'alt', 'shift+ctrl']) {
			// eslint-disable-next-line no-await-in-loop
			await expect(client.registerHotkey(spec), spec).rejects.toMatchObject({code: 'INVALID_PARAMS'});
		}
	});

	it('scroll rejects non-positive / non-finite amounts and never rounds a positive one to zero', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		await expect(client.scroll('down', -3)).rejects.toMatchObject({code: 'INVALID_PARAMS'});
		await expect(client.scroll('down', Number.NaN)).rejects.toMatchObject({code: 'INVALID_PARAMS'});
		await roundTrip(harness, 'scroll', {dx: 0, dy: -120}, {}, async () => client.scroll('down', 0.4));
	});

	it('rejects a record without a numeric hwnd as a protocol error', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const error = await expectSidecarError(
			roundTrip(harness, 'windows.list', {}, [{id: 1, title: 'old shape'}], async () => client.listWindows()),
			'protocol',
			'BACKEND_UNAVAILABLE',
		);
		expect(error.message).toContain('hwnd');
	});
});

describe('uia.waitFor deadlines', () => {
	it('keeps the host deadline strictly above the native join grace (2000 ms) so found:false always wins the race', () => {
		expect(UIA_WAIT_FOR_SLACK_MS).toBeGreaterThan(2_000);
	});

	it('forwards an optional hwnd so the native wait is scoped to one window', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		await roundTrip(harness, 'uia.waitFor', {query: {nameContains: 'x'}, timeoutMs: 100, hwnd: 987_904}, {found: false, matchName: null, hwnd: null}, async () => client.uiaWaitFor({nameContains: 'x'}, 100, {hwnd: 987_904}));
	});
});

describe('uia.focused nothing-focused answer', () => {
	it('maps {found:false, element:null} to a null element instead of a protocol error', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.focused', {}, {found: false, element: null}, async () => client.uiaFocused());
		expect(result).toEqual({element: null});
	});
});

describe('real sidecar output replay (captured from native/win-sidecar/sidecar.exe)', () => {
	// Verbatim shapes captured from the built sidecar: nested root.hwnd, a
	// null-bounds pane, runtimeId arrays of varying length, a hwnd-0 focused element.
	const REAL_SNAPSHOT = {
		root: {
			hwnd: 987_904, title: 'Untitled - Notepad', name: 'Untitled - Notepad', pid: 4508,
		},
		elements: [
			{
				runtimeId: [42, 987_904], name: 'Untitled - Notepad', controlType: 'Window', localizedControlType: 'window', automationId: '', bounds: {
					x: -8, y: -8, width: 1936, height: 1048,
				}, enabled: true, hwnd: 987_904,
			},
			{
				runtimeId: [42, 3_215_760], name: '', controlType: 'Pane', localizedControlType: 'pane', automationId: '', bounds: null, enabled: true, hwnd: 3_215_760,
			},
		],
		count: 2,
		matched: 10,
		truncated: true,
		elapsedMs: 96,
	};

	it('decodes a real uia.snapshot result', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.snapshot', {hwnd: 987_904, maxElements: 5}, REAL_SNAPSHOT, async () => client.uiaSnapshot({hwnd: 987_904, maxElements: 5}));
		expect(result.hwnd).toBe(987_904);
		expect(result.truncated).toBe(true);
		expect(result.elements).toHaveLength(2);
		expect(result.elements[1]?.bounds).toBeNull();
	});

	it('decodes a real not-found uia.waitFor result', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const result = await roundTrip(harness, 'uia.waitFor', {query: {nameContains: 'zzz'}, timeoutMs: 1_500}, {found: false, matchName: null, hwnd: null}, async () => client.uiaWaitFor({nameContains: 'zzz'}, 1_500));
		expect(result).toEqual({found: false, matchName: null, hwnd: null});
	});

	it('decodes a real uia.focused result for a hwnd-less terminal text element', async () => {
		const {client, harness} = createClient();
		await primeClient(harness, client);
		const real = {
			found: true,
			element: {
				runtimeId: [42, 6_558_326, 4, 2], name: 'Windows PowerShell', controlType: 'Text', localizedControlType: 'terminal', automationId: '', bounds: {
					x: 0, y: 31, width: 1920, height: 1001,
				}, enabled: true, hwnd: 0,
			},
		};
		const result = await roundTrip(harness, 'uia.focused', {}, real, async () => client.uiaFocused());
		expect(result.element?.runtimeId).toEqual([42, 6_558_326, 4, 2]);
	});
});
