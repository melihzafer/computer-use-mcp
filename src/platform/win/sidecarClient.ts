/**
 * Windows native sidecar client (M4.2 / WS4.2).
 *
 * Speaks the control protocol of the native Windows sidecar (WS4.1,
 * `dist/native/win-sidecar/sidecar.exe`, installed there by build.ps1 from
 * `native/win-sidecar/sidecar.exe`) over one long-lived child process:
 * newline-delimited JSON on stdin/stdout, diagnostics on stderr.
 *
 * - request  `{"id":1,"method":"displays","params":{}}`                     (stdin)
 * - response `{"id":1,"ok":true,"result":...}` or
 *            `{"id":1,"ok":false,"error":{"code":"...","message":"..."}}`   (stdout)
 * - event    `{"event":"hotkey","id":1}`                                    (stdout)
 *
 * Robustness contract:
 * - Lazy spawn: nothing starts until the first request; importing this module
 *   is side-effect free on every platform.
 * - Correlation: responses are matched by id, so out-of-order, duplicate and
 *   unsolicited lines are dropped instead of misrouted; event lines never
 *   settle requests even when they carry a colliding id.
 * - Deadlines: every request has one (2 s default, 5 s for `capture`), so a
 *   hung sidecar can never hang a tool call.
 * - Watchdog: an unexpected exit respawns the sidecar eagerly, at most
 *   {@link MAX_RESPAWNS_PER_WINDOW} spawns per rolling {@link RESPAWN_WINDOW_MS};
 *   past that, requests fail with a `BACKEND_UNAVAILABLE` {@link SidecarError}
 *   instead of a spawn storm. A spawn failure (e.g. ENOENT) is reported, never
 *   auto-respawned.
 * - Integrity: when {@link SIDECAR_SHA256_ENV_VAR} is set, the binary's
 *   digest must match or the client refuses to spawn at all.
 * - Windows-only: on any other platform requests reject with
 *   `PLATFORM_UNSUPPORTED`. Every failure is a typed rejection — a dying
 *   sidecar can never crash the server.
 *
 * Emitted events (never `error`, so a missing listener can never throw):
 * - `sidecar-event` / `sidecar-event:<name>` — every parsed event line;
 * - `sidecar-exit` — `{code, signal, expected, respawned?, rateLimited?}`;
 * - `sidecar-respawn-failed` — diagnostic message when a watchdog respawn
 *   attempt could not start a new process;
 * - `sidecar-protocol` — diagnostic message for junk on stdout.
 *
 * `spawn`, `readFile` and the clock are injectable, which is how the unit
 * tests drive a fake child process built from `EventEmitter` + `PassThrough`
 * without real subprocesses or real timers.
 */
