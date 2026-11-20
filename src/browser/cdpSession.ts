/**
 * Persistent Chrome DevTools Protocol session over a WebSocket (M8 / WS8.3).
 *
 * The v1 browser tools open a throwaway WebSocket per command batch
 * (`tools/browser.ts` cdpSend): no events, no correlation, a fixed 10 s
 * timeout and a `document.readyState` poll as the "load" wait. This module
 * is the M8.3 core that replaces that pattern — one long-lived WebSocket
 * per target with:
 *
 * - request/response correlation by id (a pending-command map) and a
 *   per-command deadline (`COMMAND_TIMEOUT`);
 * - typed errors: {@link CdpError} carries a stable {@link CdpErrorCode},
 *   the failing method/URL and an LLM-facing `suggestedNext`;
 * - navigation waiting on the real CDP signals — `Page.frameNavigated`
 *   matching the `loaderId` of the `Page.navigate` response, then
 *   `Page.loadEventFired` — through a small navigation event log, so a
 *   navigation that commits (or even finishes loading) before the
 *   navigate response arrives is still observed;
 * - dialog handling: `Page.javascriptDialogOpening` events are stored
 *   (`pendingDialog`), page input is refused while a dialog is open
 *   (`DIALOG_OPEN`) and `handleDialog` resolves it via
 *   `Page.handleJavaScriptDialog`;
 * - input over the `Input` domain: `Input.dispatchMouseEvent` /
 *   `Input.dispatchKeyEvent`, with a mapped key table for common keys;
 * - `COMPUTER_USE_ALLOWED_ORIGINS` enforcement at the three places a
 *   page can escape: before navigating, after the navigation commits
 *   (redirects may land elsewhere) and before every input dispatch
 *   (pages can navigate themselves);
 * - connect / resume: `resume()` reattaches the same session object
 *   after the debug socket dropped (renderer crash, browser restart).
 *
 * The socket itself is an injected factory ({@link CdpSocketFactory}); the
 * default adapter wraps the `ws` client, and the unit tests drive the whole
 * state machine against a fake browser with zero I/O. This module is the
 * core only — nothing here registers MCP tools; the browser tool layer
 * consumes it later, together with `snapshot{source:'cdp'}` (cdpRefs.ts).
 */

import WebSocket from 'ws';

// ─── Typed errors ──────────────────────────────────────────────────────────────

/**
 * Stable failure categories of the CDP session.
 *
 * - `CONNECT_FAILED` / `CONNECT_TIMEOUT` — the debug WebSocket could not be
 *   opened.
 * - `COMMAND_TIMEOUT` — a command's deadline elapsed without a response
 *   (modal dialogs block Runtime.evaluate, hung renderers block everything).
 * - `COMMAND_ERROR` — CDP answered `{id, error}`; `cdpCode` keeps the
 *   protocol error code.
 * - `EVAL_ERROR` — `Runtime.evaluate` returned `exceptionDetails`.
 * - `SESSION_CLOSED` — the socket dropped (resume()) or the caller closed
 *   the session (terminal).
 * - `ORIGIN_BLOCKED` — the `COMPUTER_USE_ALLOWED_ORIGINS` allowlist refused
 *   a navigation or an input dispatch.
 * - `NAVIGATE_FAILED` — `Page.navigate` responded with an `errorText`.
 * - `NAVIGATE_TIMEOUT` — the loader wait did not reach `loadEventFired` in
 *   time; the navigation may still commit.
 * - `NAVIGATION_INTERRUPTED` — a newer navigation superseded this wait.
 * - `DIALOG_OPEN` — input was refused because a JavaScript dialog is open.
 * - `DIALOG_NOT_OPEN` — a dialog action found no dialog.
 * - `DIALOG_TIMEOUT` — `waitForDialog` elapsed without a dialog.
 */
export type CdpErrorCode =
	| 'CONNECT_FAILED'
	| 'CONNECT_TIMEOUT'
	| 'COMMAND_TIMEOUT'
	| 'COMMAND_ERROR'
	| 'EVAL_ERROR'
	| 'SESSION_CLOSED'
	| 'ORIGIN_BLOCKED'
	| 'NAVIGATE_FAILED'
	| 'NAVIGATE_TIMEOUT'
	| 'NAVIGATION_INTERRUPTED'
	| 'DIALOG_OPEN'
	| 'DIALOG_NOT_OPEN'
	| 'DIALOG_TIMEOUT';

/** Optional extras carried by {@link CdpError}. */
export type CdpErrorExtra = {
	/** CDP protocol error code of a `{id, error}` response. */
	cdpCode?: number | undefined;
	/** The CDP method that failed. */
	method?: string | undefined;
	/** The URL the failure relates to (navigation, blocked origin). */
	url?: string | undefined;
	/** The origin the failure relates to. */
	origin?: string | undefined;
	/** Optional why-it-failed guidance, phrased for the model. */
	hint?: string | undefined;
	/** Optional concrete next step. */
	suggestedNext?: string | undefined;
};

/**
 * Normalised CDP session failure: a stable {@link CdpErrorCode} plus
 * LLM-facing copy, thrown or rejected by every path in this module. The
 * extra fields are present only when they carry information — absent keys
 * stay absent, so serialised payloads stay clean.
 */
export class CdpError extends Error {
	readonly code: CdpErrorCode;
	readonly cdpCode: number | undefined;
	readonly method: string | undefined;
	readonly url: string | undefined;
	readonly origin: string | undefined;
	readonly hint: string | undefined;
	readonly suggestedNext: string | undefined;

	constructor(code: CdpErrorCode, message: string, extra: CdpErrorExtra = {}) {
		super(message);
		this.name = 'CdpError';
		this.code = code;
		this.cdpCode = extra.cdpCode;
		this.method = extra.method;
		this.url = extra.url;
		this.origin = extra.origin;
		this.hint = extra.hint;
		this.suggestedNext = extra.suggestedNext;
	}
}

/** Structural test: is `value` a {@link CdpError}? */
export function isCdpError(value: unknown): value is CdpError {
	return value instanceof CdpError;
}

// ─── Allowed origins (COMPUTER_USE_ALLOWED_ORIGINS) ────────────────────────────

/**
 * Env var that holds the browser navigation origin allowlist (the legacy
 * loader maps it to `PolicyConfig.allowedOrigins`; this module also accepts
 * the raw value for standalone use). Empty or all-separator values mean the
 * default origin policy (no allowlist restriction).
 */
export const ALLOWED_ORIGINS_ENV = 'COMPUTER_USE_ALLOWED_ORIGINS';

/**
 * Canonical comparison form of one allowlist entry / page origin: a URL
 * string collapses to its `.origin` (`https://a.com/x` → `https://a.com`);
 * anything the URL parser rejects is kept verbatim and therefore matches
 * no real page origin — fail closed, never silently dropped.
 */
export function normalizeOriginEntry(entry: string): string {
	const trimmed = entry.trim();
	if (trimmed === '') {
		return trimmed;
	}

	try {
		return new URL(trimmed).origin;
	} catch {
		return trimmed;
	}
}

