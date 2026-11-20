/**
 * Unit tests for the deep OCR client (chrome Screen AI via clv-locro).
 *
 * Everything runs against a fake child process (`EventEmitter` plus
 * `PassThrough` streams) and a manual clock — no real subprocesses, no real
 * timers, Windows-only behaviour tested on any host. The exact JSONL wire
 * format, the capabilities cache, deadlines, the crash/respawn watchdog and
 * the "stdout carries only protocol lines" tolerance are pinned here.
 */
import {describe, expect, it} from 'vitest';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {
	DEFAULT_SERVER_SCRIPT,
	DEEP_INIT_TIMEOUT_MS,
	DEEP_OCR_TIMEOUT_MS,
	DeepOcrClient,
	DeepOcrError,
	MAX_RESPAWNS_PER_WINDOW,
	PYTHON_ENV_VAR,
	resolvePythonCommand,
	type DeepOcrProcess,
	type DeepOcrSpawn,
	type DeepOcrSpawnOptions,
} from './deepOcrClient.js';
import type {DeepCapabilities, DeepOcrFailureKind} from './types.js';

type ParsedRequest = {id: number; method: string; params: unknown};

type SpawnCall = {
	command: string;
	argv: readonly string[];
	options: DeepOcrSpawnOptions;
};

/**
 * Minimal child-process fake: `EventEmitter` for lifecycle events plus
 * `PassThrough` streams for stdio, mirroring what `child_process.spawn`
 * provides with `stdio: 'pipe'`. Records every raw stdin line verbatim.
 */
class FakeDeepProcess extends EventEmitter implements DeepOcrProcess {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	killed = false;
	/** Raw request lines the client wrote to stdin, verbatim. */
	readonly rawLines: string[] = [];
	/** The same lines, parsed. */
	readonly requests: ParsedRequest[] = [];