import {spawn as spawnChildProcess} from 'node:child_process';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {existsSync} from 'node:fs';
import {readFile as readFileFromDisk} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import type {Readable, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {DEFAULT_MOUSE_BUTTON, type MouseButton, type ScrollDirection} from '../backend.js';

/** Environment variable overriding the sidecar executable path. */
export const SIDECAR_PATH_ENV_VAR = 'COMPUTER_USE_SIDECAR_PATH';

/** Environment variable pinning the sidecar binary by SHA-256 (64 hex chars, optional `sha256:` prefix). */
export const SIDECAR_SHA256_ENV_VAR = 'COMPUTER_USE_SIDECAR_SHA256';

/** Default sidecar executable in the source tree, relative to the package root. */
export const DEFAULT_SIDECAR_PATH = 'native/win-sidecar/sidecar.exe';

/**
 * Packaged sidecar executable, relative to the package root.
 * `native/win-sidecar/build.ps1` copies its build output here so the
 * published package (`files: ["dist"]`) ships the binary the compiled
 * client resolves first.
 */
export const PACKAGED_SIDECAR_PATH = 'dist/native/win-sidecar/sidecar.exe';

/** Default sidecar candidates under the package root, in resolution order. */
export const DEFAULT_SIDECAR_PATHS: readonly string[] = [PACKAGED_SIDECAR_PATH, DEFAULT_SIDECAR_PATH];

/** Per-request deadline for regular methods. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 2_000;

/** Per-request deadline for `capture`: screenshots outlive input acks. */
export const DEFAULT_CAPTURE_TIMEOUT_MS = 5_000;

/** Per-request deadline for `uia.snapshot`: tree enumeration outlives input acks (M1 parity: 15 s). */
export const DEFAULT_UIA_SNAPSHOT_TIMEOUT_MS = 15_000;

/** Per-request deadline for `uia.focused`: a single element lookup. */
export const DEFAULT_UIA_FOCUSED_TIMEOUT_MS = 5_000;

/**
 * Per-request deadline for the UIA act methods (`uia.invoke`, `uia.setValue`,
 * `uia.getProperty`, `uia.focus`): a pattern call into the target app's UIA
 * provider outlives simple echoes but must never wedge a tool call.
 */
export const DEFAULT_UIA_ACTION_TIMEOUT_MS = 10_000;

/** Per-request deadline for `ocr.recognize` (M1 parity: 20 s). */
export const DEFAULT_OCR_RECOGNIZE_TIMEOUT_MS = 20_000;

/**
 * Slack added on top of a caller's wait budget when deadlining `uia.waitFor`:
 * the sidecar may use the whole budget before answering, and the answer
 * still needs its round-trip.
 */
export const UIA_WAIT_FOR_SLACK_MS = 4_000;

/** Win32 wheel delta per notch (`WHEEL_DELTA`); the native `scroll` takes raw deltas. */
const WHEEL_DELTA_PER_NOTCH = 120;

/** Watchdog budget: maximum sidecar spawns inside {@link RESPAWN_WINDOW_MS} beyond the first. */
export const MAX_RESPAWNS_PER_WINDOW = 3;

/** Watchdog rate window in milliseconds. */
export const RESPAWN_WINDOW_MS = 60_000;

/** How long `kill()` waits for the process to exit before detaching anyway. */
export const KILL_SETTLE_TIMEOUT_MS = 2_000;

/** The stderr tail kept for crash diagnostics is capped at this many characters. */
const STDERR_TAIL_LIMIT = 2_000;

/**
 * Result sanity caps (M5a): a healthy sidecar never approaches these, so
 * exceeding one is a malformed response, not a memory problem.
 */
const MAX_SNAPSHOT_ELEMENTS = 5_000;
const MAX_UIA_TEXT_LENGTH = 4_096;
const MAX_OCR_TEXT_LENGTH = 1_000_000;
const MAX_OCR_LINES = 5_000;
const MAX_OCR_WORDS_PER_LINE = 2_000;

/** A point in physical screen coordinates. */
export type SidecarPoint = {x: number; y: number};

/** One display as reported by `displays`. Coordinates are physical pixels. */
export type SidecarDisplayInfo = {
	id: number;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
	primary: boolean;
};

/** Optional region crop for `capture`, in physical screen coordinates. */
export type SidecarCaptureRegion = {x: number; y: number; width: number; height: number};

/** Options accepted by {@link SidecarClient.capture}. */
export type SidecarCaptureOptions = {
	/** 0-based display id; defaults to the primary display. */
	displayId?: number;
	/** Region to crop, in physical screen coordinates. */
	region?: SidecarCaptureRegion;
};

/** Typed capture result: the decoded PNG bytes plus their metadata. */
export type SidecarCaptureResult = {
	/** The `pngBase64` payload, decoded. */
	data: Buffer;
	width: number;
	height: number;
	origin: SidecarPoint;
	scale: number;
	displayId: number;
};

/**
 * One window from `windows.list`. The native record is `{hwnd,title,pid,exe}`
 * (Windows.cs); the client maps it onto this shape: `id` is the Win32 hwnd,
 * `process` the exe file name, `exe` the full image path.
 */
export type SidecarWindowInfo = {
	id: number;
	title: string;
	/** Owning process name (exe file name), when the sidecar reports one. */
	process?: string;
	/** Owning process id. */
	pid?: number;
	/** Full process image path; absent when unreadable (e.g. elevated). */
	exe?: string;
};

/**
 * Result of `windowAtPoint` (M4.4): the top-level (GA_ROOT) window under a
 * physical screen point. `found:false` — never an error — when the point
 * hits no window (bare desktop, off-screen); the caller fails closed on it.
 */
export type SidecarWindowAtPoint =
	| {found: false}
	| {
		found: true;
		/** The root window's Win32 hwnd. */
		hwnd: number;
		/** The root window's title (possibly empty). */
		title: string;
		/** Owning process id. */
		pid: number;
		/** Full process image path from QueryFullProcessImageNameW, when readable; null otherwise. */
		exe: string | null;
	};

/** Hotkey handle returned by `hotkey.register`; the same `id` arrives in `hotkey` event lines. */
export type SidecarHotkeyRegistration = {id: number};

/** Axis-aligned rectangle in physical screen pixels (UIA bounds, OCR boxes). */
export type SidecarRect = {x: number; y: number; width: number; height: number};

/** One UIA element row from `uia.snapshot` / `uia.focused`; `bounds` are physical screen pixels. */
export type SidecarUiaElement = {
	/**
	 * UIA RuntimeId exactly as the sidecar reports it: a non-empty array of
	 * integers, e.g. `[42,2363836]`. The same array is what the act methods
	 * (`uia.invoke`, `uia.setValue`, `uia.getProperty`, `uia.focus`) take
	 * back to address the element. `null` when UIA could not report one
	 * (Uia.cs emits null): such an element cannot be addressed.
	 */
	runtimeId: number[] | null;
	/** Element name ('' when UIA reported none). */
	name: string;
	/** Programmatic control type, e.g. 'ControlType.Button' or 'Button'. */
	controlType: string;
	/** Localized control-type label ('' when UIA reported none). */
	localizedControlType: string;
	/** AutomationId ('' when UIA reported none). */
	automationId: string;
	/** BoundingRectangle in physical screen pixels; `null` for empty/off-screen/unreadable rects. */
	bounds: SidecarRect | null;
	enabled: boolean;
	/** Owning top-level window's Win32 hwnd. */
	hwnd: number;
};

/**
 * Structured element query for `uia.waitFor`, exactly the shape the native
 * side's `ParseQuery` accepts (Uia.cs): at least one field, unknown fields
 * rejected. `name` matches exactly; `nameContains` is the case-insensitive
 * substring; `controlType` is a ControlType name ('Button') or numeric id.
 */
export type SidecarUiaQuery = {
	/** Exact element-name match. */
	name?: string;
	/** Case-insensitive element-name substring. */
	nameContains?: string;
	/** Exact AutomationId match. */
	automationId?: string;
	/** Exact ClassName match. */
	className?: string;
	/** ControlType name (e.g. 'Button') or numeric ControlType id. */
	controlType?: string | number;
};

/** Options accepted by {@link SidecarClient.uiaSnapshot}. */
export type SidecarUiaSnapshotOptions = {
	/** Target top-level window by Win32 hwnd; omit to snapshot the foreground window. */
	hwnd?: number;
	/** Cap on returned elements; the sidecar applies `controlTypes` before capping. */
	maxElements?: number;
	/** Control-type names to keep ('Button', 'Edit', …); empty or omitted keeps every type. */
	controlTypes?: readonly string[];
	/**
	 * Optional element filter. A string is the case-insensitive element-name
	 * substring (sent as `{nameContains}`); an object goes through as the
	 * native structured query.
	 */
	query?: string | SidecarUiaQuery;
};

/** Typed `uia.snapshot` result. */
export type SidecarUiaSnapshotResult = {
	elements: SidecarUiaElement[];
	/** The window actually snapshotted (0 when the sidecar could not resolve one). */
	hwnd: number;
	/** True when the sidecar stopped at its cap before exhausting the tree. */
	truncated: boolean;
};

/** Options accepted by {@link SidecarClient.uiaWaitFor}. */
export type SidecarUiaWaitForOptions = {
	/**
	 * Scope the wait to one top-level window (Win32 hwnd). Without it the
	 * native side searches the whole desktop, which can outlast any budget.
	 */
	hwnd?: number;
};

/** Typed `uia.waitFor` result; `found:false` is an answer, never an error. */
export type SidecarUiaWaitForResult = {
	found: boolean;
	/** Name of the first matching element, when one was found. */
	matchName: string | null;
	/** The searched window (foreground hwnd), when the sidecar reported one. */
	hwnd: number | null;
};

/** Typed `uia.focused` result: the element that currently holds keyboard focus. */
export type SidecarUiaFocusedResult = {
	/** `null` when nothing holds keyboard focus (`{found:false}`). */
	element: SidecarUiaElement | null;
};

/** UIA act patterns accepted by {@link SidecarClient.uiaInvoke}. */
export type SidecarUiaPattern = 'Invoke' | 'Select' | 'Toggle' | 'ExpandCollapse';

/** Single properties readable through {@link SidecarClient.uiaGetProperty}. */
export type SidecarUiaPropertyName = 'name' | 'value' | 'automationId' | 'controlType' | 'bounds' | 'enabled';

/**
 * Typed `uia.invoke` result: `invoked:true` once the sidecar performed the
 * pattern call. ExpandCollapse answers also carry the direction used.
 */
export type SidecarUiaInvokeResult =
	| {invoked: true; pattern: Exclude<SidecarUiaPattern, 'ExpandCollapse'>}
	| {invoked: true; pattern: 'ExpandCollapse'; expand: boolean};

/** Typed `uia.setValue` result: the value the element reports after the set. */
export type SidecarUiaSetValueResult = {value: string};

/**
 * Typed `uia.getProperty` result, discriminated by `property`: strings for
 * name/automationId/controlType, the Value-pattern content (null without
 * Value support) for value, a physical-pixel rect or null for bounds, a
 * boolean for enabled.
 */
export type SidecarUiaGetPropertyResult =
	| {property: 'name'; value: string}
	| {property: 'value'; value: string | null}
	| {property: 'automationId'; value: string}
	| {property: 'controlType'; value: string}
	| {property: 'bounds'; value: SidecarRect | null}
	| {property: 'enabled'; value: boolean};

/** Typed `uia.focus` result: the runtime id array of the element that now holds focus. */
export type SidecarUiaFocusResult = {runtimeId: number[]};

/** One OCR word; coordinates are pixels of the PNG passed to `ocr.recognize`. */
export type SidecarOcrWord = {
	text: string;
	x: number;
	y: number;
	width: number;
	height: number;
};

/** One OCR line; coordinates are pixels of the PNG passed to `ocr.recognize`. */
export type SidecarOcrLine = {
	text: string;
	x: number;
	y: number;
	width: number;
	height: number;
	words: SidecarOcrWord[];
};

/** Typed `ocr.recognize` result. */
export type SidecarOcrResult = {
	text: string;
	/** BCP-47 tag of the recognizer actually used; null when the sidecar could not report one. */
	language_used: string | null;
	/** Installed OCR language tags (informational). */
	available_languages: string[];
	lines: SidecarOcrLine[];
};

/** One parsed sidecar event line, e.g. `{"event":"hotkey","id":1}`. */
export type SidecarEventLine = {event: string} & Record<string, unknown>;

/**
 * The minimal child-process surface the client consumes. Satisfied by
 * `child_process.spawn()` results (stdio piped) and by test fakes built from
 * `EventEmitter` plus `PassThrough` streams.
 */
export type SidecarProcess = {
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
export type SidecarSpawnOptions = {
	readonly windowsHide: true;
	readonly stdio: 'pipe';
};

/** Injectable process factory; defaults to `child_process.spawn`. */
export type SidecarSpawn = (command: string, argv: readonly string[], options: SidecarSpawnOptions) => SidecarProcess;

/**
 * Injectable clock: wall time plus cancellable timers, so the watchdog window
 * and request deadlines are testable without real timers.
 */
export type SidecarClock = {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
};

/** Injectable binary reader used by the SHA-256 pin; defaults to fs/promises. */
export type SidecarFileReader = (path: string) => Promise<Buffer>;

/** Constructor options; every dependency is injectable for tests. */
export type SidecarClientOptions = {
	/** Environment to read config from (defaults to process.env). */
	env?: NodeJS.ProcessEnv;
	/** Host platform gate (defaults to process.platform). */
	platform?: NodeJS.Platform;
	/** Injectable spawn factory (defaults to child_process.spawn). */
	spawn?: SidecarSpawn;
	/** Injectable clock (defaults to Date.now plus global timers). */
	clock?: SidecarClock;
	/** Injectable binary reader for the SHA-256 pin (defaults to fs/promises). */
	readFile?: SidecarFileReader;
};

/**
 * Fine-grained failure categories for {@link SidecarError}; `kind` is for
 * diagnostics and tests, while `code` is the stable protocol value.
 */
export type SidecarFailureKind =
	| 'platform' // host is not win32; the sidecar only exists on Windows
	| 'sha256' // pin mismatch / unreadable binary: spawn refused
	| 'spawn' // process could not be started or written to
	| 'timeout' // no response within the per-request deadline
	| 'exit' // process exited (or was killed) with requests pending
	| 'respawn-limit' // watchdog budget exhausted for this minute
	| 'protocol' // sidecar produced a malformed message
	| 'remote'; // sidecar answered ok:false with its own code/message

/**
 * Stable machine-readable code. Client-side failures are always
 * `BACKEND_UNAVAILABLE` or `PLATFORM_UNSUPPORTED` — the same values as the
 * frozen ToolErrorCode registry in core/types.ts, so a thrown SidecarError
 * maps through the WS2.2 wrapper without degrading to INTERNAL. Remote
 * failures carry the sidecar's own code verbatim (any string, e.g.
 * `INVALID_INPUT`).
 */
export type SidecarErrorCode = 'BACKEND_UNAVAILABLE' | 'PLATFORM_UNSUPPORTED' | (string & Record<never, never>);

/** Every failure mode of {@link SidecarClient} rejects with this class. */
export class SidecarError extends Error {
	/** Stable protocol code (see {@link SidecarErrorCode}). */
	readonly code: SidecarErrorCode;
	/** Fine-grained diagnostic category. */
	readonly kind: SidecarFailureKind;
	/** Tail of the sidecar's stderr, when one was captured. */
	readonly stderr?: string;

	constructor(kind: SidecarFailureKind, code: SidecarErrorCode, message: string, details: {stderr?: string} = {}) {
		super(message);
		this.name = 'SidecarError';
		this.kind = kind;
		this.code = code;
		if (details.stderr !== undefined && details.stderr !== '') {
			this.stderr = details.stderr;
		}
	}
}

/** A spawned sidecar with its stdio narrowed to non-null pipes. */
type AttachedSidecar = {
	proc: SidecarProcess;
	stdin: Writable;
	stdout: Readable;
	stderr: Readable;
};

/** One in-flight request awaiting its correlated response. */
type PendingRequest = {
	method: string;
	timer: unknown;
	resolve: (result: unknown) => void;
	reject: (error: SidecarError) => void;
};

const defaultSpawn: SidecarSpawn = (command, argv, options) => spawnChildProcess(command, argv, options);

const defaultClock: SidecarClock = {
	now: () => Date.now(),
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout(timer: unknown): void {
		clearTimeout(timer as NodeJS.Timeout);
	},
};

const defaultReadFile: SidecarFileReader = async (path) => readFileFromDisk(path);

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

/** Package root: src/platform/win → repo root, dist/platform/win → package root. */
function resolvePackageRoot(): string {
	return dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
}

/**
 * Resolve the default executable under `packageRoot`: the first existing
 * candidate — the packaged dist install first, then the source-tree build
 * — or the packaged path when neither exists, so a missing binary always
 * surfaces the path a published package would ship. Shared with the
 * `auto` probe (platform/select.ts) so the probe never checks a path the
 * client would not spawn.
 */
export function resolveDefaultSidecarPath(packageRoot: string): string {
	const existing = DEFAULT_SIDECAR_PATHS
		.map((relative) => join(packageRoot, relative))
		.find((candidate) => existsSync(candidate));
	return existing ?? join(packageRoot, PACKAGED_SIDECAR_PATH);
}

/**
 * Normalise the pin: an optional `sha256:` prefix and case are tolerated;
 * anything that is not exactly 64 hex chars fails closed, because spawning on
 * a typo'd pin would be worse than refusing to spawn.
 */
function normalizePinnedDigest(raw: string | undefined): string | null {
	if (typeof raw !== 'string') {
		return null;
	}

	const trimmed = raw.trim();
	if (trimmed === '') {
		return null;
	}

	let value = trimmed.toLowerCase();
	if (value.startsWith('sha256:')) {
		value = value.slice('sha256:'.length);
	}

	if (!/^[0-9a-f]{64}$/.test(value)) {
		throw new SidecarError(
			'sha256',
			'BACKEND_UNAVAILABLE',
			`${SIDECAR_SHA256_ENV_VAR} must be a 64-character hex SHA-256 digest (optional "sha256:" prefix); received ${JSON.stringify(trimmed)}.`,
		);
	}

	return value;
}

/** Modifier names that cannot be the registered key of a global hotkey. */
const HOTKEY_MODIFIER_NAMES: ReadonlySet<string> = new Set(['ctrl', 'control', 'alt', 'shift', 'win', 'super', 'meta', 'cmd']);

export class SidecarClient extends EventEmitter {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly spawn: SidecarSpawn;
	private readonly clock: SidecarClock;
	private readonly readFile: SidecarFileReader;
	private child: AttachedSidecar | null = null;
	private spawnPromise: Promise<AttachedSidecar> | null = null;
	private readonly pending = new Map<number, PendingRequest>();
	private respawnTimes: number[] = [];
	private spawnAttempts = 0;
	private nextId = 1;
	private killing: AttachedSidecar | null = null;
	private stdoutBuffer = '';
	private stderrTail = '';

	constructor(options: SidecarClientOptions = {}) {
		super();
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.spawn = options.spawn ?? defaultSpawn;
		this.clock = options.clock ?? defaultClock;
		this.readFile = options.readFile ?? defaultReadFile;
	}

	/** True while a sidecar process is attached (not necessarily healthy). */
	isRunning(): boolean {
		return this.child !== null;
	}

	/**
	 * Send one NDJSON request and await its correlated response. `params`
	 * defaults to `{}` so every line matches the protocol shape
	 * `{"id":N,"method":"...","params":{}}`. Responses for unknown ids —
	 * late, duplicate or unsolicited — are dropped.
	 */
	async request(method: string, params?: Record<string, unknown>, options: {timeoutMs?: number} = {}): Promise<unknown> {
		let child = await this.ensureChild();
		if (this.child !== child) {
			// The child was replaced (crash + watchdog respawn) while this
			// request was being dispatched; re-resolve instead of writing to
			// a dead pipe.
			child = await this.ensureChild();
			if (this.child !== child) {
				throw new SidecarError('exit', 'BACKEND_UNAVAILABLE', 'the sidecar exited while the request was being dispatched.');
			}
		}

		const id = this.nextId;
		this.nextId += 1;
		let payload: string;
		try {
			payload = `${JSON.stringify({id, method, params: params ?? {}})}\n`;
		} catch (error) {
			throw new SidecarError('protocol', 'BACKEND_UNAVAILABLE', `sidecar request "${method}" is not JSON-serializable: ${messageOf(error)}`);
		}

		const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		return new Promise<unknown>((resolve, reject) => {
			const timer = this.clock.setTimeout(() => {
				if (this.pending.delete(id)) {
					reject(new SidecarError(
						'timeout',
						'BACKEND_UNAVAILABLE',
						`sidecar request "${method}" (id ${id}) timed out after ${timeoutMs} ms.`,
						this.stderrDiagnostic(),
					));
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
				reject(new SidecarError('spawn', 'BACKEND_UNAVAILABLE', `failed to write sidecar request "${method}" to stdin: ${messageOf(error)}`));
			}
		});
	}

	/** Liveness probe (`ping`). */
	async ping(): Promise<void> {
		await this.request('ping');
	}

	/** Connected displays (`displays`). */
	async listDisplays(): Promise<SidecarDisplayInfo[]> {
		return this.toDisplayList(await this.request('displays'));
	}

	/**
	 * Screenshot one display, optionally cropped (`capture`). The sidecar
	 * returns base64 PNG plus metadata; `data` is the decoded PNG buffer.
	 * Uses the longer capture deadline.
	 */
	async capture(options: SidecarCaptureOptions = {}): Promise<SidecarCaptureResult> {
		const params: Record<string, unknown> = {};
		if (options.displayId !== undefined) {
			params.displayId = options.displayId;
		}

		if (options.region !== undefined) {
			params.region = options.region;
		}

		return this.toCaptureResult(await this.request('capture', params, {timeoutMs: DEFAULT_CAPTURE_TIMEOUT_MS}));
	}

	/** Move the pointer to physical coordinates (`move`). */
	async move(x: number, y: number): Promise<void> {
		await this.request('move', {x, y});
	}

	/** Click a mouse button (`click`). */
	async click(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await this.request('click', {button});
	}

	/** Press and hold a mouse button (`down`). */
	async down(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await this.request('down', {button});
	}

	/** Release a held mouse button (`up`). */
	async up(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await this.request('up', {button});
	}

	/**
	 * Scroll in a direction by `amount` notches (`scroll`). The native side
	 * takes wheel deltas `{dx, dy}`: 120 per notch, `dy > 0` scrolls up,
	 * `dx > 0` scrolls right (Input.cs).
	 */
	async scroll(direction: ScrollDirection, amount: number): Promise<void> {
		if (!Number.isFinite(amount) || amount <= 0) {
			throw new SidecarError('remote', 'INVALID_PARAMS', `scroll amount must be a positive number of notches; received ${String(amount)}.`);
		}

		const delta = Math.max(1, Math.round(amount)) * WHEEL_DELTA_PER_NOTCH;
		let params: {dx: number; dy: number};
		switch (direction) {
			case 'up': {
				params = {dx: 0, dy: delta};
				break;
			}

			case 'down': {
				params = {dx: 0, dy: -delta};
				break;
			}

			case 'right': {
				params = {dx: delta, dy: 0};
				break;
			}

			case 'left': {
				params = {dx: -delta, dy: 0};
				break;
			}
		}

		await this.request('scroll', params);
	}

	/** Type literal text (`type`). */
	async typeText(text: string): Promise<void> {
		await this.request('type', {text});
	}

	/**
	 * Press a key chord, e.g. `['ctrl', 's']`. The native `key` method takes
	 * ONE key plus an action (`press` | `down` | `up`), so a chord is sent as
	 * down(every modifier, in order) -> press(last key) -> up(modifiers,
	 * reversed). A failed step still releases every modifier already held,
	 * so a modifier never stays stuck down.
	 */
	async pressKey(keys: readonly string[]): Promise<void> {
		const last = keys.at(-1);
		if (last === undefined) {
			throw new Error('pressKey needs at least one key.');
		}

		const held: string[] = [];
		let failure: unknown;
		try {
			for (const modifier of keys.slice(0, -1)) {
				// eslint-disable-next-line no-await-in-loop
				await this.request('key', {key: modifier, action: 'down'});
				held.push(modifier);
			}

			await this.request('key', {key: last, action: 'press'});
		} catch (error) {
			failure = error;
		}

		for (const modifier of held.reverse()) {
			try {
				// eslint-disable-next-line no-await-in-loop
				await this.request('key', {key: modifier, action: 'up'});
			} catch (error) {
				failure ??= error;
			}
		}

		if (failure !== undefined) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw failure;
		}
	}

	/** Open top-level windows (`windows.list`); ids are Win32 hwnds. */
	async listWindows(): Promise<SidecarWindowInfo[]> {
		return this.toWindowList(await this.request('windows.list'));
	}

	/** Bring a window to the foreground by hwnd (`windows.focus`). */
	async focusWindow(id: number): Promise<void> {
		await this.request('windows.focus', {hwnd: id});
	}

	/** Close a window by hwnd, WM_CLOSE semantics (`windows.close`). */
	async closeWindow(id: number): Promise<void> {
		await this.request('windows.close', {hwnd: id});
	}

	/** Minimize a window by hwnd (`windows.minimize`, ShowWindow SW_MINIMIZE). */
	async minimizeWindow(id: number): Promise<void> {
		await this.request('windows.minimize', {hwnd: id});
	}

	/** Restore a minimized/maximized window by hwnd (`windows.restore`, ShowWindow SW_RESTORE). */
	async restoreWindow(id: number): Promise<void> {
		await this.request('windows.restore', {hwnd: id});
	}

	/**
	 * The top-level window under a physical screen point (`windowAtPoint`).
	 * The sidecar climbs `WindowFromPoint` to the GA_ROOT owner, so a point
	 * over a child control is attributed to the application window. The
	 * lookup itself never fails: a point over nothing resolves
	 * `{found:false}` and the caller's allowlist fails closed on it.
	 */
	async windowAtPoint(x: number, y: number): Promise<SidecarWindowAtPoint> {
		return this.toWindowAtPoint(await this.request('windowAtPoint', {x, y}));
	}

	/**
	 * Register a global hotkey from an xdotool-style key string, e.g.
	 * `'ctrl+alt+q'` (`hotkey.register`). The resolved id is the one the
	 * sidecar echoes back in `hotkey` event lines.
	 */
	async registerHotkey(keys: string): Promise<SidecarHotkeyRegistration> {
		// Native contract (Hotkey.cs): {modifiers: "ctrl+alt" | string[] | bitmask, key: string}; the
		// last '+'-separated part is the key, the rest are modifiers.
		const parts = keys.split('+').map((part) => part.trim().toLowerCase()).filter((part) => part !== '');
		const key = parts.at(-1);
		if (key === undefined) {
			throw new SidecarError('remote', 'INVALID_PARAMS', `a hotkey needs a key, e.g. "ctrl+alt+q"; received ${JSON.stringify(keys)}.`);
		}

		// A bare modifier (e.g. "ctrl+", "alt") must never be registered as the global key.
		if (HOTKEY_MODIFIER_NAMES.has(key) || keys.trim().endsWith('+')) {
			throw new SidecarError('remote', 'INVALID_PARAMS', `a hotkey needs a non-modifier key after the modifiers, e.g. "ctrl+alt+q"; received ${JSON.stringify(keys)}.`);
		}

		// `modifiers` goes out as the "ctrl+alt" string form: the native side
		// accepts it on every build (array form needs the ArrayList fix).
		return this.toHotkeyRegistration(await this.request('hotkey.register', {modifiers: parts.slice(0, -1).join('+'), key}));
	}

	/** Remove a previously registered hotkey by id (`hotkey.unregister`). */
	async unregisterHotkey(id: number): Promise<void> {
		await this.request('hotkey.unregister', {id});
	}

	/**
	 * Enumerate UIA elements of a window (`uia.snapshot`, M5a). Bounds come
	 * back in physical screen pixels; `controlTypes` filters before
	 * `maxElements` caps. Uses the longer enumeration deadline.
	 */
	async uiaSnapshot(options: SidecarUiaSnapshotOptions = {}): Promise<SidecarUiaSnapshotResult> {
		const params: Record<string, unknown> = {};
		if (options.hwnd !== undefined) {
			params.hwnd = options.hwnd;
		}

		if (options.maxElements !== undefined) {
			params.maxElements = options.maxElements;
		}

		if (options.controlTypes !== undefined) {
			params.controlTypes = options.controlTypes;
		}

		if (options.query !== undefined) {
			// Native `query` is an OBJECT (Rpc.GetDict drops a bare string
			// silently): the string shorthand is the name-substring filter.
			params.query = typeof options.query === 'string' ? {nameContains: options.query} : options.query;
		}

		return this.toUiaSnapshot(await this.request('uia.snapshot', params, {timeoutMs: DEFAULT_UIA_SNAPSHOT_TIMEOUT_MS}));
	}

	/**
	 * Wait server-side until an element matching `query` exists (`uia.waitFor`,
	 * M5a). The native protocol requires a query OBJECT — a bare string is
	 * not accepted — so a string is sent as the exact-name shorthand
	 * `{name: query}`; a {@link SidecarUiaQuery} object goes through
	 * unchanged (`{nameContains}` for the M1 substring semantics, etc.).
	 * `found:false` after the budget is a normal answer; the request deadline
	 * adds {@link UIA_WAIT_FOR_SLACK_MS} on top of the wait budget so a
	 * punctual answer is never cut off.
	 */
	async uiaWaitFor(query: string | SidecarUiaQuery, timeoutMs: number, options: SidecarUiaWaitForOptions = {}): Promise<SidecarUiaWaitForResult> {
		const nativeQuery: SidecarUiaQuery = typeof query === 'string' ? {name: query} : query;
		const params: Record<string, unknown> = {query: nativeQuery, timeoutMs};
		if (options.hwnd !== undefined) {
			params.hwnd = options.hwnd;
		}

		return this.toUiaWaitFor(await this.request('uia.waitFor', params, {
			timeoutMs: Math.max(DEFAULT_REQUEST_TIMEOUT_MS, timeoutMs + UIA_WAIT_FOR_SLACK_MS),
		}));
	}

	/** The focused UIA element (`uia.focused`, M5a). */
	async uiaFocused(): Promise<SidecarUiaFocusedResult> {
		return this.toUiaFocused(await this.request('uia.focused', {}, {timeoutMs: DEFAULT_UIA_FOCUSED_TIMEOUT_MS}));
	}

	/**
	 * Drive one UIA element by pattern (`uia.invoke`, M5b): `Invoke` for
	 * buttons/links/menu items, `Select` for list/tree items, `Toggle` for
	 * checkboxes, `ExpandCollapse` for trees/combo boxes (`expand:false`
	 * collapses, default expands). The sidecar resolves `runtimeId` (the
	 * array a `uia.snapshot`/`uia.focused` element record carries) and keeps
	 * the element cached briefly, so an act right after a snapshot is fast.
	 */
	async uiaInvoke(runtimeId: readonly number[], pattern: SidecarUiaPattern, options: {expand?: boolean} = {}): Promise<SidecarUiaInvokeResult> {
		const params: Record<string, unknown> = {runtimeId, pattern};
		if (options.expand !== undefined) {
			params.expand = options.expand;
		}

		return this.toUiaInvoke(await this.request('uia.invoke', params, {timeoutMs: DEFAULT_UIA_ACTION_TIMEOUT_MS}));
	}

	/**
	 * Set the text of one UIA element through the Value pattern
	 * (`uia.setValue`, M5b) and read back what the element reports — targets
	 * may coerce or refuse input, so the returned `value` is the post-state,
	 * not an echo of the argument.
	 */
	async uiaSetValue(runtimeId: readonly number[], value: string): Promise<SidecarUiaSetValueResult> {
		return this.toUiaSetValue(await this.request('uia.setValue', {runtimeId, value}, {timeoutMs: DEFAULT_UIA_ACTION_TIMEOUT_MS}));
	}

	/**
	 * Read one live property of one UIA element (`uia.getProperty`, M5b):
	 * name/automationId/controlType are strings, enabled is a boolean,
	 * bounds is a physical-pixel rect or null, and value is the Value-pattern
	 * content (null when the element has no Value support).
	 */
	async uiaGetProperty(runtimeId: readonly number[], property: SidecarUiaPropertyName): Promise<SidecarUiaGetPropertyResult> {
		return this.toUiaGetProperty(property, await this.request('uia.getProperty', {runtimeId, property}, {timeoutMs: DEFAULT_UIA_ACTION_TIMEOUT_MS}));
	}

	/**
	 * Set keyboard focus to one UIA element (`uia.focus`, M5b). The returned
	 * `runtimeId` is the element that actually holds focus afterwards — the
	 * OS can refuse a focus change silently, so compare ids to verify.
	 */
	async uiaFocus(runtimeId: readonly number[]): Promise<SidecarUiaFocusResult> {
		return this.toUiaFocus(await this.request('uia.focus', {runtimeId}, {timeoutMs: DEFAULT_UIA_ACTION_TIMEOUT_MS}));
	}

	/**
	 * OCR a PNG payload (`ocr.recognize`, M5a). Line/word coordinates are
	 * pixels of the submitted image, matching the M1 temp-file pipeline. An
	 * empty `language` means the user-profile default engine.
	 */
	async ocrRecognize(pngBase64: string, language?: string): Promise<SidecarOcrResult> {
		const params: Record<string, unknown> = {pngBase64};
		if (language !== undefined && language !== '') {
			params.language = language;
		}

		return this.toOcrResult(await this.request('ocr.recognize', params, {timeoutMs: DEFAULT_OCR_RECOGNIZE_TIMEOUT_MS}));
	}

	/**
	 * Stop the current sidecar (if any). In-flight requests fail with a typed
	 * `exit` error and the watchdog does NOT respawn; the next request lazily
	 * starts a fresh process.
	 */
	async kill(): Promise<void> {
		const attached = this.child;
		if (attached === null) {
			return;
		}

		this.killing = attached;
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

			this.rejectPending(new SidecarError(
				'exit',
				'BACKEND_UNAVAILABLE',
				'the Windows sidecar did not exit after kill(); detaching it.',
				this.stderrDiagnostic(),
			));
		}

		// A spawn that raced this kill may have landed a new child; stop it too.
		if (this.child !== null && this.child !== attached) {
			await this.kill();
		}
	}

	/**
	 * The attached child, spawning lazily when needed. Throws the typed
	 * platform / rate-limit / sha256 / spawn failures; never spawns on a
	 * non-win32 host or past the watchdog budget.
	 */
	private async ensureChild(): Promise<AttachedSidecar> {
		if (this.platform !== 'win32') {
			throw new SidecarError('platform', 'PLATFORM_UNSUPPORTED', `the Windows sidecar is not available on ${this.platform}; only win32 is supported.`);
		}

		if (this.child !== null) {
			return this.child;
		}

		this.pruneRespawnWindow();
		if (this.respawnTimes.length >= MAX_RESPAWNS_PER_WINDOW) {
			const oldest = this.respawnTimes[0];
			const retryInMs = oldest === undefined ? RESPAWN_WINDOW_MS : Math.max(1, oldest + RESPAWN_WINDOW_MS - this.clock.now());
			throw new SidecarError(
				'respawn-limit',
				'BACKEND_UNAVAILABLE',
				`the Windows sidecar was respawned ${MAX_RESPAWNS_PER_WINDOW} times within the last ${RESPAWN_WINDOW_MS} ms and is refusing to spawn again; retry in about ${Math.ceil(retryInMs / 1000)} s.`,
			);
		}

		return this.ensureSpawnPromise();
	}

	/** Single-flight spawn guard: concurrent callers share one spawn. */
	private async ensureSpawnPromise(): Promise<AttachedSidecar> {
		if (this.spawnPromise === null) {
			this.spawnPromise = this.startSidecar().finally(() => {
				this.spawnPromise = null;
			});
		}

		return this.spawnPromise;
	}

	/**
	 * Verify the pin, spawn, and wire the handlers. Every spawn after the
	 * first counts toward the watchdog budget; a refused SHA-256 check never
	 * spawns and therefore never counts.
	 */
	private async startSidecar(): Promise<AttachedSidecar> {
		this.spawnAttempts += 1;
		const exePath = this.resolveExePath();
		await this.verifyPinnedDigest(exePath);
		if (this.spawnAttempts > 1) {
			this.pruneRespawnWindow();
			this.respawnTimes.push(this.clock.now());
		}

		const proc = this.spawn(exePath, [], {windowsHide: true, stdio: 'pipe'});
		const attached = this.attach(proc);
		this.child = attached;
		return attached;
	}

	/**
	 * Configured executable: the {@link SIDECAR_PATH_ENV_VAR} override
	 * verbatim, else the first default candidate that exists (resolved per
	 * spawn, so building the sidecar after startup is picked up too).
	 */
	private resolveExePath(): string {
		const raw = this.env[SIDECAR_PATH_ENV_VAR];
		const configured = typeof raw === 'string' ? raw.trim() : '';
		if (configured !== '') {
			return configured;
		}

		return resolveDefaultSidecarPath(resolvePackageRoot());
	}

	/** Refuse to spawn unless the binary matches the configured SHA-256 pin (when one is set). */
	private async verifyPinnedDigest(exePath: string): Promise<void> {
		const expected = normalizePinnedDigest(this.env[SIDECAR_SHA256_ENV_VAR]);
		if (expected === null) {
			return;
		}

		let bytes: Buffer;
		try {
			bytes = await this.readFile(exePath);
		} catch (error) {
			throw new SidecarError('sha256', 'BACKEND_UNAVAILABLE', `cannot read the sidecar binary for SHA-256 verification: ${exePath} (${messageOf(error)})`);
		}

		const actual = createHash('sha256').update(bytes).digest('hex');
		if (actual !== expected) {
			throw new SidecarError(
				'sha256',
				'BACKEND_UNAVAILABLE',
				`sidecar binary SHA-256 mismatch for ${exePath}: expected ${expected}, got ${actual}; refusing to spawn. Point ${SIDECAR_SHA256_ENV_VAR} at the published digest or clear it to skip verification.`,
			);
		}
	}

	/** Validate piped stdio and wire the stream/process handlers. */
	private attach(proc: SidecarProcess): AttachedSidecar {
		const {stdin, stdout, stderr} = proc;
		if (stdin === null || stdout === null || stderr === null) {
			try {
				proc.kill();
			} catch {
				// Already dead: nothing to clean up.
			}

			throw new SidecarError('spawn', 'BACKEND_UNAVAILABLE', 'the sidecar process was spawned without piped stdio; expected stdin/stdout/stderr pipes.');
		}

		const attached: AttachedSidecar = {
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

	/** Classify one stdout line: event, response, or protocol noise. */
	private handleLine(line: string): void {
		if (line.trim() === '') {
			return;
		}

		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			this.emit('sidecar-protocol', `unparseable stdout line: ${snippetOf(line)}`);
			return;
		}

		if (!isRecord(message)) {
			this.emit('sidecar-protocol', `stdout line is not a JSON object: ${snippetOf(line)}`);
			return;
		}

		// Event lines carry their own `event` name and may also carry an id
		// (e.g. the hotkey id), so they must be routed before response
		// correlation — an event id can collide with a request id.
		if (typeof message.event === 'string' && message.ok === undefined) {
			const eventLine: SidecarEventLine = {...message, event: message.event};
			this.emit('sidecar-event', eventLine);
			this.emit(`sidecar-event:${eventLine.event}`, eventLine);
			return;
		}

		if (typeof message.id === 'number' && typeof message.ok === 'boolean') {
			this.settlePending(message.id, message);
			return;
		}

		this.emit('sidecar-protocol', `stdout line is neither an event nor a response: ${snippetOf(line)}`);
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
			entry.reject(new SidecarError('remote', error.code, error.message));
			return;
		}

		entry.reject(new SidecarError(
			'protocol',
			'BACKEND_UNAVAILABLE',
			`sidecar response for "${entry.method}" (id ${id}) is ok:false without a well-formed error object.`,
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
	private handleExit(attached: AttachedSidecar, code: number | null, signal: NodeJS.Signals | null): void {
		if (this.child !== attached) {
			// Stale event from a superseded generation.
			return;
		}

		this.child = null;
		const wasKilled = this.killing === attached;
		if (wasKilled) {
			this.killing = null;
		}

		const pendingCount = this.pending.size;
		if (pendingCount > 0) {
			this.rejectPending(new SidecarError(
				'exit',
				'BACKEND_UNAVAILABLE',
				`the Windows sidecar ${wasKilled ? 'was stopped by kill()' : 'exited unexpectedly'} (code=${code === null ? 'unknown' : `${code}`}${signal === null ? '' : `, signal=${signal}`}) while ${pendingCount} request(s) were pending.`,
				this.stderrDiagnostic(),
			));
		}

		if (wasKilled) {
			this.emit('sidecar-exit', {code, signal, expected: true});
			return;
		}

		this.pruneRespawnWindow();
		if (this.respawnTimes.length >= MAX_RESPAWNS_PER_WINDOW) {
			this.emit('sidecar-exit', {
				code,
				signal,
				expected: false,
				respawned: false,
				rateLimited: true,
			});
			return;
		}

		this.emit('sidecar-exit', {
			code,
			signal,
			expected: false,
			respawned: true,
		});
		void this.ensureSpawnPromise().catch((error: unknown) => {
			this.emit('sidecar-respawn-failed', error instanceof SidecarError ? error.message : messageOf(error));
		});
	}

	/** child_process 'error' (e.g. ENOENT): terminal for this generation; reported, never auto-respawned. */
	private handleError(attached: AttachedSidecar, error: Error): void {
		if (this.child !== attached) {
			return;
		}

		this.child = null;
		this.rejectPending(new SidecarError(
			'spawn',
			'BACKEND_UNAVAILABLE',
			`the Windows sidecar failed to start or was lost: ${messageOf(error)}`,
			this.stderrDiagnostic(),
		));
	}

	/** Fail every in-flight request with the same typed error. */
	private rejectPending(error: SidecarError): void {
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

	/** Map and validate a `displays` result. */
	private toDisplayList(raw: unknown): SidecarDisplayInfo[] {
		if (!Array.isArray(raw)) {
			throw this.protocolError('displays', 'expected an array of display records');
		}

		return raw.map((entry) => {
			if (!isRecord(entry)) {
				throw this.protocolError('displays', 'a display record is not an object');
			}

			const {id, name, x, y, width, height, scale, primary} = entry;
			if (!isFiniteNumber(id) || typeof name !== 'string'
				|| !isFiniteNumber(x) || !isFiniteNumber(y)
				|| !isFiniteNumber(width) || !isFiniteNumber(height)
				|| !isFiniteNumber(scale) || typeof primary !== 'boolean') {
				throw this.protocolError('displays', 'a display record is missing fields or has malformed ones');
			}

			return {
				id,
				name,
				x,
				y,
				width,
				height,
				scale,
				primary,
			};
		});
	}

	/** Map and validate a `capture` result, decoding `pngBase64`. */
	private toCaptureResult(raw: unknown): SidecarCaptureResult {
		if (!isRecord(raw)) {
			throw this.protocolError('capture', 'expected a capture record');
		}

		const {width, height, origin, scale, displayId, pngBase64} = raw;
		if (!isFiniteNumber(width) || !isFiniteNumber(height) || !isFiniteNumber(scale) || !isFiniteNumber(displayId)) {
			throw this.protocolError('capture', 'the capture record has malformed width/height/scale/displayId');
		}

		if (!isRecord(origin) || !isFiniteNumber(origin.x) || !isFiniteNumber(origin.y)) {
			throw this.protocolError('capture', 'the capture origin must be an {x, y} pair of numbers');
		}

		if (typeof pngBase64 !== 'string' || pngBase64 === '') {
			throw this.protocolError('capture', 'the capture record has no pngBase64 payload');
		}

		const data = Buffer.from(pngBase64, 'base64');
		if (data.length === 0) {
			throw this.protocolError('capture', 'the pngBase64 payload decoded to zero bytes');
		}

		return {
			data,
			width,
			height,
			origin: {x: origin.x, y: origin.y},
			scale,
			displayId,
		};
	}

	/** Map and validate a `windows.list` result. */
	private toWindowList(raw: unknown): SidecarWindowInfo[] {
		if (!Array.isArray(raw)) {
			throw this.protocolError('windows.list', 'expected an array of window records');
		}

		return raw.map((entry) => {
			if (!isRecord(entry) || !isFiniteNumber(entry.hwnd) || typeof entry.title !== 'string') {
				throw this.protocolError('windows.list', 'a window record must have a numeric hwnd and a string title');
			}

			// Native record: {hwnd, title, pid, exe|null}.
			const info: SidecarWindowInfo = {id: entry.hwnd, title: entry.title};
			if (isFiniteNumber(entry.pid)) {
				info.pid = entry.pid;
			}

			if (typeof entry.exe === 'string' && entry.exe !== '') {
				info.exe = entry.exe;
				info.process = entry.exe.split(/[\\/]/u).at(-1) ?? entry.exe;
			}

			return info;
		});
	}

	/** Map and validate a `windowAtPoint` result. */
	private toWindowAtPoint(raw: unknown): SidecarWindowAtPoint {
		if (!isRecord(raw) || typeof raw.found !== 'boolean') {
			throw this.protocolError('windowAtPoint', 'expected a record with a boolean "found"');
		}

		if (!raw.found) {
			return {found: false};
		}

		const {hwnd, title, pid, exe} = raw;
		if (!isFiniteNumber(hwnd) || typeof title !== 'string' || !isFiniteNumber(pid)) {
			throw this.protocolError('windowAtPoint', 'a found window record must have numeric hwnd/pid and a string title');
		}

		if (typeof exe !== 'string' && exe !== null) {
			throw this.protocolError('windowAtPoint', 'the window exe must be a string or null');
		}

		return {
			found: true,
			hwnd,
			title,
			pid,
			exe,
		};
	}

	/** Map and validate a `hotkey.register` result. */
	private toHotkeyRegistration(raw: unknown): SidecarHotkeyRegistration {
		if (!isRecord(raw) || !isFiniteNumber(raw.id)) {
			throw this.protocolError('hotkey.register', 'expected a record with a numeric id');
		}

		return {id: raw.id};
	}

	/**
	 * Bounded UIA text field: null/undefined tolerated (UIA nulls are
	 * routine — the M1 rows already coerce them), wrong types and absurd
	 * lengths are protocol errors.
	 */
	private uiaText(method: string, field: string, value: unknown): string {
		if (value === null || value === undefined) {
			return '';
		}

		if (typeof value !== 'string') {
			throw this.protocolError(method, `an element ${field} must be a string or null`);
		}

		if (value.length > MAX_UIA_TEXT_LENGTH) {
			throw this.protocolError(method, `an element ${field} exceeds ${MAX_UIA_TEXT_LENGTH} characters`);
		}

		return value;
	}

	/**
	 * Validate one `runtimeId` value: the non-empty integer array the C#
	 * sidecar reports for every UIA element (e.g. `[42,2363836]`) and
	 * requires back on every act method (`RequireRuntimeId` rejects the same
	 * shapes on its input). A non-array, an empty array or a non-integer
	 * entry in a response can only be a malformed message — a protocol
	 * error, never a fallback.
	 */
	private toRuntimeIdArray(method: string, value: unknown): number[] {
		if (!Array.isArray(value) || value.length === 0) {
			throw this.protocolError(method, 'a runtimeId must be a non-empty array of integers');
		}

		const runtimeId: number[] = [];
		for (const entry of value) {
			if (typeof entry !== 'number' || !Number.isInteger(entry)) {
				throw this.protocolError(method, 'a runtimeId entry must be an integer');
			}

			runtimeId.push(entry);
		}

		return runtimeId;
	}

	/** Map and validate one UIA element record (shared by snapshot and focused). */
	private toUiaElement(method: string, raw: unknown): SidecarUiaElement {
		if (!isRecord(raw)) {
			throw this.protocolError(method, 'an element record is not an object');
		}

		const {runtimeId, name, controlType, localizedControlType, automationId, bounds, enabled, hwnd} = raw;
		// Uia.cs emits `runtimeId:null` when UIA cannot report one and
		// `bounds:null` for empty/unreadable rects; both are valid rows.
		const validatedRuntimeId = runtimeId === null ? null : this.toRuntimeIdArray(method, runtimeId);
		if (!isFiniteNumber(hwnd)) {
			throw this.protocolError(method, 'an element record needs a numeric hwnd field');
		}

		let validatedBounds: SidecarRect | null = null;
		if (bounds !== null) {
			if (!isRecord(bounds) || !isFiniteNumber(bounds.x) || !isFiniteNumber(bounds.y)
				|| !isFiniteNumber(bounds.width) || !isFiniteNumber(bounds.height)) {
				throw this.protocolError(method, 'an element bounds record must be {x, y, width, height} numbers or null');
			}

			validatedBounds = {
				x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
			};
		}

		if (typeof enabled !== 'boolean') {
			throw this.protocolError(method, 'an element enabled field must be a boolean');
		}

		return {
			runtimeId: validatedRuntimeId,
			name: this.uiaText(method, 'name', name),
			controlType: this.uiaText(method, 'controlType', controlType),
			localizedControlType: this.uiaText(method, 'localizedControlType', localizedControlType),
			automationId: this.uiaText(method, 'automationId', automationId),
			bounds: validatedBounds,
			enabled,
			hwnd,
		};
	}

	/** Map and validate a `uia.snapshot` result. */
	private toUiaSnapshot(raw: unknown): SidecarUiaSnapshotResult {
		if (!isRecord(raw)) {
			throw this.protocolError('uia.snapshot', 'expected a snapshot record');
		}

		if (!Array.isArray(raw.elements)) {
			throw this.protocolError('uia.snapshot', 'the snapshot record has no elements array');
		}

		if (raw.elements.length > MAX_SNAPSHOT_ELEMENTS) {
			throw this.protocolError('uia.snapshot', `the snapshot returned more than ${MAX_SNAPSHOT_ELEMENTS} elements`);
		}

		// Uia.cs reports the snapshotted window as `root.hwnd`; a top-level
		// `hwnd` is the pre-contract shape and stays accepted as a fallback.
		const hwnd = isRecord(raw.root) && isFiniteNumber(raw.root.hwnd) ? raw.root.hwnd : raw.hwnd;
		if (!isFiniteNumber(hwnd)) {
			throw this.protocolError('uia.snapshot', 'the snapshot record has no numeric root.hwnd');
		}

		if (raw.truncated !== undefined && typeof raw.truncated !== 'boolean') {
			throw this.protocolError('uia.snapshot', 'the snapshot truncated flag must be a boolean');
		}

		return {
			elements: raw.elements.map((entry) => this.toUiaElement('uia.snapshot', entry)),
			hwnd,
			truncated: raw.truncated === true,
		};
	}

	/** Map and validate a `uia.waitFor` result. */
	private toUiaWaitFor(raw: unknown): SidecarUiaWaitForResult {
		if (!isRecord(raw) || typeof raw.found !== 'boolean') {
			throw this.protocolError('uia.waitFor', 'expected a record with a boolean "found"');
		}

		if (raw.matchName !== undefined && raw.matchName !== null && typeof raw.matchName !== 'string') {
			throw this.protocolError('uia.waitFor', 'matchName must be a string or null');
		}

		if (raw.hwnd !== undefined && raw.hwnd !== null && !isFiniteNumber(raw.hwnd)) {
			throw this.protocolError('uia.waitFor', 'hwnd must be a number or null');
		}

		return {
			found: raw.found,
			matchName: typeof raw.matchName === 'string' ? raw.matchName : null,
			hwnd: isFiniteNumber(raw.hwnd) ? raw.hwnd : null,
		};
	}

	/** Map and validate a `uia.focused` result. */
	private toUiaFocused(raw: unknown): SidecarUiaFocusedResult {
		if (!isRecord(raw)) {
			throw this.protocolError('uia.focused', 'expected a record with an "element"');
		}

		// `{found:false, element:null}` is a normal "nothing focused" answer.
		if (raw.element === null || (raw.element === undefined && raw.found === false)) {
			return {element: null};
		}

		return {element: this.toUiaElement('uia.focused', raw.element)};
	}

	/** Map and validate a `uia.invoke` result. */
	private toUiaInvoke(raw: unknown): SidecarUiaInvokeResult {
		if (!isRecord(raw) || raw.invoked !== true) {
			throw this.protocolError('uia.invoke', 'expected a record with invoked:true');
		}

		const {pattern} = raw;
		if (pattern !== 'Invoke' && pattern !== 'Select' && pattern !== 'Toggle' && pattern !== 'ExpandCollapse') {
			throw this.protocolError('uia.invoke', 'the pattern must be Invoke, Select, Toggle or ExpandCollapse');
		}

		if (pattern === 'ExpandCollapse') {
			if (typeof raw.expand !== 'boolean') {
				throw this.protocolError('uia.invoke', 'an ExpandCollapse result must carry a boolean "expand"');
			}

			return {invoked: true, pattern, expand: raw.expand};
		}

		return {invoked: true, pattern};
	}

	/** Map and validate a `uia.setValue` result (the read-back value). */
	private toUiaSetValue(raw: unknown): SidecarUiaSetValueResult {
		if (!isRecord(raw)) {
			throw this.protocolError('uia.setValue', 'expected a record with a string "value"');
		}

		const {value} = raw;
		if (typeof value !== 'string') {
			throw this.protocolError('uia.setValue', 'the read-back "value" must be a string');
		}

		if (value.length > MAX_UIA_TEXT_LENGTH) {
			throw this.protocolError('uia.setValue', `the read-back value exceeds ${MAX_UIA_TEXT_LENGTH} characters`);
		}

		return {value};
	}

	/** Map and validate a `uia.getProperty` result against the requested property. */
	private toUiaGetProperty(property: SidecarUiaPropertyName, raw: unknown): SidecarUiaGetPropertyResult {
		if (!isRecord(raw) || raw.property !== property) {
			throw this.protocolError('uia.getProperty', `expected a record echoing the requested "${property}" property`);
		}

		const {value} = raw;
		if (property === 'name' || property === 'automationId' || property === 'controlType') {
			return {property, value: this.uiaText('uia.getProperty', property, value)};
		}

		if (property === 'value') {
			if (value !== null && typeof value !== 'string') {
				throw this.protocolError('uia.getProperty', 'the "value" value must be a string or null');
			}

			if (value !== null && value.length > MAX_UIA_TEXT_LENGTH) {
				throw this.protocolError('uia.getProperty', `the "value" value exceeds ${MAX_UIA_TEXT_LENGTH} characters`);
			}

			return {property, value};
		}

		if (property === 'enabled') {
			if (typeof value !== 'boolean') {
				throw this.protocolError('uia.getProperty', 'the "enabled" value must be a boolean');
			}

			return {property, value};
		}

		// property === 'bounds'
		if (value === null) {
			return {property, value: null};
		}

		if (!isRecord(value) || !isFiniteNumber(value.x) || !isFiniteNumber(value.y)
			|| !isFiniteNumber(value.width) || !isFiniteNumber(value.height)) {
			throw this.protocolError('uia.getProperty', 'the "bounds" value must be {x, y, width, height} numbers or null');
		}

		return {
			property,
			value: {
				x: value.x, y: value.y, width: value.width, height: value.height,
			},
		};
	}

	/** Map and validate a `uia.focus` result (the focused element's runtime id). */
	private toUiaFocus(raw: unknown): SidecarUiaFocusResult {
		if (!isRecord(raw)) {
			throw this.protocolError('uia.focus', 'expected a record with a runtimeId array');
		}

		return {runtimeId: this.toRuntimeIdArray('uia.focus', raw.runtimeId)};
	}

	/** Map and validate an `ocr.recognize` result; boxes are pixels of the submitted PNG. */
	private toOcrResult(raw: unknown): SidecarOcrResult {
		if (!isRecord(raw)) {
			throw this.protocolError('ocr.recognize', 'expected an OCR record');
		}

		const {text, language_used, available_languages, lines} = raw;
		if (typeof text !== 'string') {
			throw this.protocolError('ocr.recognize', 'the OCR record has no string "text"');
		}

		if (text.length > MAX_OCR_TEXT_LENGTH) {
			throw this.protocolError('ocr.recognize', `the OCR text exceeds ${MAX_OCR_TEXT_LENGTH} characters`);
		}

		if (language_used !== undefined && language_used !== null && typeof language_used !== 'string') {
			throw this.protocolError('ocr.recognize', 'language_used must be a string or null');
		}

		if (available_languages !== undefined && !Array.isArray(available_languages)) {
			throw this.protocolError('ocr.recognize', 'available_languages must be an array of language tags');
		}

		const languages: string[] = [];
		if (Array.isArray(available_languages)) {
			for (const tag of available_languages) {
				if (typeof tag !== 'string') {
					throw this.protocolError('ocr.recognize', 'an available_languages entry is not a string');
				}

				languages.push(tag);
			}
		}

		if (!Array.isArray(lines)) {
			throw this.protocolError('ocr.recognize', 'the OCR record has no lines array');
		}

		if (lines.length > MAX_OCR_LINES) {
			throw this.protocolError('ocr.recognize', `the OCR result has more than ${MAX_OCR_LINES} lines`);
		}

		return {
			text,
			language_used: typeof language_used === 'string' ? language_used : null,
			available_languages: languages,
			lines: lines.map((line) => this.toOcrLine(line)),
		};
	}

	/** Map and validate one OCR line record. */
	private toOcrLine(raw: unknown): SidecarOcrLine {
		if (!isRecord(raw)) {
			throw this.protocolError('ocr.recognize', 'an OCR line is not an object');
		}

		if (typeof raw.text !== 'string') {
			throw this.protocolError('ocr.recognize', 'an OCR line has no string "text"');
		}

		if (!Array.isArray(raw.words)) {
			throw this.protocolError('ocr.recognize', 'an OCR line has no words array');
		}

		if (raw.words.length > MAX_OCR_WORDS_PER_LINE) {
			throw this.protocolError('ocr.recognize', `an OCR line has more than ${MAX_OCR_WORDS_PER_LINE} words`);
		}

		return {
			text: raw.text,
			...this.toOcrBox(raw, 'line'),
			words: raw.words.map((word) => this.toOcrWord(word)),
		};
	}

	/** Validate an {x, y, width, height} pixel box on an OCR line/word record. */
	private toOcrBox(raw: Record<string, unknown>, kind: 'line' | 'word'): SidecarRect {
		const {x, y, width, height} = raw;
		if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
			throw this.protocolError('ocr.recognize', `an OCR ${kind} box must be {x, y, width, height} numbers`);
		}

		return {
			x, y, width, height,
		};
	}

	/** Map and validate one OCR word record. */
	private toOcrWord(raw: unknown): SidecarOcrWord {
		if (!isRecord(raw) || typeof raw.text !== 'string') {
			throw this.protocolError('ocr.recognize', 'an OCR word must be an object with a string "text"');
		}

		return {text: raw.text, ...this.toOcrBox(raw, 'word')};
	}

	private protocolError(method: string, detail: string): SidecarError {
		return new SidecarError('protocol', 'BACKEND_UNAVAILABLE', `the sidecar "${method}" response is malformed: ${detail}.`, this.stderrDiagnostic());
	}
}
