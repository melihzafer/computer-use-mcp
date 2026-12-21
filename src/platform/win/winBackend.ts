/**
 * Sidecar-backed Windows platform backend (M4.3 / WS4.3).
 *
 * Maps the {@link PlatformBackend} contract onto a {@link SidecarClient}:
 * every call is one typed NDJSON round trip, so the M4.2 robustness
 * guarantees carry over — lazy spawn (nothing starts until the first
 * call; importing this module is side-effect free), per-method
 * deadlines, watchdog respawn and SHA-256 pinning. All coordinates are
 * physical screen pixels (the sidecar is per-monitor-DPI aware);
 * `scale` is informational only.
 *
 * Window operations are hwnd-based: `listWindows()` returns windows
 * whose `id` is the Win32 hwnd, and `focusWindow`/`closeWindow` accept
 * that id directly. For `PlatformBackend` compatibility they also
 * accept a title (case-insensitive exact match, unique or typed
 * failure — NutBackend parity), resolved through one `windows.list`
 * round trip first. `closeWindow` posts WM_CLOSE: graceful, exactly
 * what the close box does; the target may still ask to save/discard or
 * refuse.
 *
 * `focusWindow` verifies the result: the sidecar lists windows in Z
 * order (topmost first), so the foreground window is entry 0 of the
 * visible, non-cloaked, titled set. The backend polls until the
 * focused hwnd is that entry — within a short budget
 * ({@link FOCUS_VERIFY_TIMEOUT_MS}, poll interval
 * {@link FOCUS_VERIFY_POLL_MS}) — and rejects with `FOCUS_FAILED`
 * otherwise, naming the window that actually holds the foreground. The
 * title captured before focusing feeds those diagnostics; a target
 * that retitles after activation still verifies by hwnd, because the
 * hwnd already identifies the window.
 *
 * Every failure is typed: `SidecarError` rejections from the client
 * keep their `BACKEND_UNAVAILABLE` / `PLATFORM_UNSUPPORTED` codes, and
 * backend-detected failures (unknown hwnd, ambiguous title, failed
 * focus verification) reject with {@link WinBackendError} carrying a
 * stable `code` from the sidecar's own vocabulary.
 */
import {
	DEFAULT_MOUSE_BUTTON,
	type CaptureOptions,
	type CaptureResult,
	type DisplayInfo,
	type MouseButton,
	type PlatformBackend,
	type ScrollDirection,
} from '../backend.js';
import type {SidecarClient, SidecarWindowAtPoint, SidecarWindowInfo} from './sidecarClient.js';

/**
 * Focus-verification budget in milliseconds: how long `focusWindow`
 * waits for the target to become the foreground window before
 * reporting `FOCUS_FAILED`. Deliberately short — the sidecar's
 * `SetForegroundWindow` has already answered by the time polling
 * starts, so this only covers the foreground actually settling.
 */
export const FOCUS_VERIFY_TIMEOUT_MS = 500;

/** Delay between focus-verification polls in milliseconds. */
export const FOCUS_VERIFY_POLL_MS = 100;

/**
 * The client surface this module family consumes: every
 * {@link SidecarClient} method the backend (and the selection probe
 * in platform/select.ts) calls. Structural, so unit tests inject a
 * fake without touching the real class.
 */
export type SidecarClientLike = Pick<SidecarClient,
	| 'ping'
	| 'kill'
	| 'capture'
	| 'listDisplays'
	| 'move'
	| 'click'
	| 'down'
	| 'up'
	| 'scroll'
	| 'typeText'
	| 'pressKey'
	| 'listWindows'
	| 'focusWindow'
	| 'closeWindow'
	| 'minimizeWindow'
	| 'restoreWindow'
	| 'windowAtPoint'
>;

/**
 * Injectable clock for the focus-verification loop: wall time plus a
 * sleep, so tests drive the poll deterministically without real
 * timers.
 */
export type SidecarBackendClock = {
	now(): number;
	sleep(ms: number): Promise<void>;
};

/** Constructor options; every dependency is injectable for tests. */
export type SidecarBackendOptions = {
	/** Client to drive (required — unit tests inject a fake). */
	client: SidecarClientLike;
	/** Clock for focus verification (defaults to real time). */
	clock?: SidecarBackendClock;
	/** Focus-verification budget; defaults to {@link FOCUS_VERIFY_TIMEOUT_MS}. */
	focusVerifyTimeoutMs?: number;
	/** Focus-verification poll delay; defaults to {@link FOCUS_VERIFY_POLL_MS}. */
	focusVerifyPollMs?: number;
};

