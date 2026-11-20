/**
 * Deep OCR child-process client (chrome Screen AI via clv-locro).
 *
 * Speaks the JSONL protocol of scripts/ocr-deep/server.py over one long-lived
 * Python child: newline-delimited JSON on stdin, correlated responses on
 * stdout, diagnostics on stderr.
 *
 * - request  `{"id":1,"method":"ocr","params":{"png_base64":"..."}}`          (stdin)
 * - response  `{"id":1,"ok":true,"result":{...}}` or
 *            `{"id":1,"ok":false,"error":{"code":"...","message":"..."}}`    (stdout)
 *
 * Robustness contract:
 * - Lazy spawn: nothing starts until the first request; importing this module
 *   is side-effect free on every platform. The process-wide client from
 *   {@link getDeepOcrClient} spawns on first use only.
 * - Interpreter: `COMPUTER_USE_PYTHON` wins; otherwise `py` on win32 (the
 *   Windows launcher — a bare `python` on Windows is often an old Store
 *   shim, e.g. 3.10, too old for clv-locro) and `python3` elsewhere. A too-old
 *   interpreter is reported by the server as PYTHON_TOO_OLD, never a crash.
 * - Correlation: responses are matched by id; unsolicited, duplicate or late
 *   lines are dropped, and junk lines never settle requests.
 * - One-in-flight: requests are strictly serialised through a queue, matching
 *   the server's sequential loop.
 * - Deadlines: capabilities (Screen AI init, DLL + model load) gets
 *   {@link DEEP_INIT_TIMEOUT_MS}, an OCR call {@link DEEP_OCR_TIMEOUT_MS}. A
 *   timed-out child is killed so a hung server can never wedge later calls.
 * - Watchdog: an unexpected exit respawns eagerly, at most
 *   {@link MAX_RESPAWNS_PER_WINDOW} spawns per rolling {@link RESPAWN_WINDOW_MS};
 *   past that, requests fail with BACKEND_UNAVAILABLE instead of a spawn storm.
 * - Windows-only: any other platform rejects with PLATFORM_UNSUPPORTED.
 * - Every failure is a typed {@link DeepOcrError} rejection.
 *
 * Emitted diagnostics (never `error`, so a missing listener never throws):
 * - `deep-protocol` — junk on stdout (the server contract: never happens);
 * - `deep-exit` — `{code, signal, expected, respawned?, rateLimited?}`.
 *
 * `spawn` and the clock are injectable, which is how the unit tests drive a
 * fake child process without real subprocesses or real timers.
 */