/**
 * Parse a raw `COMPUTER_USE_ALLOWED_ORIGINS` value with the legacy-env
 * semantics: split on `,`, trim, drop empties; blank or all-empty values
 * stay unset. Entries are canonicalised through {@link normalizeOriginEntry}
 * so `https://a.com/x` and `https://a.com` compare equal.
 */
export function parseAllowedOrigins(raw: string | undefined): readonly string[] | undefined {
	if (raw === undefined || raw.trim() === '') {
		return undefined;
	}

	const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
	return entries.length === 0 ? undefined : entries.map(normalizeOriginEntry);
}

/** Read the allowlist from the environment (missing/blank → undefined). */
export function allowedOriginsFromEnv(env: NodeJS.ProcessEnv = process.env): readonly string[] | undefined {
	return parseAllowedOrigins(env[ALLOWED_ORIGINS_ENV]);
}

/**
 * May a page with this origin be driven? An unset or empty allowlist means
 * the default origin policy (everything allowed); with a list configured,
 * the origin must match exactly. Unknown origins (`undefined`) are refused
 * when a list is active — an origin we cannot determine is not a page we
 * are allowed to touch. Opaque origins (`'null'` — about:blank, data:) match
 * no allowlist entry and are therefore blocked while a list is active.
 */
export function isOriginAllowed(origin: string | undefined, allowedOrigins: readonly string[] | undefined): boolean {
	if (allowedOrigins === undefined || allowedOrigins.length === 0) {
		return true;
	}

	if (origin === undefined) {
		return false;
	}

	return allowedOrigins.some((entry) => normalizeOriginEntry(entry) === normalizeOriginEntry(origin));
}

/** `.origin` of a URL, or `undefined` when it does not parse. */
export function originOfUrl(url: string | undefined): string | undefined {
	if (url === undefined || url === '') {
		return undefined;
	}

	try {
		return new URL(url).origin;
	} catch {
		return undefined;
	}
}

// ─── Socket abstraction ─────────────────────────────────────────────────────────

/**
 * Minimal WebSocket surface the session needs — everything the tests can
 * fake. The default adapter wraps the `ws` client; listeners are registered
 * once per socket and never removed.
 */
export type CdpSocket = {
	/** Called when the socket is open and commands can be sent. */
	onOpen(listener: () => void): void;
	/** Called for every incoming frame; `data` is a string or byte buffer. */
	onMessage(listener: (data: unknown) => void): void;
	/** Called when the socket closes (`code` is the close status code). */
	onClose(listener: (code: number, reason: string) => void): void;
	/** Called on a transport error; a close event always follows. */
	onError(listener: (error: Error) => void): void;
	/** Send one text frame. */
	send(data: string): void;
	/** Close the socket; safe to call more than once. */
	close(): void;
};

/** Creates the socket for a `wsUrl`; the default wraps the `ws` client. */
export type CdpSocketFactory = (url: string) => CdpSocket;

const CONNECTION_HINT = 'Launch the browser with --remote-debugging-port=9222 (e.g. via open_application) and confirm the target still exists.';

const wsSocketFactory = (url: string): CdpSocket => {
	const socket = new WebSocket(url);
	return {
		onOpen(listener) {
			socket.on('open', listener);
		},
		onMessage(listener) {
			socket.on('message', (data) => {
				listener(data);
			});
		},
		onClose(listener) {
			socket.on('close', (code, reason) => {
				listener(code, reason.toString('utf8'));
			});
		},
		onError(listener) {
			socket.on('error', listener);
		},
		send(data) {
			socket.send(data);
		},
		close() {
			socket.close();
		},
	};
};

// ─── Small payload views ───────────────────────────────────────────────────────

/** A pending JavaScript dialog as `Page.javascriptDialogOpening` reports it. */
export type CdpDialog = {
	/**
	 * Dialog type as CDP reports it — `alert`, `confirm`, `prompt` or
	 * `beforeunload` (kept a plain string: CDP may add more).
	 */
	type: string;
	/** Dialog message — page-authored, treat as untrusted text. */
	message: string;
	/** URL of the page that opened the dialog — page-authored, untrusted. */
	url: string;
	/** Prompt default value (prompt dialogs only). */
	defaultPrompt?: string | undefined;
};

/** Result of a committed navigation. */
export type CdpNavigateResult = {
	/** LoaderId of the committed navigation (`''` for same-document ones). */
	loaderId: string;
	/** URL of the committed document when the commit was observed. */
	finalUrl: string | undefined;
};

/** Lifecycle states of a session. */
export type CdpSessionStatus = 'new' | 'connecting' | 'connected' | 'dropped' | 'closed';

/** Options accepted by {@link CdpSession.connect}. */
export type CdpSessionOptions = {
	/** `webSocketDebuggerUrl` of the target (from /json/list). */
	wsUrl: string;
	/**
	 * Browser navigation origin allowlist (from the policy or
	 * {@link allowedOriginsFromEnv}); empty/absent = default policy.
	 */
	allowedOrigins?: readonly string[] | undefined;
	/** Deadline for opening the WebSocket. Default {@link DEFAULT_CONNECT_TIMEOUT_MS}. */
	connectTimeoutMs?: number | undefined;
	/** Default per-command deadline. Default {@link DEFAULT_COMMAND_TIMEOUT_MS}. */
	commandTimeoutMs?: number | undefined;
	/** Default navigation wait deadline. Default {@link DEFAULT_NAVIGATE_TIMEOUT_MS}. */
	navigateTimeoutMs?: number | undefined;
	/** Socket factory; tests inject a fake, the default wraps `ws`. */
	webSocketFactory?: CdpSocketFactory | undefined;
};

/** Deadline for opening the WebSocket (the v1 HTTP probe uses the same). */
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

/** Default per-command deadline, mirroring the v1 browser tools. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;

/** Default deadline for the loader-id navigation wait (v1 waits 10 s too). */
export const DEFAULT_NAVIGATE_TIMEOUT_MS = 10_000;

/**
 * Best-effort origin probe at attach time: the page's URL is needed for
 * input enforcement, but a hung renderer (or an already-open dialog) must
 * not block the whole attach — without a known URL, input fails closed
 * anyway once an allowlist is active.
 */
export const ORIGIN_PROBE_TIMEOUT_MS = 2_000;

/**
 * Navigation events kept for replay. Only main-frame commits and page load
 * events are recorded; between installing a loader wait and receiving the
 * `Page.navigate` response at most a handful can arrive, so 64 slots
 * cover the race window many times over.
 */
export const NAV_LOG_LIMIT = 64;

// ─── Small helpers ──────────────────────────────────────────────────────────────

/** Is `value` a plain object (not null, not an array)? Used to narrow CDP frames. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Text of an incoming frame: strings pass through, byte buffers decode as UTF-8. */
function frameToText(data: unknown): string | undefined {
	if (typeof data === 'string') {
		return data;
	}

	if (data instanceof Uint8Array) {
		return new TextDecoder().decode(data);
	}

	if (data instanceof ArrayBuffer) {
		return new TextDecoder().decode(data);
	}

	return undefined;
}

