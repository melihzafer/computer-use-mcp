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
	KILL_SETTLE_TIMEOUT_MS,
	MAX_RESPAWNS_PER_WINDOW,
	SIDECAR_PATH_ENV_VAR,
	SIDECAR_SHA256_ENV_VAR,
	SidecarClient,
	SidecarError,
	type SidecarEventLine,
	type SidecarFailureKind,
	type SidecarSpawn,
	type SidecarSpawnOptions,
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
		await roundTrip(harness, 'scroll', {direction: 'down', amount: 3}, {}, async () => client.scroll('down', 3));
		await roundTrip(harness, 'type', {text: 'ğüşiöç 🚀'}, {}, async () => client.typeText('ğüşiöç 🚀'));
		await roundTrip(harness, 'key', {keys: ['ctrl', 's']}, {}, async () => client.pressKey(['ctrl', 's']));

		const window = {id: 4242, title: 'Notepad', process: 'notepad.exe'};
		expect(await roundTrip(harness, 'windows.list', {}, [window], async () => client.listWindows())).toEqual([window]);
		await roundTrip(harness, 'windows.focus', {id: 4242}, {}, async () => client.focusWindow(4242));
		await roundTrip(harness, 'windows.close', {id: 4242}, {}, async () => client.closeWindow(4242));
		expect(await roundTrip(harness, 'hotkey.register', {keys: 'ctrl+alt+q'}, {id: 9}, async () => client.registerHotkey('ctrl+alt+q'))).toEqual({id: 9});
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