import {spawn as spawnChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {access as accessOnDisk} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import type {Readable, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import type {
	DeepCapabilities, DeepOcrFailureKind, DeepOcrErrorCode, DeepOcrLine, DeepOcrResult, DeepOcrWord,
} from './types.js';

/** Environment variable pointing at a Python 3.12+ interpreter (e.g. a .venv-ocr python.exe). */
export const PYTHON_ENV_VAR = 'COMPUTER_USE_PYTHON';

/**
 * Default win32 interpreter: the `py` launcher. A bare `python` on Windows
 * frequently resolves to an old Store shim (3.10-class) that clv-locro rejects.
 */
export const DEFAULT_WINDOWS_PYTHON = 'py';

/** Default interpreter on non-win32 hosts (the client still refuses to spawn there). */
export const DEFAULT_UNIX_PYTHON = 'python3';

/** Deep OCR server script, relative to the package root. */
export const DEFAULT_SERVER_SCRIPT = 'scripts/ocr-deep/server.py';

/** Per-request deadline for `capabilities`: Screen AI init loads DLL + models. */
export const DEEP_INIT_TIMEOUT_MS = 120_000;

/** Per-request deadline for one `ocr` call. */
export const DEEP_OCR_TIMEOUT_MS = 60_000;

/** Watchdog budget: maximum spawns inside {@link RESPAWN_WINDOW_MS} beyond the first. */
export const MAX_RESPAWNS_PER_WINDOW = 3;

/** Watchdog rate window in milliseconds. */
export const RESPAWN_WINDOW_MS = 60_000;

/** How long `kill()` waits for the process to exit before detaching anyway. */
export const KILL_SETTLE_TIMEOUT_MS = 2_000;

/** The stderr tail kept for crash diagnostics is capped at this many characters. */
const STDERR_TAIL_LIMIT = 2_000;

/**
 * Result sanity caps: a healthy server never approaches these, so exceeding
 * one is a malformed response, not a memory problem.
 */
const MAX_TEXT_LENGTH = 1_000_000;
const MAX_LINES = 5_000;
const MAX_WORDS_PER_LINE = 2_000;

/**
 * Remote codes that mean "the deep stack is not installed / not usable on
 * this host". They resolve to the `unavailable` kind, which alone entitles
 * the engine layer to fall back to the Windows engine; every other remote
 * code is a data failure and must surface.
 */
const UNAVAILABLE_REMOTE_CODES: ReadonlySet<string> = new Set([
	'PYTHON_TOO_OLD',
	'LOCRO_MISSING',
	'SCREEN_AI_MISSING',
	'OCR_INIT_FAILED',
]);

/** Failure kinds that legitimately degrade to the Windows engine. */
const DEEP_UNAVAILABLE_KINDS: ReadonlySet<DeepOcrFailureKind> = new Set([
	'platform',
	'spawn',
	'timeout',
	'exit',
	'respawn-limit',
	'unavailable',
]);

/**
 * Every failure mode of {@link DeepOcrClient} rejects with this class. `kind`
 * drives the fallback rule (see {@link isDeepUnavailableError}); `code` is the
 * stable protocol value.
 */
export class DeepOcrError extends Error {
	/** Stable protocol code (see {@link DeepOcrErrorCode}). */
	readonly code: DeepOcrErrorCode;
	/** Fine-grained diagnostic category. */
	readonly kind: DeepOcrFailureKind;
	/** Tail of the child's stderr, when one was captured. */
	readonly stderr?: string;

	constructor(kind: DeepOcrFailureKind, code: DeepOcrErrorCode, message: string, details: {stderr?: string} = {}) {
		super(message);
		this.name = 'DeepOcrError';
		this.kind = kind;
		this.code = code;
		if (details.stderr !== undefined && details.stderr !== '') {
			this.stderr = details.stderr;
		}
	}
}

/**
 * True when `error` entitles the caller to fall back to the Windows engine:
 * a transport-grade failure (platform/spawn/timeout/exit/respawn-limit) or a
 * remote `unavailable` answer (PYTHON_TOO_OLD, LOCRO_MISSING,
 * SCREEN_AI_MISSING, OCR_INIT_FAILED). False for protocol and remote data
 * errors — falling back on those would hide real bugs.
 */
export function isDeepUnavailableError(error: unknown): boolean {
	return error instanceof DeepOcrError && DEEP_UNAVAILABLE_KINDS.has(error.kind);
}

/**
 * The interpreter command for the deep server: the {@link PYTHON_ENV_VAR}
 * override verbatim, else `py` on win32 / `python3` elsewhere.
 */
export function resolvePythonCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
	const raw = env[PYTHON_ENV_VAR];
	const configured = typeof raw === 'string' ? raw.trim() : '';
	if (configured !== '') {
		return configured;
	}

	return platform === 'win32' ? DEFAULT_WINDOWS_PYTHON : DEFAULT_UNIX_PYTHON;
}

/**
 * The minimal child-process surface the client consumes. Satisfied by
 * `child_process.spawn()` results (stdio piped) and by test fakes built from
 * `EventEmitter` plus `PassThrough` streams.
 */
export type DeepOcrProcess = {
	stdin: Writable | null;
	stdout: Readable | null;
	stderr: Readable | null;
	/** Process id, when the platform assigns one. */
	pid?: number | undefined;
	on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: 'error', listener: (error: Error) => void): unknown;
	once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	kill(signal?: NodeJS.Signals | number): boolean;
};

/** Fixed spawn options the client always passes. */
export type DeepOcrSpawnOptions = {
	readonly windowsHide: true;
	readonly stdio: 'pipe';
};

/** Injectable process factory; defaults to `child_process.spawn`. */
export type DeepOcrSpawn = (command: string, argv: readonly string[], options: DeepOcrSpawnOptions) => DeepOcrProcess;

/**
 * Injectable clock: wall time plus cancellable timers, so watchdog windows
 * and request deadlines are testable without real timers.
 */