// ─── Internal bookkeeping types ─────────────────────────────────────────────────

type PendingCommand = {
	method: string;
	timer: ReturnType<typeof setTimeout>;
	/** Resolves the caller's promise; exactly one of the two arguments is set. */
	settle: (value: unknown, error?: CdpError) => void;
};

type DialogWaiter = {
	timer: ReturnType<typeof setTimeout>;
	resolve: (dialog: CdpDialog) => void;
	reject: (error: CdpError) => void;
};

type NavEvent =
	| {kind: 'frameNavigated'; seq: number; loaderId: string | undefined; url: string | undefined}
	| {kind: 'load'; seq: number};

type LoaderWait = {
	/** Sequence number of the last navigation event seen when the wait started. */
	installSeq: number;
	/** LoaderId to match; assigned when the Page.navigate response arrives. */
	loaderId: string | undefined;
	/** Sequence number of the committing frameNavigated event. */
	committedSeq: number | undefined;
	/** URL of the committing frameNavigated event. */
	committedUrl: string | undefined;
	settled: boolean;
	timer: ReturnType<typeof setTimeout>;
	promise: Promise<{finalUrl: string | undefined}>;
	resolve: (value: {finalUrl: string | undefined}) => void;
	reject: (error: CdpError) => void;
};

// ─── Input parameter types ──────────────────────────────────────────────────────

export type CdpMouseEventType = 'mousePressed' | 'mouseReleased' | 'mouseMoved';

export type CdpMouseButton = 'left' | 'right' | 'middle' | 'none';

/** Parameters of one `Input.dispatchMouseEvent` call (validated subset). */
export type CdpMouseEventParams = {
	type: CdpMouseEventType;
	x: number;
	y: number;
	button?: CdpMouseButton | undefined;
	/** Bitmask of depressed buttons: left 1, right 2, middle 4. */
	buttons?: number | undefined;
	clickCount?: number | undefined;
	/** Bitmask of modifiers: Alt 1, Ctrl 2, Shift 4, Meta 8. */
	modifiers?: number | undefined;
};

export type CdpKeyEventType = 'rawKeyDown' | 'keyDown' | 'keyUp' | 'char';

/** Parameters of one `Input.dispatchKeyEvent` call (validated subset). */
export type CdpKeyEventParams = {
	type: CdpKeyEventType;
	key?: string | undefined;
	code?: string | undefined;
	text?: string | undefined;
	unmodifiedText?: string | undefined;
	autoRepeat?: boolean | undefined;
	/** Bitmask of modifiers: Alt 1, Ctrl 2, Shift 4, Meta 8. */
	modifiers?: number | undefined;
	windowsVirtualKeyCode?: number | undefined;
	nativeVirtualKeyCode?: number | undefined;
};

/** Options for {@link CdpSession.click} / {@link CdpSession.doubleClick}. */
export type CdpClickOptions = {
	button?: CdpMouseButton | undefined;
	/** 1 for a click, 2 for a double click. */
	clickCount?: number | undefined;
	/** Bitmask of modifiers: Alt 1, Ctrl 2, Shift 4, Meta 8. */
	modifiers?: number | undefined;
};

/** Button → depressed-button bitmask for `Input.dispatchMouseEvent`. */
const BUTTON_MASKS: Readonly<Record<CdpMouseButton, number>> = {
	left: 1,
	right: 2,
	middle: 4,
	none: 0,
};

type KeyDefinition = {
	key: string;
	code: string;
	keyCode: number;
	/** Text the key injects on keyDown (Enter submits forms, Tab focuses). */
	text?: string | undefined;
};

/**
 * Virtual-key table for the special keys; printable characters are mapped
 * on the fly. `windowsVirtualKeyCode` and `nativeVirtualKeyCode` are both
 * set to the Windows virtual-key code — the value the Input domain
 * compares against.
 */
const KEY_DEFINITIONS: Readonly<Record<string, KeyDefinition>> = {
	enter: {
		key: 'Enter', code: 'Enter', keyCode: 13, text: '\r',
	},
	tab: {
		key: 'Tab', code: 'Tab', keyCode: 9, text: '\t',
	},
	escape: {key: 'Escape', code: 'Escape', keyCode: 27},
	backspace: {key: 'Backspace', code: 'Backspace', keyCode: 8},
	delete: {key: 'Delete', code: 'Delete', keyCode: 46},
	space: {
		key: ' ', code: 'Space', keyCode: 32, text: ' ',
	},
	arrowup: {key: 'ArrowUp', code: 'ArrowUp', keyCode: 38},
	arrowdown: {key: 'ArrowDown', code: 'ArrowDown', keyCode: 40},
	arrowleft: {key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37},
	arrowright: {key: 'ArrowRight', code: 'ArrowRight', keyCode: 39},
	home: {key: 'Home', code: 'Home', keyCode: 36},
	end: {key: 'End', code: 'End', keyCode: 35},
	pageup: {key: 'PageUp', code: 'PageUp', keyCode: 33},
	pagedown: {key: 'PageDown', code: 'PageDown', keyCode: 34},
};

/** Windows virtual-key code of a printable character (229 = processed/IME for the rest). */
function virtualKeyCodeFor(char: string): number {
	if (/[a-z]/u.test(char.toLowerCase())) {
		return char.toUpperCase().charCodeAt(0);
	}

	if (/^[0-9]$/u.test(char)) {
		return char.charCodeAt(0);
	}

	return 229;
}

/** `KeyboardEvent.code` of a printable character, when it has one. */
function codeForChar(char: string): string | undefined {
	if (/[a-z]/u.test(char.toLowerCase())) {
		return `Key${char.toUpperCase()}`;
	}

	if (/^[0-9]$/u.test(char)) {
		return `Digit${char}`;
	}

	return undefined;
}

// ─── The session ────────────────────────────────────────────────────────────────

/**
 * One persistent CDP session against one browser target.
 *
 * Construction goes through {@link connect}; `resume()` reattaches after a
 * drop, `close()` is terminal. Commands are pipelined safely: each gets a
 * fresh id and its own deadline, and events are dispatched the moment they
 * arrive. The class is single-flight by design (the tool layer serialises
 * calls); concurrent `navigate` calls resolve the older wait with
 * `NAVIGATION_INTERRUPTED`.
 */
export class CdpSession {
	/**
	 * Open a session to a target: connects the WebSocket, enables the
	 * `Page`, `Runtime` and `DOM` domains (events the session relies on)
	 * and probes the page URL for origin enforcement.
	 */
	static async connect(options: CdpSessionOptions): Promise<CdpSession> {
		const session = new CdpSession(options);
		await session.open();
		return session;
	}

	private readonly wsUrlValue: string;
	private readonly webSocketFactory: CdpSocketFactory;
	private readonly allowedOrigins: readonly string[] | undefined;
	private readonly connectTimeoutMs: number;
	private readonly commandTimeoutMs: number;
	private readonly navigateTimeoutMs: number;

