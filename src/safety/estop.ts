/**
 * E-stop: the operator's OFF switch for the whole server (M6 / WS6.2).
 *
 * Three triggers, one latch:
 *
 * - HOTKEY — `COMPUTER_USE_ESTOP_HOTKEY` (default `ctrl+alt+q`; the
 *   spellings `''`, `off`, `none` and `disabled` disable it) driven
 *   through an injectable {@link EstopHotkeyWiring}. {@link
 *   createSidecarHotkeyWiring} adapts the Windows sidecar: it matches
 *   `sidecar-event:hotkey` lines by registration id, re-registers
 *   after an unexpected `sidecar-exit`, and unregisters/kills its
 *   client on close.
 * - STOP FILE — `~/.computer-use-mcp/STOP` by default, overridable via
 *   `COMPUTER_USE_ESTOP_STOP_FILE` with `~` expanded. The human drops
 *   the file; every engage also (re)writes it so the process stays
 *   resumable.
 * - SIGBREAK (Ctrl+Break) — win32 only, through an injectable emitter.
 *
 * The 200 ms halt guarantee needs NO timers: the step hook calls
 * {@link Estop.checkpoint} synchronously at every step boundary, and a
 * checkpoint is one `existsSync` away from refusing the call. The
 * 50 ms poll is only a backstop for steps that run long between
 * checkpoints — it engages the latch and fires `onStop` on its own.
 *
 * Resume is HUMAN-ONLY: the stop file must be RENAMED onto its
 * `<stop>.resumed` marker ({@link Estop.resumeByRenamingStopFile});
 * deleting the stop file alone keeps the latch engaged. A consumed
 * marker is unlinked, and a fresh engage drops any stale marker so an
 * old one can never auto-resume a new stop.
 *
 * {@link getProcessEstop} is the hook entry point: a lazily created
 * UNARMED singleton whose checkpoint is a no-op until serve installs
 * the real one with {@link installProcessEstop}.
 *
 * Framework-light: node builtins plus type-only sidecar imports; every
 * dependency (clock, file probe, signals, platform, hotkey wiring) is
 * injectable, so unit tests run with no real timers and no real
 * signals.
 */