	get pid(): number {
		return 4321;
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
					this.rawLines.push(line);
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

	/** Answer a request id with a framed server failure. */
	respondError(id: number, code: string, message: string): void {
		this.stdout.write(`${JSON.stringify({id, ok: false, error: {code, message}})}\n`);
	}

	/** Write raw junk onto stdout (native chatter / broken framing). */
	writeStdoutJunk(text: string): void {
		this.stdout.write(text);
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
	spawn: DeepOcrSpawn;
	processes: FakeDeepProcess[];
	calls: SpawnCall[];
};

function createFakeSpawn(): FakeSpawnHarness {
	const processes: FakeDeepProcess[] = [];
	const calls: SpawnCall[] = [];
	const fakeSpawn: DeepOcrSpawn = (command, argv, options) => {
		expect(options).toEqual({windowsHide: true, stdio: 'pipe'});
		calls.push({command, argv, options});
		const proc = new FakeDeepProcess();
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

async function waitForProcess(harness: FakeSpawnHarness, index: number): Promise<FakeDeepProcess> {
	await until(() => harness.processes.length > index, `deep server process ${index} to spawn`);
	const proc = harness.processes[index];
	if (proc === undefined) {
		throw new Error(`deep server process ${index} missing`);
	}

	return proc;
}

async function expectDeepError(promise: Promise<unknown>, kind: DeepOcrFailureKind, code: string): Promise<DeepOcrError> {
	const error = await promise.then(
		() => {
			throw new Error('expected the request to reject');
		},
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(DeepOcrError);
	const deepError = error as DeepOcrError;
	expect(deepError.kind).toBe(kind);
	expect(deepError.code).toBe(code);
	return deepError;
}

function createClient(overrides: {
	env?: Record<string, string | undefined>;
	platform?: NodeJS.Platform;
	fileExists?: (path: string) => Promise<boolean>;
} = {}): {client: DeepOcrClient; harness: FakeSpawnHarness; clock: ManualClock} {
	const harness = createFakeSpawn();
	const clock = new ManualClock();
	const client = new DeepOcrClient({
		env: {...(overrides.env ?? {})},
		platform: overrides.platform ?? 'win32',
		spawn: harness.spawn,
		clock,
		fileExists: overrides.fileExists ?? (async () => true),
	});
	return {client, harness, clock};
}

const CAPS_OK: DeepCapabilities = {
	available: true,
	python: '3.14.3',
	locro_version: '0.1.0',
	screen_ai_dll: 'C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data\\screen_ai\\140.0\\chrome_screen_ai.dll',
	max_image_dimension: 2048,
};

// ─── interpreter resolution ──────────────────────────────────────────────────

describe('resolvePythonCommand', () => {
	it('defaults to the py launcher on win32 (bare python is often an old Store shim)', () => {
		expect(resolvePythonCommand({}, 'win32')).toBe('py');
	});

	it('defaults to python3 on non-win32 hosts', () => {
		expect(resolvePythonCommand({}, 'linux')).toBe('python3');
	});

	it('honors COMPUTER_USE_PYTHON verbatim (e.g. a .venv-ocr interpreter)', () => {
		expect(resolvePythonCommand({[PYTHON_ENV_VAR]: 'D:\\proj\\.venv-ocr\\Scripts\\python.exe'}, 'win32'))
			.toBe('D:\\proj\\.venv-ocr\\Scripts\\python.exe');
	});

	it('trims and ignores an empty COMPUTER_USE_PYTHON override', () => {
		expect(resolvePythonCommand({[PYTHON_ENV_VAR]: '   '}, 'win32')).toBe('py');
	});
});

// ─── spawn behaviour ──────────────────────────────────────────────────────────

describe('DeepOcrClient spawn behaviour', () => {
	it('never spawns at construction; the first request spawns py with the packaged server script', async () => {
		const {client, harness} = createClient();
		expect(harness.calls.length).toBe(0);

		const pending = client.capabilities();
		await waitForProcess(harness, 0);
		expect(harness.calls.length).toBe(1);
		expect(harness.calls[0]!.command).toBe('py');
		expect(harness.calls[0]!.argv.length).toBe(1);
		expect(harness.calls[0]!.argv[0]!.replaceAll('\\', '/')).toMatch(new RegExp(`${DEFAULT_SERVER_SCRIPT.replaceAll('/', '\\/')}$`));

		harness.processes[0]!.respond(1, CAPS_OK);
		await expect(pending).resolves.toEqual(CAPS_OK);
	});

	it('uses COMPUTER_USE_PYTHON as the command', async () => {
		const {client, harness} = createClient({env: {[PYTHON_ENV_VAR]: 'D:\\proj\\.venv-ocr\\Scripts\\python.exe'}});
		const pending = client.capabilities();
		await waitForProcess(harness, 0);
		expect(harness.calls[0]!.command).toBe('D:\\proj\\.venv-ocr\\Scripts\\python.exe');
		harness.processes[0]!.respond(1, CAPS_OK);
		await pending;
	});

	it('refuses to spawn on non-win32 with PLATFORM_UNSUPPORTED', async () => {
		const {client, harness} = createClient({platform: 'linux'});
		await expectDeepError(client.capabilities(), 'platform', 'PLATFORM_UNSUPPORTED');
		expect(harness.calls.length).toBe(0);
	});

	it('refuses to spawn when the packaged script is missing', async () => {
		const {client, harness} = createClient({fileExists: async () => false});
		const error = await expectDeepError(client.capabilities(), 'spawn', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('scripts');
		expect(harness.calls.length).toBe(0);
	});

	it('reports a child_process error (ENOENT) as a typed spawn failure without respawning', async () => {
		const {client, harness} = createClient();
		const pending = client.capabilities();
		const proc = await waitForProcess(harness, 0);
		proc.failToSpawn(new Error('spawn py ENOENT'));
		const error = await expectDeepError(pending, 'spawn', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('COMPUTER_USE_PYTHON');
		await settle();
		expect(harness.calls.length).toBe(1);
	});
});

// ─── exact JSONL wire format ─────────────────────────────────────────────────

describe('DeepOcrClient wire format', () => {
	it('writes exactly the protocol lines the Python server parses', async () => {
		const {client, harness} = createClient();
		const caps = client.capabilities();
		const proc = await waitForProcess(harness, 0);
		await until(() => proc.rawLines.length > 0, 'the capabilities line');
		expect(proc.rawLines[0]).toBe('{"id":1,"method":"capabilities","params":{}}');
		proc.respond(1, CAPS_OK);
		await caps;

		const ocr = client.ocr('AAA');
		await until(() => proc.rawLines.length > 1, 'the first ocr line');
		expect(proc.rawLines[1]).toBe('{"id":2,"method":"ocr","params":{"png_base64":"AAA"}}');
		expect(proc.requests[1]!.params).toEqual({png_base64: 'AAA'});
		proc.respond(2, {text: '', language_used: null, lines: []});
		await ocr;

		const tagged = client.ocr('AAA', 'tr-TR');
		await until(() => proc.rawLines.length > 2, 'the second ocr line');
		expect(proc.rawLines[2]).toBe('{"id":3,"method":"ocr","params":{"png_base64":"AAA","language":"tr-TR"}}');
		proc.respond(3, {text: '', language_used: null, lines: []});
		await tagged;
	});

	it('omits a blank or whitespace-only language instead of sending it', async () => {
		const {client, harness} = createClient();
		const pending = client.ocr('BBB', '   ');
		const proc = await waitForProcess(harness, 0);
		await until(() => proc.requests.length > 0, 'the ocr line');
		expect(proc.requests[0]!.params).toEqual({png_base64: 'BBB'});
		proc.respond(1, {text: '', language_used: null, lines: []});
		await pending;
	});
});

// ─── capabilities ─────────────────────────────────────────────────────────────

describe('DeepOcrClient.capabilities', () => {
	it('maps and types a healthy capability report', async () => {
		const {client, harness} = createClient();
		const pending = client.capabilities();
		const proc = await waitForProcess(harness, 0);
		proc.respond(1, {...CAPS_OK, python_version_info: [3, 14, 3]});
		const caps = await pending;
		expect(caps.available).toBe(true);
		expect(caps.python).toBe('3.14.3');
		expect(caps.locro_version).toBe('0.1.0');
		expect(caps.max_image_dimension).toBe(2048);
		expect(caps.python_version_info).toEqual([3, 14, 3]);
	});

	it('an unavailable stack is an ANSWER (available:false), not an error', async () => {
		const {client, harness} = createClient();
		const pending = client.capabilities();
		const proc = await waitForProcess(harness, 0);
		proc.respond(1, {
			available: false,
			python: '3.10.11',
			python_version_info: [3, 10, 11],
			locro_version: null,
			screen_ai_dll: null,
			max_image_dimension: null,
			reason: 'PYTHON_TOO_OLD',
			message: 'Python 3.10.11 is too old: clv-locro requires 3.12+.',
		});
		const caps = await pending;
		expect(caps.available).toBe(false);
		expect(caps.python).toBe('3.10.11');
		expect(caps.reason).toBe('PYTHON_TOO_OLD');
	});

	it('caches capabilities for the lifetime of the child; force refetches', async () => {
		const {client, harness} = createClient();
		const first = client.capabilities();
		const proc = await waitForProcess(harness, 0);
		proc.respond(1, CAPS_OK);
		await first;

		// Cached: no new request line.
		const second = await client.capabilities();
		expect(second).toEqual(CAPS_OK);
		expect(proc.requests.length).toBe(1);

		const forced = client.capabilities({force: true});
		await until(() => proc.requests.length > 1, 'the forced capabilities line');
		proc.respond(2, CAPS_OK);
		await forced;
		expect(proc.requests.length).toBe(2);
	});

	it('rejects a malformed capability report with a protocol error', async () => {
		const {client, harness} = createClient();
		const pending = client.capabilities();
		const proc = await waitForProcess(harness, 0);
		proc.respond(1, {available: true});
		await expectDeepError(pending, 'protocol', 'BACKEND_UNAVAILABLE');
	});
});

// ─── ocr result mapping ───────────────────────────────────────────────────────

describe('DeepOcrClient.ocr', () => {
	it('maps a full result: lines, words, confidences, page/orig metadata', async () => {
		const {client, harness} = createClient();
		const pending = client.ocr('PNG');
		const proc = await waitForProcess(harness, 0);
		proc.respond(1, {
			text: 'Hello 42',
			language_used: null,
			lines: [{
				text: 'Hello 42',
				x: 960,
				y: 639,
				width: 1500,
				height: 120,
				confidence: 0.85,
				words: [
					{
						text: 'Hello', x: 960, y: 639, width: 720, height: 120, confidence: 0.9,
					},
					{
						text: '42', x: 1680, y: 639, width: 780, height: 120, confidence: 0.8,
					},
				],
			}],
			page_width: 2048,
			page_height: 1280,
			orig_width: 3840,
			orig_height: 2400,
		});
		const result = await pending;
		expect(result.text).toBe('Hello 42');
		expect(result.language_used).toBeNull();
		expect(result.lines.length).toBe(1);
		expect(result.lines[0]).toEqual({
			text: 'Hello 42',
			x: 960,
			y: 639,
			width: 1500,
			height: 120,
			confidence: 0.85,
			words: [
				{
					text: 'Hello', x: 960, y: 639, width: 720, height: 120, confidence: 0.9,
				},
				{
					text: '42', x: 1680, y: 639, width: 780, height: 120, confidence: 0.8,
				},
			],
		});
		expect(result.page_width).toBe(2048);
		expect(result.page_height).toBe(1280);
		expect(result.orig_width).toBe(3840);
		expect(result.orig_height).toBe(2400);
	});

	it('rejects malformed results with protocol errors', async () => {
		const cases: unknown[] = [
			{language_used: null, lines: []}, // no text
			{text: 'x'}, // no lines
			{text: 'x', lines: {}}, // lines not an array
			{
				text: 'x', lines: [{
					text: 'x', y: 0, width: 0, height: 0, words: [],
				}],
			}, // line x missing
			{
				text: 'x', lines: [{
					text: 'x', x: 0, y: 0, width: 0, height: 0, confidence: 'high', words: [],
				}],
			},
			{
				text: 'x', lines: [{
					text: 'x', x: 0, y: 0, width: 0, height: 0, words: [{text: 'w'}],
				}],
			},
		];

		for (const [index, payload] of cases.entries()) {
			const {client, harness} = createClient();
			const pending = client.ocr('PNG');
			// eslint-disable-next-line no-await-in-loop -- her vaka izole client ile sırayla
			const proc = await waitForProcess(harness, 0);
			proc.respond(1, payload);
			// eslint-disable-next-line no-await-in-loop
			await expectDeepError(pending, 'protocol', 'BACKEND_UNAVAILABLE').then(
				(error) => error,
				(error: unknown) => {
					throw new Error(`case ${index} rejected unexpectedly: ${String(error)}`);
				},
			);
		}
	});
});

// ─── remote error kinds ───────────────────────────────────────────────────────

describe('DeepOcrClient remote error mapping', () => {
	it('unavailable codes (PYTHON_TOO_OLD, LOCRO_MISSING, SCREEN_AI_MISSING, OCR_INIT_FAILED) map to the unavailable kind', async () => {
		for (const code of ['PYTHON_TOO_OLD', 'LOCRO_MISSING', 'SCREEN_AI_MISSING', 'OCR_INIT_FAILED']) {
			const {client, harness} = createClient();
			const pending = client.ocr('PNG');
			// eslint-disable-next-line no-await-in-loop -- her kod izole client ile sırayla
			const proc = await waitForProcess(harness, 0);
			proc.respondError(1, code, 'stack missing');
			// eslint-disable-next-line no-await-in-loop
			const error = await expectDeepError(pending, 'unavailable', code);
			expect(error.message).toBe('stack missing');
		}
	});

	it('data codes (OCR_FAILED, INVALID_PARAMS, anything unknown) map to the remote-data kind', async () => {
		for (const code of ['OCR_FAILED', 'INVALID_PARAMS', 'SOMETHING_ELSE']) {
			const {client, harness} = createClient();
			const pending = client.ocr('PNG');
			// eslint-disable-next-line no-await-in-loop
			const proc = await waitForProcess(harness, 0);
			proc.respondError(1, code, 'bad data');
			// eslint-disable-next-line no-await-in-loop
			await expectDeepError(pending, 'remote-data', code);
		}
	});

	it('ok:false without a well-formed error object is a protocol error', async () => {
		const {client, harness} = createClient();
		const pending = client.ocr('PNG');
		const proc = await waitForProcess(harness, 0);
		proc.stdout.write('{"id":1,"ok":false}\n');
		await expectDeepError(pending, 'protocol', 'BACKEND_UNAVAILABLE');
	});
});

// ─── deadlines ────────────────────────────────────────────────────────────────

describe('DeepOcrClient deadlines', () => {
	it('capabilities times out after the init budget (Screen AI DLL + model load)', async () => {
		const {client, harness, clock} = createClient();
		const pending = client.capabilities();
		await waitForProcess(harness, 0);
		await settle();
		clock.advance(DEEP_INIT_TIMEOUT_MS);
		const error = await expectDeepError(pending, 'timeout', 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('capabilities');
	});

	it('ocr times out after its own budget', async () => {
		const {client, harness, clock} = createClient();
		const pending = client.ocr('PNG');
		await waitForProcess(harness, 0);
		await settle();
		clock.advance(DEEP_OCR_TIMEOUT_MS);
		await expectDeepError(pending, 'timeout', 'BACKEND_UNAVAILABLE');
	});

	it('a timed-out child is killed and the next request is served by a fresh process', async () => {
		const {client, harness, clock} = createClient();
		const hung = client.ocr('PNG');
		const first = await waitForProcess(harness, 0);
		await settle();
		clock.advance(DEEP_OCR_TIMEOUT_MS);
		await expectDeepError(hung, 'timeout', 'BACKEND_UNAVAILABLE');

		// Timeout kills the hung child; the watchdog respawns it.
		await settle();
		const secondProc = await waitForProcess(harness, 1);
		expect(secondProc).not.toBe(first);

		const next = client.ocr('PNG2');
		await until(() => secondProc.requests.length > 0, 'the retried ocr line');
		expect(secondProc.requests[0]!.params).toEqual({png_base64: 'PNG2'});
		secondProc.respond(2, {text: 'ok', language_used: null, lines: []});
		await expect(next).resolves.toMatchObject({text: 'ok'});
	});

	it('a late response after a timeout is dropped, never misrouted', async () => {
		const {client, harness, clock} = createClient();
		const timedOut = client.ocr('PNG');
		const dead = await waitForProcess(harness, 0);
		await settle();
		clock.advance(DEEP_OCR_TIMEOUT_MS);
		await expectDeepError(timedOut, 'timeout', 'BACKEND_UNAVAILABLE');

		// The timed-out child was killed; the watchdog respawned a fresh one.
		const respawned = await waitForProcess(harness, 1);

		// The dead child finally answers the timed-out request id: nobody is
		// listening anymore, the line is dropped without a crash.
		dead.respond(1, {text: 'late', language_used: null, lines: []});
		await settle();

		// A fresh request correlates on the fresh process, on its own id.
		const next = client.ocr('PNG');
		await until(() => respawned.requests.length > 0, 'the fresh ocr line');
		const freshId = respawned.requests[0]!.id;
		respawned.respond(freshId, {text: 'fresh', language_used: null, lines: []});
		await expect(next).resolves.toMatchObject({text: 'fresh'});
	});
});

// ─── crash / watchdog ─────────────────────────────────────────────────────────

describe('DeepOcrClient crash handling', () => {
	it('a crash while pending rejects with the stderr tail; the watchdog respawns and the cache is invalidated', async () => {
		const {client, harness} = createClient();

		const caps = client.capabilities();
		let proc = await waitForProcess(harness, 0);
		proc.respond(1, CAPS_OK);
		await caps;

		const ocr = client.ocr('PNG');
		await until(() => proc.requests.length > 1, 'the ocr line');
		proc.writeStderr('Traceback (most recent call last):\nboom\n');
		// Let the stderr chunk reach the client's tail collector first.
		await settle();
		proc.exitWithCode(3);
		const error = await expectDeepError(ocr, 'exit', 'BACKEND_UNAVAILABLE');
		expect(error.stderr).toContain('boom');
		expect(error.message).toContain('exited unexpectedly');

		// Watchdog respawn + the capabilities cache no longer hits.
		proc = await waitForProcess(harness, 1);
		const refetch = client.capabilities();
		await until(() => proc.requests.length > 0, 'the refetched capabilities line');
		proc.respond(proc.requests[0]!.id, CAPS_OK);
		await refetch;
	});

	it('stop storming after MAX_RESPAWNS_PER_WINDOW unexpected exits', async () => {
		const {client, harness, clock} = createClient();
		for (let crash = 0; crash <= MAX_RESPAWNS_PER_WINDOW; crash += 1) {
			const pending = client.ocr('PNG');
			// eslint-disable-next-line no-await-in-loop -- çökme senaryoları bilinçli olarak sırayla
			const proc = await waitForProcess(harness, crash);
			// eslint-disable-next-line no-await-in-loop
			await until(() => proc.requests.length > 0, `the ocr line on process ${crash}`);
			proc.exitWithCode(1);
			// eslint-disable-next-line no-await-in-loop
			await expectDeepError(pending, 'exit', 'BACKEND_UNAVAILABLE');
			// eslint-disable-next-line no-await-in-loop
			await settle();
		}

		// Budget exhausted: no further spawn attempts within the window.
		await expectDeepError(client.ocr('PNG'), 'respawn-limit', 'BACKEND_UNAVAILABLE');
		expect(harness.calls.length).toBe(MAX_RESPAWNS_PER_WINDOW + 1);

		// The window eventually slides open again.
		clock.advance(60_001);
		const pending = client.ocr('PNG');
		const proc = await waitForProcess(harness, MAX_RESPAWNS_PER_WINDOW + 1);
		await until(() => proc.requests.length > 0, 'the ocr line after the window');
		proc.respond(proc.requests[0]!.id, {text: 'back', language_used: null, lines: []});
		await expect(pending).resolves.toMatchObject({text: 'back'});
	});

	it('kill() is an expected exit: pending requests fail, no respawn', async () => {
		const {client, harness} = createClient();
		const pending = client.ocr('PNG');
		const proc = await waitForProcess(harness, 0);
		await until(() => proc.requests.length > 0, 'the ocr line');
		const killed = client.kill();
		await expectDeepError(pending, 'exit', 'BACKEND_UNAVAILABLE');
		await killed;
		await settle();
		expect(harness.calls.length).toBe(1);
		expect(client.isRunning()).toBe(false);
	});
});

// ─── stdout hygiene ───────────────────────────────────────────────────────────

describe('DeepOcrClient stdout hygiene', () => {
	it('junk lines never settle requests and never crash the client', async () => {
		const {client, harness} = createClient();
		const protocolNoise: string[] = [];
		client.on('deep-protocol', (message: string) => {
			protocolNoise.push(message);
		});

		const pending = client.ocr('PNG');
		const proc = await waitForProcess(harness, 0);
		await until(() => proc.requests.length > 0, 'the ocr line');
		proc.writeStdoutJunk('not json at all\n');
		proc.writeStdoutJunk('42\n');
		proc.writeStdoutJunk('{"event":"native-chatter","id":1}\n');
		proc.writeStdoutJunk('{"id":999,"ok":true,"result":{}}\n');
		proc.respond(1, {text: 'clean', language_used: null, lines: []});
		await expect(pending).resolves.toMatchObject({text: 'clean'});

		// The first three are junk (unparseable / non-object / not a
		// response); the unknown-id response is dropped silently.
		expect(protocolNoise.length).toBe(3);
	});

	it('two response lines in one stdout chunk both correlate (stale duplicates included)', async () => {
		const {client, harness} = createClient();
		const first = client.ocr('ONE');
		const proc = await waitForProcess(harness, 0);
		await until(() => proc.requests.length > 0, 'the first ocr line');
		proc.respond(1, {text: '1', language_used: null, lines: []});
		await first;

		const second = client.ocr('TWO');
		await until(() => proc.requests.length > 1, 'the second ocr line');
		// One chunk: a stale duplicate for the settled id 1 plus the real
		// answer for id 2 — both handled, neither disturbs the other.
		proc.stdout.write(`${JSON.stringify({id: 1, ok: true, result: {text: '1', language_used: null, lines: []}})}\n${JSON.stringify({id: 2, ok: true, result: {text: '2', language_used: null, lines: []}})}\n`);
		await expect(second).resolves.toMatchObject({text: '2'});
	});
});

// ─── one-in-flight queue ──────────────────────────────────────────────────────

describe('DeepOcrClient one-in-flight queue', () => {
	it('serialises concurrent requests: the second line is written only after the first settles', async () => {
		const {client, harness} = createClient();
		const first = client.ocr('ONE');
		const second = client.ocr('TWO');
		const proc = await waitForProcess(harness, 0);
		await settle();

		// Only the first request has been written.
		expect(proc.requests.length).toBe(1);
		expect(proc.requests[0]!.params).toEqual({png_base64: 'ONE'});

		proc.respond(1, {text: '1', language_used: null, lines: []});
		await first;
		await until(() => proc.requests.length > 1, 'the second ocr line');
		expect(proc.requests[1]!.params).toEqual({png_base64: 'TWO'});
		proc.respond(2, {text: '2', language_used: null, lines: []});
		const secondResult = await second;
		expect(secondResult.text).toBe('2');
	});
});