const defaultClock: SidecarBackendClock = {
	now: () => Date.now(),
	async sleep(ms: number): Promise<void> {
		await new Promise<void>((resolve) => {
			setTimeout(resolve, ms);
		});
	},
};

/**
 * Stable machine-readable code for {@link WinBackendError}.
 * `WINDOW_NOT_FOUND` and `FOCUS_FAILED` mirror the sidecar's own
 * remote vocabulary, so the tool layer maps host-detected and
 * sidecar-detected failures identically; `AMBIGUOUS` is already part
 * of the frozen ToolErrorCode registry.
 */
export type WinBackendErrorCode =
	| 'WINDOW_NOT_FOUND'
	| 'FOCUS_FAILED'
	| 'AMBIGUOUS'
	| (string & Record<never, never>);

/** Every backend-detected failure of {@link SidecarBackend} rejects with this class. */
export class WinBackendError extends Error {
	/** Stable failure code (see {@link WinBackendErrorCode}). */
	readonly code: WinBackendErrorCode;

	constructor(code: WinBackendErrorCode, message: string) {
		super(message);
		this.name = 'WinBackendError';
		this.code = code;
	}
}

export class SidecarBackend implements PlatformBackend {
	readonly kind = 'sidecar' as const;

	private readonly client: SidecarClientLike;
	private readonly clock: SidecarBackendClock;
	private readonly focusVerifyTimeoutMs: number;
	private readonly focusVerifyPollMs: number;

	constructor(options: SidecarBackendOptions) {
		this.client = options.client;
		this.clock = options.clock ?? defaultClock;
		this.focusVerifyTimeoutMs = options.focusVerifyTimeoutMs ?? FOCUS_VERIFY_TIMEOUT_MS;
		this.focusVerifyPollMs = options.focusVerifyPollMs ?? FOCUS_VERIFY_POLL_MS;
	}

	/**
	 * Screenshot one display, optionally cropped. `data` is the PNG
	 * the sidecar delivered as base64, already decoded by the client;
	 * `origin`/`scale`/`displayId` describe the region actually
	 * captured.
	 */
	async capture(options: CaptureOptions = {}): Promise<CaptureResult> {
		return this.client.capture(options);
	}

	/** Connected displays with true per-monitor geometry and scale. */
	async listDisplays(): Promise<DisplayInfo[]> {
		return this.client.listDisplays();
	}

	async move(x: number, y: number): Promise<void> {
		await this.client.move(x, y);
	}

	async click(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await this.client.click(button);
	}

	async down(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await this.client.down(button);
	}

	async up(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await this.client.up(button);
	}

	/** Wheel semantics follow Win32: `amount` ticks in `direction`. */
	async scroll(direction: ScrollDirection, amount: number): Promise<void> {
		await this.client.scroll(direction, amount);
	}

	async typeText(text: string): Promise<void> {
		await this.client.typeText(text);
	}

	/** `keys` use the sidecar's key table, e.g. `['ctrl', 's']`. */
	async pressKey(keys: string[]): Promise<void> {
		await this.client.pressKey(keys);
	}

	/** Open windows in Z order (topmost first); `id` is the Win32 hwnd. */
	async listWindows(): Promise<SidecarWindowInfo[]> {
		return this.client.listWindows();
	}

	/**
	 * Top-level (GA_ROOT) window under a physical screen point. A point
	 * over no window resolves to `{found:false}`; the caller fails closed.
	 */
	async windowAtPoint(x: number, y: number): Promise<SidecarWindowAtPoint> {
		return this.client.windowAtPoint(x, y);
	}

	/**
	 * Bring a window to the foreground by hwnd and verify it got
	 * there. A title is also accepted (case-insensitive exact match,
	 * unique or typed failure) and resolved to its hwnd first.
	 */
	async focusWindow(target: string | number): Promise<void> {
		const window = typeof target === 'number'
			? await this.requireWindowByHwnd(target)
			: await this.requireUniqueWindowByTitle(target);
		await this.client.focusWindow(window.id);
		await this.verifyForeground(window.id, window.title);
	}