import {
	existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import type {SidecarEventLine, SidecarHotkeyRegistration} from '../platform/win/sidecarClient.js';

// ─── Configuration ──────────────────────────────────────────────────────────────

/** Env var that selects the e-stop hotkey (see {@link parseEstopHotkey}). */
export const ESTOP_HOTKEY_ENV = 'COMPUTER_USE_ESTOP_HOTKEY';

/** Env var that selects the stop file (see {@link parseEstopStopFile}). */
export const ESTOP_STOP_FILE_ENV = 'COMPUTER_USE_ESTOP_STOP_FILE';

/** The default hotkey; the value shown in `system_info`. */
export const DEFAULT_ESTOP_HOTKEY = 'ctrl+alt+q';

/** Stop-file poll cadence (the backstop; see the module header). */
export const STOP_FILE_POLL_MS = 50;

/** Suffix that turns the stop file into the human resume marker. */
export const ESTOP_RESUME_MARKER_SUFFIX = '.resumed';

/** Spellings of COMPUTER_USE_ESTOP_HOTKEY that disable the hotkey trigger. */
const HOTKEY_DISABLED_VALUES: ReadonlySet<string> = new Set(['', 'off', 'none', 'disabled']);

/**
 * Parse COMPUTER_USE_ESTOP_HOTKEY: absent → the default {@link
 * DEFAULT_ESTOP_HOTKEY}; an empty string or `off`/`none`/`disabled`
 * (case-insensitive) → `null` (hotkey trigger disabled); anything else
 * → the trimmed value, verbatim, for the wiring to interpret.
 */
export function parseEstopHotkey(raw: string | undefined): string | null {
	if (raw === undefined) {
		return DEFAULT_ESTOP_HOTKEY;
	}

	const value = raw.trim();
	if (HOTKEY_DISABLED_VALUES.has(value.toLowerCase())) {
		return null;
	}

	return value;
}

/** The default stop-file location: `~/.computer-use-mcp/STOP`. */
function defaultStopFilePath(): string {
	return join(homedir(), '.computer-use-mcp', 'STOP');
}

/**
 * Expand a leading `~` (`~` alone, `~/…`, `~\…`) onto the user's home
 * directory; every other path is returned verbatim. Only the FIRST
 * character is special — `~other/STOP` is somebody else's home and none
 * of our business.
 */
export function expandHomePath(path: string): string {
	if (path !== '~' && !path.startsWith('~/') && !path.startsWith('~\\')) {
		return path;
	}

	if (path === '~') {
		return homedir();
	}

	return join(homedir(), path.slice(2));
}

/**
 * Parse COMPUTER_USE_ESTOP_STOP_FILE: absent or blank → the default
 * `~/.computer-use-mcp/STOP`; otherwise the trimmed value with `~`
 * expanded.
 */
export function parseEstopStopFile(raw: string | undefined): string {
	if (raw === undefined) {
		return defaultStopFilePath();
	}

	const value = raw.trim();
	return value === '' ? defaultStopFilePath() : expandHomePath(value);
}

/** The resume marker that corresponds to a stop file: `<stop>.resumed`. */
export function estopResumeMarkerPath(stopFile: string): string {
	return `${stopFile}${ESTOP_RESUME_MARKER_SUFFIX}`;
}

/** Clamp the poll cadence: a junk override must never disable the backstop. */
function normalizePollMs(ms: number | undefined): number {
	return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : STOP_FILE_POLL_MS;
}

// ─── The stop state ──────────────────────────────────────────────────────────────

/** Which trigger engaged the stop. */
export type EstopSource = 'hotkey' | 'stop-file' | 'signal';

/**
 * The latched stop, frozen at engage time: what fired it, when (epoch
 * ms from the estop's clock) and free-form trigger context (the hotkey
 * keys, the stop-file path, the signal name).
 */
export type EstopStopState = {
	source: EstopSource;
	at: number;
	detail?: string | undefined;
};

/**
 * Thrown by {@link Estop.checkpoint} while the stop is engaged. The
 * `stop` field carries the latched {@link EstopStopState} so callers
 * can report which trigger halted the session.
 */
export class EstopError extends Error {
	/** The latched stop that caused this refusal. */
	readonly stop: EstopStopState;

	constructor(stop: EstopStopState) {
		super(`e-stop engaged by ${stop.source}${stop.detail === undefined ? '' : ` (${stop.detail})`}`
			+ ` at ${new Date(stop.at).toISOString()}: the operator halted this server.`
			+ ' Do not retry; ask the user to resume it (rename the stop file onto its .resumed marker).');
		this.name = 'EstopError';
		this.stop = stop;
	}
}

// ─── Injectable dependencies ─────────────────────────────────────────────────────

/**
 * Injectable clock: wall time plus cancellable timers, so the poll
 * backstop is testable without real timers. The default's timers are
 * unref'd — a safety poll must never keep the event loop alive.
 */
export type EstopClock = {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
};

const defaultClock: EstopClock = {
	now: () => Date.now(),
	setTimeout(callback, ms) {
		const timer: NodeJS.Timeout = setTimeout(callback, ms);
		timer.unref();
		return timer;
	},
	clearTimeout(timer) {
		clearTimeout(timer as NodeJS.Timeout);
	},
};

/**
 * Injectable signal emitter; the real `process` satisfies it. Only
 * SIGBREAK is ever wired, and only on win32.
 */
export type EstopSignalEmitter = {
	on(event: 'SIGBREAK', listener: () => void): unknown;
	removeListener(event: 'SIGBREAK', listener: () => void): unknown;
};

const defaultSignals: EstopSignalEmitter = {
	on: (event, listener) => process.on(event, listener),
	removeListener: (event, listener) => process.removeListener(event, listener),
};

// ─── Hotkey wiring ──────────────────────────────────────────────────────────────

/**
 * The hotkey trigger plumbing. The estop calls `register(keys)` when
 * armed (skipped when the resolved keys are `null`) and `unregister()`
 * on close; `close`, when the wiring provides one, is the teardown hook
 * where the sidecar factory kills its client.
 */
export type EstopHotkeyWiring = {
	/** Arm the hotkey trigger for these keys; best-effort, may be async. */
	register: (keys: string) => void | Promise<void>;
	/** Best-effort removal of the current registration; may be async. */
	unregister: () => void | Promise<void>;
	/** Optional teardown beyond unregister; the sidecar wiring kills its client. */
	close?: (() => void) | undefined;
};

/**
 * The slice of `SidecarClient` the wiring consumes — structural, so
 * the real client needs no adapter and tests can use a fake.
 */
export type EstopSidecarClient = {
	on(event: 'sidecar-event:hotkey', listener: (line: SidecarEventLine) => void): unknown;
	on(event: 'sidecar-exit', listener: (payload: Record<string, unknown>) => void): unknown;
	removeListener(event: 'sidecar-event:hotkey', listener: (line: SidecarEventLine) => void): unknown;
	removeListener(event: 'sidecar-exit', listener: (payload: Record<string, unknown>) => void): unknown;
	registerHotkey(keys: string): Promise<SidecarHotkeyRegistration>;
	unregisterHotkey(id: number): Promise<void>;
	kill(): Promise<void>;
};

/** Options for {@link createSidecarHotkeyWiring}. */
export type SidecarHotkeyWiringOptions = {
	/**
	 * Called with the registered keys when OUR hotkey fires (matched by
	 * registration id — another hotkey on the same sidecar is not ours).
	 */
	onHotkey: (keys: string) => void;
};

/**
 * Adapt a Windows sidecar client into an {@link EstopHotkeyWiring}:
 *
 * - `register` stores the sidecar's registration id and matches only
 *   `sidecar-event:hotkey` lines carrying that id.
 * - An UNEXPECTED `sidecar-exit` (respawn or rate-limit) re-registers,
 *   tracking the respawned sidecar's new id; an expected exit (our
 *   kill/close) never does.
 * - `close` removes both listeners, unregisters best-effort and kills
 *   the sidecar client.
 */
export function createSidecarHotkeyWiring(client: EstopSidecarClient, options: SidecarHotkeyWiringOptions): EstopHotkeyWiring {
	const {onHotkey} = options;
	let id: number | null = null;
	let keys: string | null = null;
	let closed = false;

	const hotkeyListener = (line: SidecarEventLine): void => {
		// Match by registration id: other hotkeys on the same sidecar
		// must not stop the server.
		if (id === null || keys === null) {
			return;
		}

		if (typeof line.id === 'number' && line.id === id) {
			onHotkey(keys);
		}
	};

	const exitListener = (payload: Record<string, unknown>): void => {
		if (closed || keys === null || payload.expected === true) {
			return;
		}

		// Unexpected exit: the registration died with the process, so
		// register again on the respawned sidecar and track the new id.
		void client.registerHotkey(keys).then((registration) => {
			if (!closed) {
				id = registration.id;
			}
		}, () => {
			// Best-effort: the next unexpected exit retries.
		});
	};

	client.on('sidecar-event:hotkey', hotkeyListener);
	client.on('sidecar-exit', exitListener);

	async function register(nextKeys: string): Promise<void> {
		const registration = await client.registerHotkey(nextKeys);
		keys = nextKeys;
		id = registration.id;
	}

	async function unregister(): Promise<void> {
		if (id === null) {
			return;
		}

		const currentId = id;
		id = null;
		await client.unregisterHotkey(currentId);
	}

	function close(): void {
		if (closed) {
			return;
		}

		closed = true;
		client.removeListener('sidecar-event:hotkey', hotkeyListener);
		client.removeListener('sidecar-exit', exitListener);
		void unregister().catch(() => {
			// Best-effort: the kill below is the actual teardown.
		});
		try {
			void client.kill().catch(() => {
				// Best-effort teardown of the sidecar process.
			});
		} catch {
			// A client that throws synchronously is still closed from our side.
		}
	}

	return {register, unregister, close};
}

// ─── The estop ───────────────────────────────────────────────────────────────────

/** Constructor options; every dependency is injectable for tests. */
export type EstopOptions = {
	/** Env to read COMPUTER_USE_ESTOP_* from; defaults to process.env. */
	env?: NodeJS.ProcessEnv | undefined;
	/** Host platform gate for SIGBREAK; defaults to process.platform. */
	platform?: NodeJS.Platform | undefined;
	/** Injectable clock; defaults to Date.now with unref'd timers. */
	clock?: EstopClock | undefined;
	/** Injectable stop-file/marker probe; defaults to fs.existsSync. */
	fileExists?: ((path: string) => boolean) | undefined;
	/** Hotkey wiring; absent = no hotkey trigger. */
	hotkey?: EstopHotkeyWiring | undefined;
	/** Keys override for the hotkey trigger; default from env (`null` disables). */
	hotkeyKeys?: string | null | undefined;
	/** Signal emitter; defaults to the real process. `null` disables SIGBREAK. */
	signals?: EstopSignalEmitter | null | undefined;
	/** Stop file override; default from env (`~` expanded). */
	stopFile?: string | undefined;
	/** Poll cadence of the backstop; default {@link STOP_FILE_POLL_MS}. */
	pollMs?: number | undefined;
	/** Called once, best-effort, when the stop engages. */
	onStop?: ((stop: EstopStopState) => void) | undefined;
};

/** What gets written into the stop file for the human who finds it. */
function stopFileText(stop: EstopStopState, markerFile: string): string {
	return 'computer-use-mcp e-stop\n'
		+ `trigger: ${stop.source}${stop.detail === undefined ? '' : ` (${stop.detail})`}\n`
		+ `engaged at: ${new Date(stop.at).toISOString()}\n`
		+ `resume: rename this file to ${markerFile} (deleting it does NOT resume)\n`;
}

/**
 * The e-stop itself. Constructed UNARMED (inert: {@link checkpoint} is
 * a no-op, no triggers wired); {@link arm} wires the triggers, {@link
 * close} unwires them without ever clearing a latch.
 */
export class Estop {
	/** Resolved stop-file path (env override / `~` expanded). */
	readonly stopFile: string;
	/** The resume marker: `<stopFile>.resumed`. */
	readonly markerFile: string;
	/** Resolved hotkey keys; `null` = the hotkey trigger is disabled. */
	readonly hotkeyKeys: string | null;

	private readonly clock: EstopClock;
	private readonly fileExists: (path: string) => boolean;
	private readonly platform: NodeJS.Platform;
	private readonly signalEmitter: EstopSignalEmitter | null;
	private readonly hotkey: EstopHotkeyWiring | undefined;
	private readonly pollMs: number;
	private readonly onStop: ((stop: EstopStopState) => void) | undefined;

	private latch: EstopStopState | null = null;
	private armed = false;
	private pollTimer: unknown = null;

	constructor(options: EstopOptions = {}) {
		const env: NodeJS.ProcessEnv = options.env ?? process.env;
		this.clock = options.clock ?? defaultClock;
		this.fileExists = options.fileExists ?? existsSync;
		this.platform = options.platform ?? process.platform;
		this.signalEmitter = options.signals === null ? null : options.signals ?? defaultSignals;
		this.hotkey = options.hotkey;
		this.onStop = options.onStop;
		this.stopFile = options.stopFile ?? parseEstopStopFile(env[ESTOP_STOP_FILE_ENV]);
		this.markerFile = estopResumeMarkerPath(this.stopFile);
		this.hotkeyKeys = options.hotkeyKeys === undefined ? parseEstopHotkey(env[ESTOP_HOTKEY_ENV]) : options.hotkeyKeys;
		this.pollMs = normalizePollMs(options.pollMs);
	}

	/**
	 * Arm the triggers: the SIGBREAK listener (win32 only), the hotkey
	 * registration (when wiring is present and keys are not `null`) and
	 * the poll backstop. Idempotent.
	 */
	arm(): void {
		if (this.armed) {
			return;
		}

		this.armed = true;
		if (this.signalEmitter !== null && this.platform === 'win32') {
			// SIGBREAK (Ctrl+Break) is the Windows signal trigger; other
			// platforms wire nothing here.
			this.signalEmitter.on('SIGBREAK', this.onSignalBreak);
		}

		if (this.hotkey !== undefined && this.hotkeyKeys !== null) {
			try {
				void Promise.resolve(this.hotkey.register(this.hotkeyKeys)).catch(() => {
					// Best-effort: the stop-file and signal triggers stay armed.
				});
			} catch {
				// A wiring that throws synchronously still leaves the other
				// triggers armed.
			}
		}

		this.schedulePoll();
	}

	/**
	 * Teardown: stop the poll backstop and unwire the triggers. Never a
	 * resume — a latched stop keeps refusing checkpoints after close.
	 */
	close(): void {
		if (this.pollTimer !== null) {
			this.clock.clearTimeout(this.pollTimer);
			this.pollTimer = null;
		}

		if (this.signalEmitter !== null && this.platform === 'win32') {
			this.signalEmitter.removeListener('SIGBREAK', this.onSignalBreak);
		}

		if (this.hotkey !== undefined) {
			try {
				void Promise.resolve(this.hotkey.unregister()).catch(() => {
					// Best-effort teardown.
				});
			} catch {
				// A wiring that throws synchronously is still closed below.
			}

			this.hotkey.close?.();
		}

		// Disarm the triggers but KEEP the latch: closing is teardown,
		// never a resume.
		this.armed = false;
	}

	/**
	 * The step-boundary gate (the WS3.5 hook). Synchronous by design —
	 * the 200 ms halt guarantee involves no timers: if the latch is on
	 * or the stop file exists this throws {@link EstopError} instead of
	 * letting the call through. The only silent outcomes are an unarmed
	 * instance and a successfully resumed one.
	 */
	checkpoint(): void {
		if (!this.armed && this.latch === null) {
			// Unarmed placeholder: a complete no-op until armed.
			return;
		}

		if (this.armed) {
			if (this.fileExists(this.stopFile)) {
				this.engage('stop-file', this.stopFile);
			} else if (this.latch !== null && this.fileExists(this.markerFile)) {
				// The human renamed the stop file onto its marker.
				this.resume();
			}
		}

		if (this.latch !== null) {
			throw new EstopError(this.latch);
		}
	}

	/** True while the latch is on, regardless of the stop file. */
	isEngaged(): boolean {
		return this.latch !== null;
	}

	/**
	 * Engage the stop: latch (idempotent — the FIRST trigger wins),
	 * best-effort persist the stop file so the process stays resumable,
	 * then fire `onStop` once. A dropped or broken `onStop` never
	 * undoes the latch. Inert until {@link arm}.
	 */
	engage(source: EstopSource, detail?: string): void {
		if (!this.armed || this.latch !== null) {
			return;
		}

		const stop: EstopStopState = detail === undefined
			? {source, at: this.clock.now()}
			: {source, at: this.clock.now(), detail};
		this.latch = stop;
		this.persistStopState(stop);
		if (this.onStop !== undefined) {
			try {
				this.onStop(stop);
			} catch {
				// Best-effort observer: a broken handler never breaks the stop.
			}
		}
	}

	/**
	 * Human-only resume, gated on the marker: the latch clears only when
	 * `<stopFile>.resumed` exists (the rename CLI's product); deleting
	 * the stop file alone returns false and stays engaged. Consuming
	 * the marker unlinks it — it is a one-shot resume token.
	 */
	resume(): boolean {
		if (!this.armed || this.latch === null) {
			return false;
		}

		if (!this.fileExists(this.markerFile)) {
			return false;
		}

		this.latch = null;
		try {
			unlinkSync(this.markerFile);
		} catch {
			// The latch is cleared; a marker that refuses to unlink is
			// stale and the next engage drops it anyway.
		}

		return true;
	}

	/**
	 * The human resume CLI: RENAME the stop file onto its marker
	 * (dropping a stale marker first). Throws when no stop file exists —
	 * a resume must never be able to invent a stop. The running estop
	 * picks the marker up at its next checkpoint; a crashed process
	 * finds it on restart. Raw fs by design: works on an unarmed
	 * instance, even out of band.
	 */
	resumeByRenamingStopFile(): void {
		if (!this.fileExists(this.stopFile)) {
			throw new Error(`no stop file to rename for resume: ${this.stopFile}`);
		}

		try {
			// Drop a stale marker so this rename is the only resume token.
			unlinkSync(this.markerFile);
		} catch {
			// A missing marker is the normal case; anything else is still
			// best-effort — the rename below is the human's actual intent.
		}

		renameSync(this.stopFile, this.markerFile);
	}

	private readonly onSignalBreak = (): void => {
		this.engage('signal', 'SIGBREAK');
	};

	/**
	 * Poll backstop: the stop file engages even when nothing calls
	 * {@link checkpoint}, so `onStop` fires during long-running steps.
	 */
	private pollTick(): void {
		this.pollTimer = null;
		if (!this.armed) {
			return;
		}

		if (this.fileExists(this.stopFile)) {
			this.engage('stop-file', this.stopFile);
		}

		// Re-check armed: a close from inside engage/onStop must end
		// the chain.
		if (this.armed) {
			this.schedulePoll();
		}
	}

	private schedulePoll(): void {
		this.pollTimer = this.clock.setTimeout(() => {
			this.pollTick();
		}, this.pollMs);
	}

	/**
	 * Best-effort persistence: (re)write the stop file and drop any
	 * stale resume marker — an old marker must never auto-resume this
	 * stop. The in-memory latch is the source of truth: a stop that
	 * cannot write its file still stops the process.
	 */
	private persistStopState(stop: EstopStopState): void {
		try {
			mkdirSync(dirname(this.stopFile), {recursive: true});
			writeFileSync(this.stopFile, stopFileText(stop, this.markerFile), 'utf8');
			unlinkSync(this.markerFile);
		} catch {
			// Best-effort by design; the resume CLI then works through a
			// freshly created stop + marker pair.
		}
	}
}

// ─── The process singleton ───────────────────────────────────────────────────────

let processEstop: Estop | null = null;

/**
 * The process-wide estop for the step hook: a lazily created UNARMED
 * placeholder. Its checkpoint is a no-op until serve installs the real
 * one, so hooks that run before installation cost nothing and never
 * throw. Always fetch per call — {@link installProcessEstop} may have
 * replaced the instance since your last look.
 */
export function getProcessEstop(): Estop {
	if (processEstop === null) {
		processEstop = new Estop();
	}

	return processEstop;
}

/** Construct AND arm a fresh estop (see {@link Estop.arm}). */
export function startEstop(options: EstopOptions = {}): Estop {
	const estop = new Estop(options);
	estop.arm();
	return estop;
}

/**
 * Arm an estop and make it THE process singleton (serve and tests).
 * The previously installed instance is NOT closed here — whoever
 * armed it owns its lifecycle; tests reset with {@link
 * resetProcessEstop}.
 */
export function installProcessEstop(options: EstopOptions = {}): Estop {
	const estop = startEstop(options);
	processEstop = estop;
	return estop;
}

/** Forget the process singleton, closing it first (test isolation, serve teardown). */
export function resetProcessEstop(): void {
	if (processEstop !== null) {
		processEstop.close();
	}

	processEstop = null;
}