export type DeepOcrClock = {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
};

/** Injectable existence probe for the server script; defaults to fs/promises. */
export type DeepOcrFileExists = (path: string) => Promise<boolean>;

/** Constructor options; every dependency is injectable for tests. */
export type DeepOcrClientOptions = {
	/** Environment to read config from (defaults to process.env). */
	env?: NodeJS.ProcessEnv;
	/** Host platform gate (defaults to process.platform). */
	platform?: NodeJS.Platform;
	/** Injectable spawn factory (defaults to child_process.spawn). */
	spawn?: DeepOcrSpawn;
	/** Injectable clock (defaults to Date.now plus global timers). */
	clock?: DeepOcrClock;
	/** Injectable existence probe (defaults to fs/promises.access). */
	fileExists?: DeepOcrFileExists;
};

/** A spawned server with its stdio narrowed to non-null pipes. */
type AttachedChild = {
	proc: DeepOcrProcess;
	stdin: Writable;
	stdout: Readable;
	stderr: Readable;
};

/** One in-flight request awaiting its correlated response. */
type PendingRequest = {
	method: string;
	timer: unknown;
	resolve: (result: unknown) => void;
	reject: (error: DeepOcrError) => void;
};

/** Capabilities cached for the lifetime of one attached child. */
type CapabilitiesCache = {
	child: AttachedChild;
	value: DeepCapabilities;
};

const defaultSpawn: DeepOcrSpawn = (command, argv, options) => spawnChildProcess(command, argv, options);

const defaultClock: DeepOcrClock = {
	now: () => Date.now(),
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout(timer: unknown): void {
		clearTimeout(timer as NodeJS.Timeout);
	},
};

const defaultFileExists: DeepOcrFileExists = async (path) => {
	try {
		await accessOnDisk(path);
		return true;
	} catch {
		return false;
	}
};

/**
 * Streams that die with the process emit 'error'; swallowing it keeps an
 * EPIPE from becoming an uncaught exception — the exit/timeout paths own the
 * user-visible failure.
 */
const swallowStreamError = (): void => undefined;