	private statusValue: CdpSessionStatus = 'new';
	private socket: CdpSocket | null = null;
	private nextMessageId = 1;
	private readonly pending = new Map<number, PendingCommand>();
	private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown> | undefined) => void>>();
	private pendingDialogValue: CdpDialog | null = null;
	private readonly dialogWaiters: DialogWaiter[] = [];
	private loaderWait: LoaderWait | undefined = undefined;
	private navLog: NavEvent[] = [];
	private navSeq = 0;
	private currentUrlValue: string | undefined = undefined;
	/** Settles a half-open attach when the caller closes the session. */
	private abortOpen: (() => void) | undefined = undefined;

	private constructor(options: CdpSessionOptions) {
		if (typeof options.wsUrl !== 'string' || options.wsUrl.trim() === '') {
			throw new TypeError(`CdpSession: wsUrl must be a non-empty WebSocket debugger URL; received ${JSON.stringify(options.wsUrl)}.`);
		}

		this.wsUrlValue = options.wsUrl;
		this.webSocketFactory = options.webSocketFactory ?? wsSocketFactory;
		this.allowedOrigins = options.allowedOrigins === undefined || options.allowedOrigins.length === 0
			? undefined
			: [...options.allowedOrigins].map(normalizeOriginEntry);
		this.connectTimeoutMs = validateTimeout(options.connectTimeoutMs, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS);
		this.commandTimeoutMs = validateTimeout(options.commandTimeoutMs, 'commandTimeoutMs', DEFAULT_COMMAND_TIMEOUT_MS);
		this.navigateTimeoutMs = validateTimeout(options.navigateTimeoutMs, 'navigateTimeoutMs', DEFAULT_NAVIGATE_TIMEOUT_MS);
	}

	// ─── State ────────────────────────────────────────────────────────────────

	/** Current lifecycle state of the session. */
	get status(): CdpSessionStatus {
		return this.statusValue;
	}

	/** The `wsUrl` this session attaches to. */
	get targetWebSocketUrl(): string {
		return this.wsUrlValue;
	}

	/** Last known URL of the page (from the origin probe and frame navigations). */
	get currentUrl(): string | undefined {
		return this.currentUrlValue;
	}

	/** Last known origin of the page (derived from {@link currentUrl}). */
	get currentOrigin(): string | undefined {
		return originOfUrl(this.currentUrlValue);
	}

	/** The open JavaScript dialog, or null — a defensive copy each call. */
	get pendingDialog(): CdpDialog | null {
		return this.pendingDialogValue === null ? null : {...this.pendingDialogValue};
	}

	// ─── Lifecycle ────────────────────────────────────────────────────────────

	/**
	 * Reattach after a drop (or attach a session that never connected).
	 * Terminal after {@link close}: the caller must create a new session.
	 * A still-connected session reconnects deliberately (the old socket is
	 * discarded and its late events ignored).
	 */
	async resume(): Promise<void> {
		if (this.statusValue === 'closed') {
			throw new CdpError('SESSION_CLOSED', 'This CDP session was closed by the caller; create a new one with CdpSession.connect().');
		}

		await this.open();
	}

	/**
	 * Close the session and release the socket. Terminal: pending commands
	 * and waits reject with `SESSION_CLOSED`, the dialog store is dropped
	 * and further calls refuse with `SESSION_CLOSED`.
	 */
	close(): void {
		if (this.statusValue === 'closed') {
			return;
		}

		this.statusValue = 'closed';
		const {socket} = this;
		this.socket = null;
		if (socket !== null) {
			try {
				socket.close();
			} catch {/* ignore */}
		}

		this.abortOpen?.();
		this.abortOpen = undefined;
		this.failAllPending(new CdpError('SESSION_CLOSED', 'The CDP session was closed by the caller.'));
		this.failLoaderWait(new CdpError('SESSION_CLOSED', 'The CDP session was closed by the caller.'));
		this.failAllDialogWaiters(new CdpError('SESSION_CLOSED', 'The CDP session was closed by the caller.'));
		this.pendingDialogValue = null;
		this.navLog = [];
	}

	// ─── Commands ─────────────────────────────────────────────────────────────

	/**
	 * Send one CDP command and await its response payload. Ids are
	 * sequential and per-session; each command has its own deadline, a late
	 * reply for a timed-out id is ignored. CDP-level errors reject as
	 * `COMMAND_ERROR` with the protocol code attached.
	 */
	async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, options: {timeoutMs?: number | undefined} = {}): Promise<T> {
		if (this.statusValue !== 'connected' || this.socket === null) {
			throw this.sessionClosedError(method);
		}

		const id = this.nextMessageId;
		this.nextMessageId += 1;
		const timeoutMs = options.timeoutMs ?? this.commandTimeoutMs;

		let settle!: (value: unknown, error?: CdpError) => void;
		const promise = new Promise<T>((resolve, reject) => {
			settle = (value, error) => {
				if (error !== undefined) {
					reject(error);
					return;
				}

				resolve(value as T);
			};
		});

		const timer = setTimeout(() => {
			this.pending.delete(id);
			settle(undefined, new CdpError('COMMAND_TIMEOUT', `CDP command ${method} timed out after ${timeoutMs} ms.`, {
				method,
				suggestedNext: 'The renderer may be busy or a modal dialog may be blocking commands; handle any open dialog, resume the session, or retry once.',
			}));
		}, timeoutMs);

		this.pending.set(id, {method, timer, settle});

		const payload: Record<string, unknown> = {id, method};
		if (params !== undefined) {
			payload.params = params;
		}

		try {
			this.socket.send(JSON.stringify(payload));
		} catch (error) {
			this.pending.delete(id);
			clearTimeout(timer);
			const reason = error instanceof Error ? error.message : String(error);
			throw new CdpError('SESSION_CLOSED', `Could not write CDP command ${method}: ${reason}.`, {method});
		}

		return promise;
	}

	/**
	 * Evaluate an expression in the page and return its by-value result.
	 * Page exceptions reject as `EVAL_ERROR` — unlike the v1 tools, a
	 * throwing expression is never silently undefined.
	 */
	async evaluate<T = unknown>(expression: string, options: {timeoutMs?: number | undefined} = {}): Promise<T | undefined> {
		const response = await this.send<{result?: unknown; exceptionDetails?: unknown}>('Runtime.evaluate', {
			expression,
			returnByValue: true,
			awaitPromise: true,
		}, options);

		if (isRecord(response.exceptionDetails)) {
			const text = typeof response.exceptionDetails.text === 'string' ? response.exceptionDetails.text : 'page exception';
			const exception = isRecord(response.exceptionDetails.exception) ? response.exceptionDetails.exception : undefined;
			const description = exception !== undefined && typeof exception.description === 'string' ? exception.description : undefined;
			throw new CdpError('EVAL_ERROR', `Page evaluation threw: ${description ?? text}.`, {hint: 'The expression ran, but the page code itself raised.'});
		}

		const result = isRecord(response.result) ? response.result : undefined;
		return result !== undefined && 'value' in result ? result.value as T | undefined : undefined;
	}

	/**
	 * Observe a CDP event for this session's lifetime; the returned
	 * function unsubscribes. Listeners see the raw params object (or
	 * undefined when the event has none).
	 */
	on(method: string, listener: (params: Record<string, unknown> | undefined) => void): () => void {
		const listeners = this.eventListeners.get(method) ?? new Set<(params: Record<string, unknown> | undefined) => void>();
		this.eventListeners.set(method, listeners);
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}

	// ─── Navigation ───────────────────────────────────────────────────────────

	/**
	 * Navigate the page and wait for the navigation to actually happen:
	 * the wait is installed BEFORE `Page.navigate` is sent, matches the
	 * response's `loaderId` against main-frame `Page.frameNavigated`
	 * events (replaying any that already arrived) and settles on the
	 * following `Page.loadEventFired`. Same-document navigations (`''`
	 * loaderId) resolve immediately. After the load, the committed origin
	 * is re-checked — a redirect that left the allowlist rejects with
	 * `ORIGIN_BLOCKED` even though the page did load.
	 */
	async navigate(url: string, options: {timeoutMs?: number | undefined} = {}): Promise<CdpNavigateResult> {
		if (typeof url !== 'string' || url.trim() === '') {
			throw new TypeError(`navigate: url must be a non-empty string; received ${JSON.stringify(url)}.`);
		}

		if (this.statusValue !== 'connected') {
			throw this.sessionClosedError('Page.navigate');
		}

		this.assertNavigationOriginAllowed(url);
		const timeoutMs = options.timeoutMs ?? this.navigateTimeoutMs;
		const wait = this.installLoaderWait(timeoutMs, url);

		let response: {frameId?: unknown; loaderId?: unknown; errorText?: unknown};
		try {
			response = await this.send<{frameId?: unknown; loaderId?: unknown; errorText?: unknown}>('Page.navigate', {url}, {timeoutMs});
		} catch (error) {
			// Page.navigate gönderilemedi/yanıt vermedi: beklentiyi asılı
			// kalmasın diye zararsızca sonuçlandır, hatayı olduğu gibi aktar.
			this.settleLoaderWait(wait, undefined);
			throw error;
		}

		if (typeof response.errorText === 'string' && response.errorText !== '') {
			this.settleLoaderWait(wait, undefined);
			throw new CdpError('NAVIGATE_FAILED', `Navigation to ${url} failed: ${response.errorText}.`, {url, suggestedNext: 'Check the URL, and that the browser can reach the host.'});
		}

		wait.loaderId = typeof response.loaderId === 'string' ? response.loaderId : '';
		if (wait.loaderId === '') {
			// Same-document navigation: no loader swap, already committed.
			this.settleLoaderWait(wait, undefined);
			return {loaderId: '', finalUrl: this.currentUrlValue};
		}

		this.trySettleLoaderWait();
		const settled = await wait.promise;

		const origin = this.currentOrigin;
		if (!isOriginAllowed(origin, this.allowedOrigins)) {
			if (origin === undefined) {
				throw new CdpError('ORIGIN_BLOCKED', `Navigation to ${url} landed on a page whose origin could not be determined, and an origin allowlist is active.`, {url, hint: 'The browser may have been redirected to an unexpected scheme.'});
			}

			throw new CdpError('ORIGIN_BLOCKED', `Navigation to ${url} ended up on ${origin}, which is not in the ${ALLOWED_ORIGINS_ENV} allowlist — the page loaded, but driving it will be refused.`, {
				url,
				origin,
				suggestedNext: 'Navigate back to an allowed origin.',
			});
		}

		return {loaderId: wait.loaderId, finalUrl: settled.finalUrl ?? this.currentUrlValue};
	}

	// ─── Dialogs ──────────────────────────────────────────────────────────────

	/**
	 * Await the next JavaScript dialog. Resolves immediately when one is
	 * already open; otherwise resolves on the next
	 * `Page.javascriptDialogOpening`, or rejects with `DIALOG_TIMEOUT`.
	 */
	async waitForDialog(timeoutMs: number = this.commandTimeoutMs): Promise<CdpDialog> {
		if (this.pendingDialogValue !== null) {
			return {...this.pendingDialogValue};
		}

		if (this.statusValue !== 'connected') {
			throw this.sessionClosedError();
		}

		return new Promise<CdpDialog>((resolve, reject) => {
			const waiter: DialogWaiter = {
				timer: setTimeout(() => {
					this.removeDialogWaiter(waiter);
					reject(new CdpError('DIALOG_TIMEOUT', `No JavaScript dialog opened within ${timeoutMs} ms.`, {suggestedNext: 'The page may not show one; take a snapshot to check its state.'}));
				}, timeoutMs),
				resolve(dialog) {
					resolve({...dialog});
				},
				reject(error) {
					reject(error);
				},
			};
			this.dialogWaiters.push(waiter);
		});
	}

	/**
	 * Accept or dismiss the open JavaScript dialog. Safe to call right
	 * after reattaching to a page whose dialog opened earlier (the CDP
	 * call still works; without a dialog it rejects with
	 * `DIALOG_NOT_OPEN`). `promptText` is forwarded for prompt dialogs.
	 */
	async handleDialog(action: 'accept' | 'dismiss', promptText?: string): Promise<void> {
		if (this.statusValue !== 'connected') {
			throw this.sessionClosedError('Page.handleJavaScriptDialog');
		}

		const hadDialog = this.pendingDialogValue !== null;
		const params: Record<string, unknown> = {accept: action === 'accept'};
		if (promptText !== undefined) {
			params.promptText = promptText;
		}

		try {
			await this.send('Page.handleJavaScriptDialog', params);
		} catch (error) {
			// Dialog yoksa CDP 'No dialog is showing' der; yeniden bağlanma
			// sonrası kaybolan store'u da bu yolla net bir hataya çevir.
			if (!hadDialog && isCdpError(error) && error.code === 'COMMAND_ERROR') {
				throw new CdpError('DIALOG_NOT_OPEN', 'No JavaScript dialog is currently open on the page.', {suggestedNext: 'Check pendingDialog before handling a dialog.'});
			}

			throw error;
		}

		this.pendingDialogValue = null;
	}

	// ─── Input ────────────────────────────────────────────────────────────────

	/**
	 * Dispatch one raw mouse event. Refused while a dialog is open, and
	 * refused when the page drifted to a disallowed origin (the dialog
	 * and origin checks apply to every input method below).
	 */
	async dispatchMouseEvent(params: CdpMouseEventParams): Promise<void> {
		validateMouseEvent(params);
		this.assertInputAllowed();
		await this.send('Input.dispatchMouseEvent', {...params});
	}

	/**
	 * Dispatch one raw key event. The dialog and origin checks apply,
	 * exactly as for {@link dispatchMouseEvent}.
	 */
	async dispatchKeyEvent(params: CdpKeyEventParams): Promise<void> {
		validateKeyEvent(params);
		this.assertInputAllowed();
		await this.send('Input.dispatchKeyEvent', {...params});
	}

	/** Move the mouse to a position. */
	async moveMouse(x: number, y: number, options: {modifiers?: number | undefined} = {}): Promise<void> {
		await this.dispatchMouseEvent({
			type: 'mouseMoved',
			x,
			y,
			button: 'none',
			buttons: 0,
			...(options.modifiers !== undefined ? {modifiers: options.modifiers} : {}),
		});
	}

	/** Press and release a mouse button at a position. */
	async click(x: number, y: number, options: CdpClickOptions = {}): Promise<void> {
		const button = options.button ?? 'left';
		const clickCount = options.clickCount ?? 1;
		const common = {
			x,
			y,
			button,
			buttons: BUTTON_MASKS[button],
			clickCount,
			...(options.modifiers !== undefined ? {modifiers: options.modifiers} : {}),
		};
		await this.dispatchMouseEvent({type: 'mousePressed', ...common});
		await this.dispatchMouseEvent({type: 'mouseReleased', ...common});
	}

	/** Double click (a single press/release pair with clickCount 2). */
	async doubleClick(x: number, y: number, options: Omit<CdpClickOptions, 'clickCount'> = {}): Promise<void> {
		await this.click(x, y, {...options, clickCount: 2});
	}

	/**
	 * Press and release one key. Names come from the key table (Enter,
	 * Tab, Escape, …, case-insensitive); a single printable character is
	 * mapped on the fly (letters/digits get their `code` and virtual-key
	 * code, everything else is injected by text with the IME code 229).
	 * Anything else is a caller bug (TypeError) — the tool layer validates
	 * model input before it reaches here.
	 */
	async pressKey(key: string, options: {modifiers?: number | undefined} = {}): Promise<void> {
		const definition = KEY_DEFINITIONS[key.toLowerCase()];
		const modifiers = options.modifiers !== undefined ? {modifiers: options.modifiers} : {};

		let down: CdpKeyEventParams;
		let up: CdpKeyEventParams;
		if (definition !== undefined) {
			down = {
				type: 'keyDown',
				key: definition.key,
				code: definition.code,
				windowsVirtualKeyCode: definition.keyCode,
				nativeVirtualKeyCode: definition.keyCode,
				...(definition.text !== undefined ? {text: definition.text} : {}),
				...modifiers,
			};
			up = {
				type: 'keyUp',
				key: definition.key,
				code: definition.code,
				windowsVirtualKeyCode: definition.keyCode,
				nativeVirtualKeyCode: definition.keyCode,
				...modifiers,
			};
		} else if (key.length === 1) {
			const virtualKeyCode = virtualKeyCodeFor(key);
			const code = codeForChar(key);
			down = {
				type: 'keyDown',
				key,
				...(code !== undefined ? {code} : {}),
				text: key,
				windowsVirtualKeyCode: virtualKeyCode,
				nativeVirtualKeyCode: virtualKeyCode,
				...modifiers,
			};
			up = {
				type: 'keyUp',
				key,
				...(code !== undefined ? {code} : {}),
				windowsVirtualKeyCode: virtualKeyCode,
				nativeVirtualKeyCode: virtualKeyCode,
				...modifiers,
			};
		} else {
			throw new TypeError(`pressKey: unknown key ${JSON.stringify(key)}; use a single character or a known key name (e.g. 'Enter', 'Tab').`);
		}

		await this.dispatchKeyEvent(down);
		await this.dispatchKeyEvent(up);
	}

	/**
	 * Type text into the focused element, character by character, over
	 * `char` key events. `\n` and `\r` press Enter; `\t` presses Tab. Code
	 * points are iterated whole, so surrogate pairs survive.
	 */
	async typeText(text: string): Promise<void> {
		await this.typeRest(Array.from(text), 0);
	}

	// ─── Internals: socket lifecycle ──────────────────────────────────────────

	/** Open the socket, enable the domains and probe the page URL. */
	private async open(): Promise<void> {
		this.statusValue = 'connecting';
		const socket = this.webSocketFactory(this.wsUrlValue);
		this.socket = socket;
		try {
			await this.wireSocket(socket);
		} catch (error) {
			this.statusValue = 'dropped';
			this.socket = null;
			try {
				socket.close();
			} catch {/* ignore */}

			if (isCdpError(error)) {
				throw error;
			}

			throw new CdpError('CONNECT_FAILED', `Could not open CDP WebSocket ${this.wsUrlValue}: ${error instanceof Error ? error.message : String(error)}`, {suggestedNext: CONNECTION_HINT});
		}

		this.statusValue = 'connected';
		try {
			await Promise.all([
				this.send('Page.enable'),
				this.send('Runtime.enable'),
				this.send('DOM.enable'),
			]);
			await this.refreshOrigin();
		} catch (error) {
			// Tarayıcı el sıkışma sırasında öldü: dropped durumuna dön, tipi koru.
			this.statusValue = 'dropped';
			this.socket = null;
			try {
				socket.close();
			} catch {/* ignore */}

			if (isCdpError(error)) {
				throw error;
			}

			throw new CdpError('CONNECT_FAILED', `Could not finish attaching to ${this.wsUrlValue}: ${error instanceof Error ? error.message : String(error)}`, {suggestedNext: CONNECTION_HINT});
		}
	}

	/**
	 * Register the socket's lifetime listeners and await the open event.
	 * Everything after the first settle is delegated to the session's
	 * permanent handlers; a close event from a socket that is no longer
	 * `this.socket` (a superseded one) is ignored.
	 */
	private async wireSocket(socket: CdpSocket): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const settleOpen = (error?: CdpError): void => {
				if (settled) {
					return;
				}

				settled = true;
				clearTimeout(timer);
				this.abortOpen = undefined;
				if (error === undefined) {
					resolve();
					return;
				}

				reject(error);
			};

			const timer = setTimeout(() => {
				settleOpen(new CdpError('CONNECT_TIMEOUT', `Timed out after ${this.connectTimeoutMs} ms connecting to ${this.wsUrlValue}.`, {url: this.wsUrlValue, suggestedNext: CONNECTION_HINT}));
			}, this.connectTimeoutMs);

			this.abortOpen = () => {
				settleOpen(new CdpError('SESSION_CLOSED', 'The CDP session was closed while attaching.'));
			};

			socket.onOpen(() => {
				settleOpen();
			});

			socket.onError((error) => {
				settleOpen(new CdpError('CONNECT_FAILED', `CDP WebSocket ${this.wsUrlValue} failed: ${error.message}.`, {url: this.wsUrlValue, suggestedNext: CONNECTION_HINT}));
			});

			socket.onClose((code) => {
				if (!settled) {
					settleOpen(new CdpError('CONNECT_FAILED', `CDP WebSocket ${this.wsUrlValue} closed before connecting (close code ${code}).`, {url: this.wsUrlValue, suggestedNext: CONNECTION_HINT}));
					return;
				}

				this.handleSocketClosed(code, socket);
			});

			socket.onMessage((data) => {
				this.handleSocketMessage(data);
			});
		});
	}

	/** The socket went away outside a user close: fail everything in flight. */
	private handleSocketClosed(code: number, socket: CdpSocket): void {
		if (this.socket !== socket || this.statusValue === 'closed') {
			return;
		}

		this.statusValue = 'dropped';
		this.socket = null;
		const error = new CdpError('SESSION_CLOSED', `The CDP WebSocket dropped (close code ${code}).`, {suggestedNext: 'Call resume() to reattach to the target, or create a new session.'});
		this.failAllPending(error);
		this.failLoaderWait(error);
		this.failAllDialogWaiters(error);
	}

	/** Best-effort page URL probe; failures are tolerated (enforcement fails closed). */
	private async refreshOrigin(): Promise<void> {
		try {
			const url = await this.evaluate<string>('location.href', {timeoutMs: ORIGIN_PROBE_TIMEOUT_MS});
			if (typeof url === 'string' && url !== '') {
				this.currentUrlValue = url;
			}
		} catch {
			// Sayfa kilitli/dialog açık olabilir; izin listesi aktifken input
			// zaten fail-closed davranır.
		}
	}

	// ─── Internals: frame routing ─────────────────────────────────────────────

	private handleSocketMessage(data: unknown): void {
		const text = frameToText(data);
		if (text === undefined) {
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return; // CDP'den gelen bir JSON olmayan kare — yoksay
		}

		if (!isRecord(parsed)) {
			return;
		}

		if (typeof parsed.id === 'number') {
			this.handleResponse(parsed.id, parsed);
			return;
		}

		if (typeof parsed.method === 'string') {
			this.handleEvent(parsed.method, isRecord(parsed.params) ? parsed.params : undefined);
		}
	}

	private handleResponse(id: number, message: Record<string, unknown>): void {
		const entry = this.pending.get(id);
		if (entry === undefined) {
			return; // zaman aşımından sonra gelen geç cevap — yoksay
		}

		this.pending.delete(id);
		clearTimeout(entry.timer);

		const errorBody = isRecord(message.error) ? message.error : undefined;
		if (errorBody !== undefined) {
			const cdpCode = typeof errorBody.code === 'number' ? errorBody.code : undefined;
			const cdpMessage = typeof errorBody.message === 'string' ? errorBody.message : 'unknown CDP error';
			entry.settle(undefined, new CdpError('COMMAND_ERROR', `CDP command ${entry.method} failed: ${cdpMessage}.`, {
				method: entry.method,
				...(cdpCode !== undefined ? {cdpCode} : {}),
			}));
			return;
		}

		entry.settle(message.result, undefined);
	}

	private handleEvent(method: string, params: Record<string, unknown> | undefined): void {
		switch (method) {
			case 'Page.frameNavigated': {
				this.handleFrameNavigated(params);
				break;
			}

			case 'Page.loadEventFired': {
				this.appendNavEvent({kind: 'load'});
				break;
			}

			case 'Page.javascriptDialogOpening': {
				this.handleDialogOpening(params);
				break;
			}

			case 'Page.javascriptDialogClosed': {
				this.pendingDialogValue = null;
				break;
			}

			default: {
				break;
			}
		}

		const listeners = this.eventListeners.get(method);
		if (listeners !== undefined) {
			for (const listener of listeners) {
				listener(params);
			}
		}
	}

	/**
	 * Main-frame commits update the tracked URL (input enforcement reacts
	 * to pages that navigate themselves) and are recorded for the loader
	 * wait. Sub-frame navigations are ignored entirely.
	 */
	private handleFrameNavigated(params: Record<string, unknown> | undefined): void {
		const frame = params !== undefined && isRecord(params.frame) ? params.frame : undefined;
		if (frame === undefined) {
			return;
		}

		if (typeof frame.parentId === 'string' && frame.parentId !== '') {
			return;
		}

		const loaderId = typeof frame.loaderId === 'string' ? frame.loaderId : undefined;
		const url = typeof frame.url === 'string' ? frame.url : undefined;
		if (url !== undefined && url !== '') {
			this.currentUrlValue = url;
		}

		this.appendNavEvent({kind: 'frameNavigated', loaderId, url});
	}

	private appendNavEvent(event: {kind: 'frameNavigated'; loaderId: string | undefined; url: string | undefined} | {kind: 'load'}): void {
		this.navSeq += 1;
		const entry: NavEvent = event.kind === 'frameNavigated'
			? {
				seq: this.navSeq, kind: 'frameNavigated', loaderId: event.loaderId, url: event.url,
			}
			: {seq: this.navSeq, kind: 'load'};
		this.navLog.push(entry);
		if (this.navLog.length > NAV_LOG_LIMIT) {
			this.navLog.splice(0, this.navLog.length - NAV_LOG_LIMIT);
		}

		this.trySettleLoaderWait();
	}

	// ─── Internals: the loader wait ────────────────────────────────────────────

	/**
	 * Install the single loader wait; a previous wait (older navigation)
	 * rejects with `NAVIGATION_INTERRUPTED`. The wait records the current
	 * nav-log position so events racing the navigate response replay later.
	 */
	private installLoaderWait(timeoutMs: number, url: string): LoaderWait {
		this.failLoaderWait(new CdpError('NAVIGATION_INTERRUPTED', 'This navigation was superseded by a newer one.', {url, suggestedNext: 'Retry the navigation if it should have completed.'}));

		let resolve!: (value: {finalUrl: string | undefined}) => void;
		let reject!: (error: CdpError) => void;
		const promise = new Promise<{finalUrl: string | undefined}>((res, rej) => {
			resolve = res;
			reject = rej;
		});

		const wait: LoaderWait = {
			installSeq: this.navSeq,
			loaderId: undefined,
			committedSeq: undefined,
			committedUrl: undefined,
			settled: false,
			timer: setTimeout(() => {
				this.failLoaderWait(new CdpError('NAVIGATE_TIMEOUT', `Navigation to ${url} did not reach its load event within ${timeoutMs} ms.`, {
					url,
					hint: 'The page may still be loading, or a dialog may be blocking it.',
					suggestedNext: 'Check currentUrl, handle any open dialog, or navigate again with a longer timeoutMs.',
				}));
			}, timeoutMs),
			promise,
			resolve,
			reject,
		};

		this.loaderWait = wait;
		return wait;
	}

	/**
	 * Scan the nav log (from the wait's install position) for the commit
	 * (`frameNavigated` matching the wait's loaderId) and then the load
	 * (`loadEventFired` after the commit). Called after every nav event and
	 * after the navigate response assigns the loaderId.
	 */
	private trySettleLoaderWait(): void {
		const wait = this.loaderWait;
		if (wait === undefined || wait.settled || wait.loaderId === undefined) {
			return;
		}

		for (const event of this.navLog) {
			if (event.seq <= wait.installSeq) {
				continue;
			}

			if (event.kind === 'frameNavigated') {
				if (event.loaderId !== undefined && event.loaderId === wait.loaderId) {
					wait.committedSeq = event.seq;
					wait.committedUrl = event.url;
				}
			} else if (wait.committedSeq !== undefined && event.seq > wait.committedSeq) {
				this.settleLoaderWait(wait, wait.committedUrl);
				return;
			}
		}
	}

	private settleLoaderWait(wait: LoaderWait, finalUrl: string | undefined): void {
		if (wait.settled) {
			return;
		}

		wait.settled = true;
		clearTimeout(wait.timer);
		if (this.loaderWait === wait) {
			this.loaderWait = undefined;
		}

		wait.resolve({finalUrl});
	}

	private failLoaderWait(error: CdpError): void {
		const wait = this.loaderWait;
		if (wait === undefined || wait.settled) {
			return;
		}

		wait.settled = true;
		clearTimeout(wait.timer);
		this.loaderWait = undefined;
		wait.reject(error);
		// Tek gözlemcisi navigate() olabilir ve henüz send aşamasında
		// olabilir — reddin gözlemsiz kalıp unhandled üretmesin; navigate
		// zaten kendi hatasını send üzerinden aktarır.
		wait.promise.catch(() => {/* observed by the owning navigate */});
	}

	// ─── Internals: dialog store ───────────────────────────────────────────────

	private handleDialogOpening(params: Record<string, unknown> | undefined): void {
		const type = params !== undefined && typeof params.type === 'string' ? params.type : 'alert';
		const message = params !== undefined && typeof params.message === 'string' ? params.message : '';
		const url = params !== undefined && typeof params.url === 'string' ? params.url : '';
		const defaultPrompt = params !== undefined && typeof params.defaultPrompt === 'string' ? params.defaultPrompt : undefined;

		const dialog: CdpDialog = defaultPrompt === undefined
			? {type, message, url}
			: {
				type, message, url, defaultPrompt,
			};
		this.pendingDialogValue = dialog;

		for (const waiter of this.dialogWaiters.splice(0)) {
			clearTimeout(waiter.timer);
			waiter.resolve(dialog);
		}
	}

	private failAllDialogWaiters(error: CdpError): void {
		for (const waiter of this.dialogWaiters.splice(0)) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
		}
	}

	private removeDialogWaiter(waiter: DialogWaiter): void {
		const index = this.dialogWaiters.indexOf(waiter);
		if (index !== -1) {
			this.dialogWaiters.splice(index, 1);
		}
	}

	private async typeRest(chars: readonly string[], offset: number): Promise<void> {
		const char = chars[offset];
		if (char === undefined) {
			return;
		}

		if (char === '\n' || char === '\r') {
			await this.pressKey('Enter');
		} else if (char === '\t') {
			await this.pressKey('Tab');
		} else {
			await this.dispatchKeyEvent({type: 'char', text: char});
		}

		await this.typeRest(chars, offset + 1);
	}

	// ─── Enforcement helpers ──────────────────────────────────────────────────

	private sessionClosedError(method?: string): CdpError {
		const extra = method !== undefined ? {method} : {};
		if (this.statusValue === 'closed') {
			return new CdpError('SESSION_CLOSED', 'This CDP session was closed; create a new one with CdpSession.connect().', {...extra, suggestedNext: 'Attach a new session with CdpSession.connect.'});
		}

		if (this.statusValue === 'dropped') {
			return new CdpError('SESSION_CLOSED', 'The CDP WebSocket dropped (browser tab or debug socket went away).', {...extra, suggestedNext: 'Call resume() on this session to reattach, or create a new one.'});
		}

		return new CdpError('SESSION_CLOSED', `The CDP session is not connected (status: ${this.statusValue}).`, {...extra, suggestedNext: 'Await connect() before issuing commands.'});
	}

	/** Allowlist gate for the URL the CALLER wants to navigate to. */
	private assertNavigationOriginAllowed(url: string): void {
		if (this.allowedOrigins === undefined) {
			return;
		}

		const origin = originOfUrl(url);
		if (isOriginAllowed(origin, this.allowedOrigins)) {
			return;
		}

		if (origin === undefined) {
			throw new CdpError('ORIGIN_BLOCKED', `Refusing to navigate to ${url}: its origin cannot be determined, and an origin allowlist is active.`, {
				url,
				hint: `${ALLOWED_ORIGINS_ENV} is set, so only listed origins may be navigated.`,
				suggestedNext: 'Ask the user to add the origin to the allowlist, or clear it to restore the default origin policy.',
			});
		}

		throw new CdpError('ORIGIN_BLOCKED', `Refusing to navigate to ${origin} — it is not in the ${ALLOWED_ORIGINS_ENV} allowlist.`, {
			url,
			origin,
			hint: 'The allowlist is active; only listed origins may be navigated.',
			suggestedNext: 'Ask the user to add the origin to the allowlist, or clear it to restore the default origin policy.',
		});
	}

	/** Allowlist gate for the page input methods. */
	private assertInputAllowed(): void {
		if (this.statusValue !== 'connected') {
			throw this.sessionClosedError('Input');
		}

		if (this.pendingDialogValue !== null) {
			throw new CdpError('DIALOG_OPEN', 'A JavaScript dialog is open on the page — input is refused until it is handled.', {
				hint: `Dialog (${this.pendingDialogValue.type}): ${this.pendingDialogValue.message}`,
				suggestedNext: 'Call handleDialog(\'accept\' or \'dismiss\') first.',
			});
		}

		if (this.allowedOrigins === undefined) {
			return;
		}

		const origin = this.currentOrigin;
		if (isOriginAllowed(origin, this.allowedOrigins)) {
			return;
		}

		if (origin === undefined) {
			throw new CdpError('ORIGIN_BLOCKED', 'The current page origin is not known to the session, and an origin allowlist is active — input is refused.', {
				hint: 'The page may have navigated to an opaque or undetermined origin.',
				suggestedNext: 'Navigate to an allowed origin first.',
			});
		}

		throw new CdpError('ORIGIN_BLOCKED', `The current page origin ${origin} is not in the ${ALLOWED_ORIGINS_ENV} allowlist — input is refused.`, {
			origin,
			suggestedNext: 'Navigate to an allowed origin first.',
		});
	}

	// ─── Pending command cleanup ──────────────────────────────────────────────

	private failAllPending(error: CdpError): void {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.settle(undefined, error);
		}

		this.pending.clear();
	}
}