	/**
	 * Close a window by hwnd: WM_CLOSE is posted — graceful, exactly
	 * what the close box does; the target may still ask to
	 * save/discard or refuse. A title resolves to its unique hwnd
	 * first; a bare hwnd goes straight to the sidecar, which reports
	 * `WINDOW_NOT_FOUND` for stale handles.
	 */
	async closeWindow(target: string | number): Promise<void> {
		const hwnd = typeof target === 'number'
			? target
			: (await this.requireUniqueWindowByTitle(target)).id;
		await this.client.closeWindow(hwnd);
	}

	/**
	 * Minimize a window (ShowWindow SW_MINIMIZE). Accepts an hwnd or a
	 * unique case-insensitive title, like {@link closeWindow}. No
	 * foreground verification: a minimized window is by definition not
	 * the foreground window.
	 */
	async minimizeWindow(target: string | number): Promise<void> {
		await this.client.minimizeWindow(await this.resolveHwnd(target));
	}

	/**
	 * Restore a minimized or maximized window (ShowWindow SW_RESTORE).
	 * Accepts an hwnd or a unique case-insensitive title. Does not steal
	 * the foreground; call {@link focusWindow} to activate it afterwards.
	 */
	async restoreWindow(target: string | number): Promise<void> {
		await this.client.restoreWindow(await this.resolveHwnd(target));
	}

	/** A bare hwnd passes straight through (the sidecar reports stale handles); a title resolves to its unique hwnd. */
	private async resolveHwnd(target: string | number): Promise<number> {
		return typeof target === 'number'
			? target
			: (await this.requireUniqueWindowByTitle(target)).id;
	}

	/**
	 * Snapshot and validate the target before focusing: the hwnd must
	 * exist, and the captured title feeds the verification diagnostics.
	 */
	private async requireWindowByHwnd(hwnd: number): Promise<SidecarWindowInfo> {
		const window = (await this.client.listWindows()).find((entry) => entry.id === hwnd);
		if (window === undefined) {
			throw new WinBackendError('WINDOW_NOT_FOUND', `no open window has the hwnd ${hwnd}; call listWindows() for the valid ids.`);
		}

		return window;
	}

	/** Case-insensitive exact-title match; zero or several matches are typed failures. */
	private async requireUniqueWindowByTitle(title: string): Promise<SidecarWindowInfo> {
		const matches = (await this.client.listWindows())
			.filter((entry) => entry.title.toLowerCase() === title.toLowerCase());
		if (matches.length === 0) {
			throw new WinBackendError('WINDOW_NOT_FOUND', `no open window has the title ${JSON.stringify(title)}.`);
		}

		if (matches.length > 1) {
			const candidates = matches.map((entry) => `${entry.id} (${JSON.stringify(entry.title)})`).join(', ');
			throw new WinBackendError('AMBIGUOUS', `${matches.length} windows match the title ${JSON.stringify(title)}; pass one of their hwnds instead: ${candidates}.`);
		}

		return matches[0]!;
	}

	/**
	 * Poll the window list until the focused hwnd is the foreground
	 * entry. `windows.list` reports Z order (topmost first), so entry
	 * 0 is the foreground window among the visible, non-cloaked,
	 * titled set; a retitled target still matches by hwnd. Recursive
	 * steps instead of an awaited loop keep the await out of a for
	 * body, matching the client's own polling style.
	 * `SidecarError`s from a dying sidecar propagate untouched —
	 * focus verification must never mask a backend failure.
	 */
	private async verifyForeground(hwnd: number, title: string): Promise<void> {
		await this.verifyForegroundStep(hwnd, title, this.clock.now() + this.focusVerifyTimeoutMs);
	}

	private async verifyForegroundStep(hwnd: number, title: string, deadline: number): Promise<void> {
		const foreground = (await this.client.listWindows())[0];
		if (foreground?.id === hwnd) {
			return;
		}

		if (this.clock.now() >= deadline) {
			const detail = foreground === undefined
				? 'the window list is empty'
				: `the foreground window is ${foreground.id} (${JSON.stringify(foreground.title)})`;
			throw new WinBackendError(
				'FOCUS_FAILED',
				`window ${hwnd} (${JSON.stringify(title)}) did not become the foreground window within ${this.focusVerifyTimeoutMs} ms: ${detail}.`,
			);
		}

		await this.clock.sleep(this.focusVerifyPollMs);
		return this.verifyForegroundStep(hwnd, title, deadline);
	}
}