function messageOf(value: unknown): string {
	return value instanceof Error ? value.message : String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

/** One-line diagnostic excerpt of a raw stdout line. */
function snippetOf(line: string): string {
	const collapsed = line.trim().replace(/\s+/g, ' ');
	return collapsed.length > 200 ? `${collapsed.slice(0, 200)}…` : collapsed;
}

/** Package root: src/platform/ocr → repo root, dist/platform/ocr → package root. */
function resolvePackageRoot(): string {
	return dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
}

export class DeepOcrClient extends EventEmitter {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly spawnFn: DeepOcrSpawn;
	private readonly clock: DeepOcrClock;
	private readonly fileExists: DeepOcrFileExists;
	private readonly pythonCommand: string;
	private readonly scriptPath: string;

	private child: AttachedChild | null = null;
	private spawnPromise: Promise<AttachedChild> | null = null;
	private readonly pending = new Map<number, PendingRequest>();
	private respawnTimes: number[] = [];
	private spawnAttempts = 0;
	private nextId = 1;
	private killing: AttachedChild | null = null;
	private stdoutBuffer = '';
	private stderrTail = '';
	private capsCache: CapabilitiesCache | null = null;
	private queueTail: Promise<void> = Promise.resolve();

	constructor(options: DeepOcrClientOptions = {}) {
		super();
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.spawnFn = options.spawn ?? defaultSpawn;
		this.clock = options.clock ?? defaultClock;
		this.fileExists = options.fileExists ?? defaultFileExists;
		this.pythonCommand = resolvePythonCommand(this.env, this.platform);
		this.scriptPath = join(resolvePackageRoot(), DEFAULT_SERVER_SCRIPT);
	}

	/** True while a server process is attached (not necessarily healthy). */
	isRunning(): boolean {
		return this.child !== null;
	}

	/**
	 * The deep stack's capabilities (python version, locro, Screen AI DLL,
	 * max image dimension). Cached for the lifetime of the current child:
	 * repeat calls cost nothing, a respawn invalidates the cache, and
	 * `force` bypasses it.
	 */
	async capabilities(options: {force?: boolean} = {}): Promise<DeepCapabilities> {
		if (!options.force && this.capsCache !== null && this.child !== null && this.capsCache.child === this.child) {
			return this.capsCache.value;
		}

		const raw = await this.roundTrip('capabilities', {}, DEEP_INIT_TIMEOUT_MS);
		const value = this.toCapabilities(raw);
		const {child} = this;
		if (child !== null) {
			this.capsCache = {child, value};
		}

		return value;
	}

	/**
	 * OCR one base64 PNG. Line/word boxes arrive in pixels of the submitted
	 * image — the Python server already rescaled them from Screen AI's
	 * (possibly downscaled) page space. An empty `language` is omitted; the
	 * multilingual Screen AI model reports no language back.
	 */
	async ocr(pngBase64: string, language?: string, options: {timeoutMs?: number} = {}): Promise<DeepOcrResult> {
		const params: Record<string, unknown> = {png_base64: pngBase64};
		const tag = language !== undefined ? language.trim() : '';
		if (tag !== '') {
			params.language = tag;
		}

		const raw = await this.roundTrip('ocr', params, options.timeoutMs ?? DEEP_OCR_TIMEOUT_MS);
		return this.toOcrResult(raw);
	}

	/**
	 * Stop the current server (if any). In-flight requests fail with a typed
	 * `exit` error and the watchdog does NOT respawn; the next request lazily
	 * starts a fresh process.
	 */
	async kill(): Promise<void> {
		const attached = this.child;
		if (attached === null) {
			return;
		}

		this.killing = attached;
		this.capsCache = null;
		const {proc} = attached;
		const settled = new Promise<void>((resolve) => {
			const timer = this.clock.setTimeout(() => {
				resolve();
			}, KILL_SETTLE_TIMEOUT_MS);
			proc.once('exit', () => {
				this.clock.clearTimeout(timer);
				resolve();
			});
		});

		try {
			proc.kill();
		} catch {
			// Already dead or unkillable: the settle timer bounds the wait.
		}

		await settled;
		if (this.child === attached) {
			// The child never reported its exit; detach it anyway so a
			// stubborn process cannot pin the client.
			this.child = null;
			if (this.killing === attached) {
				this.killing = null;
			}

			this.rejectPending(new DeepOcrError(
				'exit',
				'BACKEND_UNAVAILABLE',
				'the deep OCR server did not exit after kill(); detaching it.',
				this.stderrDiagnostic(),
			));
		}

		// A spawn that raced this kill may have landed a new child; stop it too.
		if (this.child !== null && this.child !== attached) {
			await this.kill();
		}
	}

	/**
	 * Serialise one request behind every other: the deep server processes
	 * strictly one request at a time, so the client keeps the same order and
	 * never interleaves a second line onto stdin.
	 */
	private async enqueue<T>(task: () => Promise<T>): Promise<T> {
		const run = this.queueTail.then(task);
		this.queueTail = run.then(() => undefined, () => undefined);
		return run;
	}

	/** One JSONL round-trip: spawn if needed, write, await the correlated response. */
	private async roundTrip(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
		return this.enqueue(async () => {
			let child = await this.ensureChild();
			if (this.child !== child) {
				// The child was replaced (crash + watchdog respawn) while this
				// request was being dispatched; re-resolve instead of writing
				// to a dead pipe.
				child = await this.ensureChild();
				if (this.child !== child) {
					throw new DeepOcrError('exit', 'BACKEND_UNAVAILABLE', `the deep OCR server exited while "${method}" was being dispatched.`);
				}
			}

			const id = this.nextId;
			this.nextId += 1;
			let payload: string;
			try {
				payload = `${JSON.stringify({id, method, params})}\n`;
			} catch (error) {
				throw new DeepOcrError('protocol', 'BACKEND_UNAVAILABLE', `deep OCR request "${method}" is not JSON-serializable: ${messageOf(error)}`);
			}

			return new Promise<unknown>((resolve, reject) => {
				const timer = this.clock.setTimeout(() => {
					if (this.pending.delete(id)) {
						const timeout = new DeepOcrError(
							'timeout',
							'BACKEND_UNAVAILABLE',
							`deep OCR request "${method}" (id ${id}) timed out after ${timeoutMs} ms.`,
							this.stderrDiagnostic(),
						);
						reject(timeout);
						// A hung server would wedge every later request onto
						// the same deadline: kill the child so the next call
						// respawns fresh (watchdog budget still applies).
						this.killAfterTimeout(child);
					}
				}, timeoutMs);

				this.pending.set(id, {
					method,
					timer,
					resolve,
					reject,
				});
				try {
					child.stdin.write(payload);
				} catch (error) {
					this.pending.delete(id);
					this.clock.clearTimeout(timer);
					reject(new DeepOcrError('spawn', 'BACKEND_UNAVAILABLE', `failed to write deep OCR request "${method}" to stdin: ${messageOf(error)}`));
				}
			});
		});
	}

	/** Kill a child that stopped answering; its exit handler runs the watchdog. */
	private killAfterTimeout(child: AttachedChild): void {
		if (this.child !== child) {
			return;
		}

		try {
			child.proc.kill();
		} catch {
			// Already dead: the exit handler owns the cleanup.
		}
	}

	/**
	 * The attached child, spawning lazily when needed. Throws the typed
	 * platform / rate-limit / spawn failures; never spawns on a non-win32
	 * host or past the watchdog budget.
	 */
	private async ensureChild(): Promise<AttachedChild> {
		if (this.platform !== 'win32') {
			throw new DeepOcrError('platform', 'PLATFORM_UNSUPPORTED', `the deep OCR (Chrome Screen AI) engine is not available on ${this.platform}; only win32 is supported.`);
		}

		if (this.child !== null) {
			return this.child;
		}

		this.pruneRespawnWindow();
		if (this.respawnTimes.length >= MAX_RESPAWNS_PER_WINDOW) {
			const oldest = this.respawnTimes[0];
			const retryInMs = oldest === undefined ? RESPAWN_WINDOW_MS : Math.max(1, oldest + RESPAWN_WINDOW_MS - this.clock.now());
			throw new DeepOcrError(
				'respawn-limit',
				'BACKEND_UNAVAILABLE',
				`the deep OCR server was respawned ${MAX_RESPAWNS_PER_WINDOW} times within the last ${RESPAWN_WINDOW_MS} ms and is refusing to spawn again; retry in about ${Math.ceil(retryInMs / 1000)} s.`,
			);
		}

		return this.ensureSpawnPromise();
	}

	/** Single-flight spawn guard: concurrent callers share one spawn. */
	private async ensureSpawnPromise(): Promise<AttachedChild> {
		if (this.spawnPromise === null) {
			this.spawnPromise = this.startChild().finally(() => {
				this.spawnPromise = null;
			});
		}

		return this.spawnPromise;
	}

	/**
	 * Verify the script exists, spawn, and wire the handlers. Every spawn
	 * after the first counts toward the watchdog budget.
	 */
	private async startChild(): Promise<AttachedChild> {
		this.spawnAttempts += 1;
		const exists = await this.fileExists(this.scriptPath);
		if (!exists) {
			throw new DeepOcrError(
				'spawn',
				'BACKEND_UNAVAILABLE',
				`the deep OCR server script is missing: ${this.scriptPath}. The scripts/ocr-deep directory must be present next to the installed package (see scripts/ocr-deep/README.md).`,
			);
		}

		if (this.spawnAttempts > 1) {
			this.pruneRespawnWindow();
			this.respawnTimes.push(this.clock.now());
		}

		const proc = this.spawnFn(this.pythonCommand, [this.scriptPath], {windowsHide: true, stdio: 'pipe'});
		const attached = this.attach(proc);
		this.child = attached;
		return attached;
	}

	/** Validate piped stdio and wire the stream/process handlers. */
	private attach(proc: DeepOcrProcess): AttachedChild {
		const {stdin, stdout, stderr} = proc;
		if (stdin === null || stdout === null || stderr === null) {
			try {
				proc.kill();
			} catch {
				// Already dead: nothing to clean up.
			}

			throw new DeepOcrError('spawn', 'BACKEND_UNAVAILABLE', 'the deep OCR server was spawned without piped stdio; expected stdin/stdout/stderr pipes.');
		}

		const attached: AttachedChild = {
			proc,
			stdin,
			stdout,
			stderr,
		};
		this.stdoutBuffer = '';
		this.stderrTail = '';
		stdout.setEncoding('utf8');
		stderr.setEncoding('utf8');
		stdout.on('data', (chunk: string) => {
			this.stdoutBuffer += chunk;
			this.drainStdoutLines();
		});
		stderr.on('data', (chunk: string) => {
			this.appendStderr(chunk);
		});
		// Streams that die with the process emit 'error'; swallow it so an
		// EPIPE never becomes an uncaught exception — the exit/timeout paths
		// own the user-visible failure.
		stdin.on('error', swallowStreamError);
		stdout.on('error', swallowStreamError);
		stderr.on('error', swallowStreamError);
		proc.on('exit', (code, signal) => {
			this.handleExit(attached, code, signal);
		});
		proc.on('error', (error) => {
			this.handleError(attached, error);
		});
		return attached;
	}

	/** Split buffered stdout on newlines (tolerating CRLF) and dispatch each line. */
	private drainStdoutLines(): void {
		let newlineIndex = this.stdoutBuffer.indexOf('\n');
		while (newlineIndex !== -1) {
			const line = this.stdoutBuffer.slice(0, newlineIndex);
			this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
			this.handleLine(line.endsWith('\r') ? line.slice(0, -1) : line);
			newlineIndex = this.stdoutBuffer.indexOf('\n');
		}
	}

	/** Classify one stdout line: correlated response, or protocol noise. */
	private handleLine(line: string): void {
		if (line.trim() === '') {
			return;
		}

		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			this.emit('deep-protocol', `unparseable stdout line: ${snippetOf(line)}`);
			return;
		}

		if (!isRecord(message)) {
			this.emit('deep-protocol', `stdout line is not a JSON object: ${snippetOf(line)}`);
			return;
		}

		if (typeof message.id === 'number' && typeof message.ok === 'boolean') {
			this.settlePending(message.id, message);
			return;
		}

		// The server contract promises nothing else ever touches stdout; a
		// line that is not a response is by definition native chatter.
		this.emit('deep-protocol', `stdout line is not a response: ${snippetOf(line)}`);
	}

	/** Correlate one response line to its pending request, if any. */
	private settlePending(id: number, response: Record<string, unknown>): void {
		const entry = this.pending.get(id);
		if (entry === undefined) {
			// Late, duplicate or unsolicited: dropped, never fatal.
			return;
		}

		this.pending.delete(id);
		this.clock.clearTimeout(entry.timer);
		if (response.ok === true) {
			entry.resolve(response.result);
			return;
		}

		const {error} = response;
		if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string') {
			const kind: DeepOcrFailureKind = UNAVAILABLE_REMOTE_CODES.has(error.code) ? 'unavailable' : 'remote-data';
			entry.reject(new DeepOcrError(kind, error.code, error.message));
			return;
		}

		entry.reject(new DeepOcrError(
			'protocol',
			'BACKEND_UNAVAILABLE',
			`deep OCR response for "${entry.method}" (id ${id}) is ok:false without a well-formed error object.`,
			this.stderrDiagnostic(),
		));
	}

	private appendStderr(chunk: string): void {
		this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
	}

	/** The captured stderr tail as error details, when non-empty. */
	private stderrDiagnostic(): {stderr?: string} {
		const trimmed = this.stderrTail.trim();
		return trimmed === '' ? {} : {stderr: trimmed};
	}

	/** Process exited: fail pending requests, then either honour kill() or run the watchdog. */
	private handleExit(attached: AttachedChild, code: number | null, signal: NodeJS.Signals | null): void {
		if (this.child !== attached) {
			// Stale event from a superseded generation.
			return;
		}

		this.child = null;
		this.capsCache = null;
		const wasKilled = this.killing === attached;
		if (wasKilled) {
			this.killing = null;
		}

		const pendingCount = this.pending.size;
		if (pendingCount > 0) {
			this.rejectPending(new DeepOcrError(
				'exit',
				'BACKEND_UNAVAILABLE',
				`the deep OCR server ${wasKilled ? 'was stopped by kill()' : 'exited unexpectedly'} (code=${code === null ? 'unknown' : `${code}`}${signal === null ? '' : `, signal=${signal}`}) while ${pendingCount} request(s) were pending.`,
				this.stderrDiagnostic(),
			));
		}

		if (wasKilled) {
			this.emit('deep-exit', {code, signal, expected: true});
			return;
		}

		this.pruneRespawnWindow();
		if (this.respawnTimes.length >= MAX_RESPAWNS_PER_WINDOW) {
			this.emit('deep-exit', {
				code,
				signal,
				expected: false,
				respawned: false,
				rateLimited: true,
			});
			return;
		}

		this.emit('deep-exit', {
			code,
			signal,
			expected: false,
			respawned: true,
		});
		void this.ensureSpawnPromise().catch((error: unknown) => {
			this.emit('deep-respawn-failed', error instanceof DeepOcrError ? error.message : messageOf(error));
		});
	}

	/** child_process 'error' (e.g. ENOENT): terminal for this generation; reported, never auto-respawned. */
	private handleError(attached: AttachedChild, error: Error): void {
		if (this.child !== attached) {
			return;
		}

		this.child = null;
		this.capsCache = null;
		this.rejectPending(new DeepOcrError(
			'spawn',
			'BACKEND_UNAVAILABLE',
			`the deep OCR server failed to start or was lost: ${messageOf(error)}. Set ${PYTHON_ENV_VAR} to a Python 3.12+ interpreter (see scripts/ocr-deep/README.md).`,
			this.stderrDiagnostic(),
		));
	}

	/** Fail every in-flight request with the same typed error. */
	private rejectPending(error: DeepOcrError): void {
		for (const [id, entry] of this.pending) {
			this.clock.clearTimeout(entry.timer);
			this.pending.delete(id);
			entry.reject(error);
		}
	}

	/** Drop spawn timestamps that slid out of the rate window. */
	private pruneRespawnWindow(): void {
		const threshold = this.clock.now() - RESPAWN_WINDOW_MS;
		this.respawnTimes = this.respawnTimes.filter((timestamp) => timestamp > threshold);
	}

	/** A protocol-shaped failure with the method name baked into the message. */
	private protocolError(method: string, message: string): DeepOcrError {
		return new DeepOcrError('protocol', 'BACKEND_UNAVAILABLE', `deep OCR "${method}" response is malformed: ${message}`, this.stderrDiagnostic());
	}

	/** A string-or-null field; anything else is a malformed response. */
	private optionalString(method: string, field: string, value: unknown): string | null {
		if (value === null || value === undefined) {
			return null;
		}

		if (typeof value !== 'string') {
			throw this.protocolError(method, `the "${field}" field must be a string or null.`);
		}

		return value;
	}

	/** A finite-number-or-null field; anything else is a malformed response. */
	private optionalFinite(method: string, field: string, value: unknown): number | null {
		if (value === null || value === undefined) {
			return null;
		}

		if (!isFiniteNumber(value)) {
			throw this.protocolError(method, `the "${field}" field must be a number or null.`);
		}

		return value;
	}

	/** Map and validate a `capabilities` result. */
	private toCapabilities(raw: unknown): DeepCapabilities {
		if (!isRecord(raw)) {
			throw this.protocolError('capabilities', 'expected a capabilities record');
		}

		const {available, python} = raw;
		if (typeof available !== 'boolean') {
			throw this.protocolError('capabilities', 'the "available" field must be a boolean');
		}

		if (typeof python !== 'string' || python === '') {
			throw this.protocolError('capabilities', 'the "python" field must be a non-empty version string');
		}

		const caps: DeepCapabilities = {
			available,
			python,
			locro_version: this.optionalString('capabilities', 'locro_version', raw.locro_version),
			screen_ai_dll: this.optionalString('capabilities', 'screen_ai_dll', raw.screen_ai_dll),
			max_image_dimension: this.optionalFinite('capabilities', 'max_image_dimension', raw.max_image_dimension),
		};

		if (raw.python_version_info !== undefined && raw.python_version_info !== null) {
			if (!Array.isArray(raw.python_version_info) || !raw.python_version_info.every((entry) => isFiniteNumber(entry))) {
				throw this.protocolError('capabilities', 'the "python_version_info" field must be an array of numbers');
			}

			caps.python_version_info = raw.python_version_info;
		}

		if (raw.reason !== undefined && raw.reason !== null && typeof raw.reason !== 'string') {
			throw this.protocolError('capabilities', 'the "reason" field must be a string or null');
		}

		if (raw.reason !== undefined && raw.reason !== null) {
			caps.reason = raw.reason;
		}

		if (raw.message !== undefined && raw.message !== null && typeof raw.message !== 'string') {
			throw this.protocolError('capabilities', 'the "message" field must be a string or null');
		}

		if (raw.message !== undefined && raw.message !== null) {
			caps.message = raw.message;
		}

		return caps;
	}

	/** Map and validate a `ocr` result. */
	private toOcrResult(raw: unknown): DeepOcrResult {
		if (!isRecord(raw)) {
			throw this.protocolError('ocr', 'expected an OCR result record');
		}

		const {text, lines} = raw;
		if (typeof text !== 'string') {
			throw this.protocolError('ocr', 'the result has no text field');
		}

		if (text.length > MAX_TEXT_LENGTH) {
			throw this.protocolError('ocr', `the text exceeds ${MAX_TEXT_LENGTH} characters`);
		}

		if (!Array.isArray(lines)) {
			throw this.protocolError('ocr', 'the result has no lines array');
		}

		if (lines.length > MAX_LINES) {
			throw this.protocolError('ocr', `the result has more than ${MAX_LINES} lines`);
		}

		return {
			text,
			language_used: this.optionalString('ocr', 'language_used', raw.language_used),
			lines: lines.map((line) => this.toOcrLine(line)),
			page_width: this.optionalFinite('ocr', 'page_width', raw.page_width),
			page_height: this.optionalFinite('ocr', 'page_height', raw.page_height),
			orig_width: this.optionalFinite('ocr', 'orig_width', raw.orig_width),
			orig_height: this.optionalFinite('ocr', 'orig_height', raw.orig_height),
		};
	}

	/** Map and validate one line record of an `ocr` result. */
	private toOcrLine(raw: unknown): DeepOcrLine {
		if (!isRecord(raw)) {
			throw this.protocolError('ocr', 'a line record is not an object');
		}

		const {text, x, y, width, height, confidence, words} = raw;
		if (typeof text !== 'string') {
			throw this.protocolError('ocr', 'a line record needs a string "text"');
		}

		if (text.length > MAX_TEXT_LENGTH) {
			throw this.protocolError('ocr', `a line text exceeds ${MAX_TEXT_LENGTH} characters`);
		}

		if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
			throw this.protocolError('ocr', 'a line record needs {x, y, width, height} numbers');
		}

		if (confidence !== null && confidence !== undefined && !isFiniteNumber(confidence)) {
			throw this.protocolError('ocr', 'a line confidence must be a number or null');
		}

		if (!Array.isArray(words)) {
			throw this.protocolError('ocr', 'a line record needs a words array');
		}

		if (words.length > MAX_WORDS_PER_LINE) {
			throw this.protocolError('ocr', `a line has more than ${MAX_WORDS_PER_LINE} words`);
		}

		return {
			text,
			x,
			y,
			width,
			height,
			confidence: confidence === undefined || confidence === null ? null : confidence,
			words: words.map((word) => this.toOcrWord(word)),
		};
	}

	/** Map and validate one word record of an `ocr` result. */
	private toOcrWord(raw: unknown): DeepOcrWord {
		if (!isRecord(raw)) {
			throw this.protocolError('ocr', 'a word record is not an object');
		}

		const {text, x, y, width, height, confidence} = raw;
		if (typeof text !== 'string') {
			throw this.protocolError('ocr', 'a word record needs a string "text"');
		}

		if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
			throw this.protocolError('ocr', 'a word record needs {x, y, width, height} numbers');
		}

		if (confidence !== null && confidence !== undefined && !isFiniteNumber(confidence)) {
			throw this.protocolError('ocr', 'a word confidence must be a number or null');
		}

		return {
			text,
			x,
			y,
			width,
			height,
			confidence: confidence === undefined || confidence === null ? null : confidence,
		};
	}
}

let sharedClient: DeepOcrClient | null = null;

/**
 * The process-wide deep OCR client: created on first use, shared by every
 * caller. Constructing it spawns nothing — the first request spawns the
 * Python server lazily.
 */
export function getDeepOcrClient(): DeepOcrClient {
	if (sharedClient === null) {
		sharedClient = new DeepOcrClient();
	}

	return sharedClient;
}