// ─── Validation helpers ─────────────────────────────────────────────────────────

function validateTimeout(value: number | undefined, name: string, fallback: number): number {
	if (value === undefined) {
		return fallback;
	}

	if (!Number.isInteger(value) || value <= 0) {
		throw new TypeError(`CdpSession: ${name} must be a positive integer of milliseconds when given; received ${JSON.stringify(value)}.`);
	}

	return value;
}

function validateMouseEvent(params: CdpMouseEventParams): void {
	if (!['mousePressed', 'mouseReleased', 'mouseMoved'].includes(params.type)) {
		throw new TypeError(`dispatchMouseEvent: unsupported event type ${JSON.stringify(params.type)}.`);
	}

	if (!Number.isFinite(params.x) || !Number.isFinite(params.y)) {
		throw new TypeError(`dispatchMouseEvent: x and y must be finite; received x=${params.x}, y=${params.y}.`);
	}
}

function validateKeyEvent(params: CdpKeyEventParams): void {
	if (!['rawKeyDown', 'keyDown', 'keyUp', 'char'].includes(params.type)) {
		throw new TypeError(`dispatchKeyEvent: unsupported event type ${JSON.stringify(params.type)}.`);
	}

	if (params.type === 'char' && (params.text === undefined || params.text === '')) {
		throw new TypeError('dispatchKeyEvent: a char event requires text.');
	}
}
