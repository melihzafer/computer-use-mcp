/**
 * Unit tests for the sidecar-backed Windows platform backend
 * (M4.3 / WS4.3).
 *
 * Everything runs against an injected fake client and a manual clock —
 * no subprocess, no GUI, no real timers. The fake's `windows` array
 * plays the sidecar's Z-ordered window list, so index 0 is the
 * foreground window, exactly as the backend assumes.
 */
import {describe, expect, it} from 'vitest';
import {
	isPlatformBackend,
	type MouseButton,
	type PlatformBackend,
	type ScrollDirection,
} from '../backend.js';
import {
	SidecarError,
	type SidecarCaptureOptions,
	type SidecarCaptureResult,
	type SidecarDisplayInfo,
	type SidecarWindowAtPoint,
	type SidecarWindowInfo,
} from './sidecarClient.js';
import {
	FOCUS_VERIFY_POLL_MS,
	FOCUS_VERIFY_TIMEOUT_MS,
	SidecarBackend,
	WinBackendError,
	type SidecarClientLike,
} from './winBackend.js';

/** One recorded client call, for pinning the mapping verbatim. */
type RecordedCall = {method: string; args: unknown[]};

/**
 * Client fake: every method records its arguments and returns canned
 * data; `failures` injects a typed rejection per client method.
 */
class FakeSidecarClient implements SidecarClientLike {
	readonly calls: RecordedCall[] = [];

	/** Returned by `listWindows` once `listWindowsQueue` is exhausted. */
	windows: SidecarWindowInfo[] = [];

	/** When non-empty, each `listWindows` call shifts one entry instead. */
	listWindowsQueue: SidecarWindowInfo[][] = [];

	displays: SidecarDisplayInfo[] = [
		{
			id: 65537,
			name: '\\\\.\\DISPLAY1',
			x: 0,
			y: 0,
			width: 1920,
			height: 1080,
			scale: 1,
			primary: true,
		},
	];

	captureResult: SidecarCaptureResult = {
		data: Buffer.from('fake-png-bytes'),
		width: 1920,
		height: 1080,
		origin: {x: 0, y: 0},
		scale: 1,
		displayId: 0,
	};

	/** Canned result returned by `windowAtPoint`. */
	windowAtPointResult: SidecarWindowAtPoint = {found: false};

	/** Per-client-method typed rejection, when set. */
	failures: Partial<Record<string, SidecarError>> = {};

	async ping(): Promise<void> {
		this.maybeFail('ping');
		this.record('ping', []);
	}

	async kill(): Promise<void> {
		this.record('kill', []);
	}

	async listDisplays(): Promise<SidecarDisplayInfo[]> {
		this.maybeFail('listDisplays');
		this.record('listDisplays', []);
		return this.displays.map((display) => ({...display}));
	}

	async capture(options: SidecarCaptureOptions = {}): Promise<SidecarCaptureResult> {
		this.maybeFail('capture');
		this.record('capture', [options]);
		return {
			...this.captureResult,
			data: Buffer.from(this.captureResult.data),
			origin: {...this.captureResult.origin},
		};
	}

	async move(x: number, y: number): Promise<void> {
		this.maybeFail('move');
		this.record('move', [x, y]);
	}

	async click(button: MouseButton = 'left'): Promise<void> {
		this.maybeFail('click');
		this.record('click', [button]);
	}

	async down(button: MouseButton = 'left'): Promise<void> {
		this.maybeFail('down');
		this.record('down', [button]);
	}

	async up(button: MouseButton = 'left'): Promise<void> {
		this.maybeFail('up');
		this.record('up', [button]);
	}

	async scroll(direction: ScrollDirection, amount: number): Promise<void> {
		this.maybeFail('scroll');
		this.record('scroll', [direction, amount]);
	}

	async typeText(text: string): Promise<void> {
		this.maybeFail('typeText');
		this.record('typeText', [text]);
	}

	async pressKey(keys: readonly string[]): Promise<void> {
		this.maybeFail('pressKey');
		this.record('pressKey', [[...keys]]);
	}

	async listWindows(): Promise<SidecarWindowInfo[]> {
		this.maybeFail('listWindows');
		this.record('listWindows', []);
		const queued = this.listWindowsQueue.shift();
		const source = queued ?? this.windows;
		return source.map((window) => ({...window}));
	}

	async focusWindow(id: number): Promise<void> {
		this.maybeFail('focusWindow');
		this.record('focusWindow', [id]);
	}

	async closeWindow(id: number): Promise<void> {
		this.maybeFail('closeWindow');
		this.record('closeWindow', [id]);
	}

	async minimizeWindow(id: number): Promise<void> {
		this.maybeFail('minimizeWindow');
		this.record('minimizeWindow', [id]);
	}

	async restoreWindow(id: number): Promise<void> {
		this.maybeFail('restoreWindow');
		this.record('restoreWindow', [id]);
	}

	async windowAtPoint(x: number, y: number): Promise<SidecarWindowAtPoint> {
		this.maybeFail('windowAtPoint');
		this.record('windowAtPoint', [x, y]);
		return this.windowAtPointResult;
	}

	/** Fail with the configured typed error when one is set for `method`. */
	private maybeFail(method: string): void {
		const failure = this.failures[method];
		if (failure !== undefined) {
			throw failure;
		}
	}

	private record(method: string, args: unknown[]): void {
		this.calls.push({method, args});
	}
}

/** Deterministic clock: `sleep` advances virtual time by the delay. */
class ManualClock {
	private time = 10_000;

	now(): number {
		return this.time;
	}

	async sleep(ms: number): Promise<void> {
		this.time += ms;
	}
}

type Harness = {
	backend: SidecarBackend;
	client: FakeSidecarClient;
	clock: ManualClock;
};

/**
 * The optional window contract as a required-method view, so tests can
 * call it through the interface. Fails loudly when a backend omits
 * the optional methods instead of silently skipping them.
 */
type WindowCapableBackend = PlatformBackend & {
	focusWindow(title: string): Promise<void>;
	closeWindow(title: string): Promise<void>;
};

function asWindowCapable(backend: PlatformBackend): WindowCapableBackend {
	if (typeof backend.focusWindow !== 'function' || typeof backend.closeWindow !== 'function') {
		throw new Error('the backend must implement the optional window contract');
	}

	// The guard above proved both methods exist; the cast only drops the
	// optionality that property-level narrowing cannot express.
	return backend as WindowCapableBackend;
}

function createHarness(overrides: {
	windows?: SidecarWindowInfo[];
	focusVerifyTimeoutMs?: number;
	focusVerifyPollMs?: number;
} = {}): Harness {
	const client = new FakeSidecarClient();
	if (overrides.windows !== undefined) {
		client.windows = overrides.windows;
	}

	const clock = new ManualClock();
	const backend = new SidecarBackend({
		client,
		clock,
		focusVerifyTimeoutMs: overrides.focusVerifyTimeoutMs ?? FOCUS_VERIFY_TIMEOUT_MS,
		focusVerifyPollMs: overrides.focusVerifyPollMs ?? FOCUS_VERIFY_POLL_MS,
	});
	return {backend, client, clock};
}

/** Capture the rejection of `promise` as a value, failing hard on success. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error('expected the call to reject');
		},
		(reason: unknown) => reason,
	);
}

describe('SidecarBackend contract', () => {
	it('satisfies the PlatformBackend duck type and names its kind', () => {
		const {backend} = createHarness();
		const asPlatform: PlatformBackend = backend;
		expect(isPlatformBackend(asPlatform)).toBe(true);
		expect(backend.kind).toBe('sidecar');
	});

	it('never touches the client when constructed, so importing the module spawns nothing', () => {
		const client = new FakeSidecarClient();
		const backend = new SidecarBackend({client});
		expect(backend.kind).toBe('sidecar');
		expect(client.calls).toEqual([]);
	});
});

describe('capture and displays', () => {
	it('returns the sidecar capture verbatim, including its metadata', async () => {
		const {backend, client} = createHarness();
		client.captureResult = {
			data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
			width: 3840,
			height: 2160,
			origin: {x: 1920, y: 0},
			scale: 1.5,
			displayId: 65537,
		};

		const region = {
			x: 1920,
			y: 0,
			width: 800,
			height: 600,
		};
		const shot = await backend.capture({displayId: 65537, region});
		expect(shot.data.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
		expect(shot.width).toBe(3840);
		expect(shot.height).toBe(2160);
		expect(shot.origin).toEqual({x: 1920, y: 0});
		expect(shot.scale).toBe(1.5);
		expect(shot.displayId).toBe(65537);
	});

	it('forwards capture options and defaults to the primary display', async () => {
		const {backend, client} = createHarness();
		const region = {
			x: -1920,
			y: 0,
			width: 100,
			height: 50,
		};
		await backend.capture();
		await backend.capture({displayId: 2, region});
		expect(client.calls).toEqual([
			{method: 'capture', args: [{}]},
			{method: 'capture', args: [{displayId: 2, region}]},
		]);
	});

	it('passes the display list through untouched', async () => {
		const {backend, client} = createHarness();
		const displays = await backend.listDisplays();
		expect(displays).toEqual([
			{
				id: 65537,
				name: '\\\\.\\DISPLAY1',
				x: 0,
				y: 0,
				width: 1920,
				height: 1080,
				scale: 1,
				primary: true,
			},
		]);
		expect(client.calls).toEqual([{method: 'listDisplays', args: []}]);
	});
});

describe('input method mapping', () => {
	it('maps every pointer, wheel and keyboard call verbatim', async () => {
		const {backend, client} = createHarness();
		await backend.move(1250, -40);
		await backend.click();
		await backend.click('right');
		await backend.down('middle');
		await backend.up('middle');
		await backend.scroll('down', 3);
		await backend.typeText('ğüşü öç ıİ');
		await backend.pressKey(['ctrl', 's']);
		expect(client.calls).toEqual([
			{method: 'move', args: [1250, -40]},
			{method: 'click', args: ['left']},
			{method: 'click', args: ['right']},
			{method: 'down', args: ['middle']},
			{method: 'up', args: ['middle']},
			{method: 'scroll', args: ['down', 3]},
			{method: 'typeText', args: ['ğüşü öç ıİ']},
			{method: 'pressKey', args: [['ctrl', 's']]},
		]);
	});
});

describe('window enumeration', () => {
	it('lists windows with hwnd ids in Z order', async () => {
		const windows = [
			{id: 4242, title: 'Notepad', process: 'notepad.exe'},
			{id: 505, title: 'Terminal'},
		];
		const {backend, client} = createHarness({windows});
		expect(await backend.listWindows()).toEqual(windows);
		expect(client.calls).toEqual([{method: 'listWindows', args: []}]);
	});
});

describe('windowAtPoint', () => {
	it('passes the coordinates through and returns a found window verbatim', async () => {
		const {backend, client} = createHarness();
		const found: SidecarWindowAtPoint = {
			found: true,
			hwnd: 4242,
			title: 'Notepad',
			pid: 1234,
			exe: 'C:\\Windows\\System32\\notepad.exe',
		};
		client.windowAtPointResult = found;
		expect(await backend.windowAtPoint(100, -20)).toEqual(found);
		expect(client.calls).toEqual([{method: 'windowAtPoint', args: [100, -20]}]);
	});

	it('passes through a not-found result unchanged', async () => {
		const {backend, client} = createHarness();
		client.windowAtPointResult = {found: false};
		expect(await backend.windowAtPoint(9999, 9999)).toEqual({found: false});
		expect(client.calls).toEqual([{method: 'windowAtPoint', args: [9999, 9999]}]);
	});
});

describe('focusWindow', () => {
	it('focuses by hwnd and verifies the foreground on the first poll', async () => {
		const {backend, client, clock} = createHarness({
			windows: [
				{id: 4242, title: 'Untitled - Notepad'},
				{id: 505, title: 'Terminal'},
			],
		});

		await backend.focusWindow(4242);
		expect(client.calls).toEqual([
			{method: 'listWindows', args: []},
			{method: 'focusWindow', args: [4242]},
			{method: 'listWindows', args: []},
		]);
		expect(clock.now()).toBe(10_000);
	});

	it('keeps polling until the target reaches the top of the Z order', async () => {
		const {backend, client, clock} = createHarness({
			windows: [
				{id: 4242, title: 'Untitled - Notepad'},
				{id: 505, title: 'Terminal'},
			],
			focusVerifyTimeoutMs: 300,
			focusVerifyPollMs: 100,
		});

		const otherOnTop: SidecarWindowInfo[] = [
			{id: 505, title: 'Terminal'},
			{id: 4242, title: 'Untitled - Notepad'},
		];
		client.listWindowsQueue = [
			[{id: 4242, title: 'Untitled - Notepad'}], // pre-focus snapshot
			otherOnTop, // verify poll 1: still behind
			otherOnTop, // verify poll 2: still behind
		];

		await backend.focusWindow(4242);
		expect(client.calls.filter((call) => call.method === 'listWindows')).toHaveLength(4);
		expect(client.calls.filter((call) => call.method === 'focusWindow')).toEqual([{method: 'focusWindow', args: [4242]}]);
		expect(clock.now()).toBe(10_200);
	});

	it('reports FOCUS_FAILED with the actual foreground window on mismatch', async () => {
		const {backend, client, clock} = createHarness({
			windows: [
				{id: 505, title: 'Terminal'},
				{id: 4242, title: 'Untitled - Notepad'},
			],
			focusVerifyTimeoutMs: 300,
			focusVerifyPollMs: 100,
		});

		const error = await rejectionOf(backend.focusWindow(4242));
		expect(error).toBeInstanceOf(WinBackendError);
		expect((error as WinBackendError).code).toBe('FOCUS_FAILED');
		expect((error as WinBackendError).message).toContain('505');
		expect((error as WinBackendError).message).toContain('Terminal');
		// The focus request itself was attempted exactly once.
		expect(client.calls.filter((call) => call.method === 'focusWindow')).toEqual([{method: 'focusWindow', args: [4242]}]);
		// One pre-check plus four verify polls (t = 0, 100, 200, 300 ms).
		expect(client.calls.filter((call) => call.method === 'listWindows')).toHaveLength(5);
		expect(clock.now()).toBe(10_300);
	});

	it('still counts a retitled foreground window as focused', async () => {
		const {backend, client, clock} = createHarness({
			windows: [{id: 4242, title: 'readme.txt - Notepad'}],
		});
		client.listWindowsQueue = [
			[{id: 4242, title: 'Untitled - Notepad'}], // pre-focus snapshot: old title
		];

		await backend.focusWindow(4242);
		expect(clock.now()).toBe(10_000);
	});

	it('rejects an unknown hwnd before touching the sidecar', async () => {
		const {backend, client} = createHarness({windows: [{id: 505, title: 'Terminal'}]});
		const error = await rejectionOf(backend.focusWindow(999));
		expect(error).toBeInstanceOf(WinBackendError);
		expect((error as WinBackendError).code).toBe('WINDOW_NOT_FOUND');
		expect(client.calls).toEqual([{method: 'listWindows', args: []}]);
	});

	it('focuses by case-insensitive exact title through the interface contract', async () => {
		const {backend, client} = createHarness({
			windows: [
				{id: 4242, title: 'Untitled - Notepad'},
				{id: 505, title: 'Terminal'},
			],
		});

		const asPlatform = asWindowCapable(backend);
		await asPlatform.focusWindow('untitled - notepad');
		expect(client.calls.filter((call) => call.method === 'focusWindow')).toEqual([{method: 'focusWindow', args: [4242]}]);
	});

	it('reports AMBIGUOUS with candidates when a title matches several windows', async () => {
		const {backend, client} = createHarness({
			windows: [
				{id: 4242, title: 'Notepad'},
				{id: 777, title: 'Notepad'},
			],
		});

		const error = await rejectionOf(backend.focusWindow('notepad'));
		expect(error).toBeInstanceOf(WinBackendError);
		expect((error as WinBackendError).code).toBe('AMBIGUOUS');
		expect((error as WinBackendError).message).toContain('4242');
		expect((error as WinBackendError).message).toContain('777');
		expect(client.calls).toEqual([{method: 'listWindows', args: []}]);
	});

	it('reports WINDOW_NOT_FOUND for a title with no match', async () => {
		const {backend} = createHarness({windows: [{id: 505, title: 'Terminal'}]});
		const error = await rejectionOf(backend.focusWindow('nope'));
		expect(error).toBeInstanceOf(WinBackendError);
		expect((error as WinBackendError).code).toBe('WINDOW_NOT_FOUND');
	});
});

describe('closeWindow', () => {
	it('posts WM_CLOSE to the hwnd without a lookup round trip', async () => {
		const {backend, client} = createHarness({windows: [{id: 4242, title: 'Untitled - Notepad'}]});
		await backend.closeWindow(4242);
		expect(client.calls).toEqual([{method: 'closeWindow', args: [4242]}]);
	});

	it('resolves a title to its unique hwnd first', async () => {
		const {backend, client} = createHarness({
			windows: [
				{id: 4242, title: 'Untitled - Notepad'},
				{id: 505, title: 'Terminal'},
			],
		});

		const asPlatform = asWindowCapable(backend);
		await asPlatform.closeWindow('UNTITLED - NOTEPAD');
		expect(client.calls).toEqual([
			{method: 'listWindows', args: []},
			{method: 'closeWindow', args: [4242]},
		]);
	});

	it('keeps the title-resolution failures of focusWindow', async () => {
		const missing = createHarness({windows: [{id: 505, title: 'Terminal'}]});
		const missingError = await rejectionOf(missing.backend.closeWindow('Notepad'));
		expect(missingError).toBeInstanceOf(WinBackendError);
		expect((missingError as WinBackendError).code).toBe('WINDOW_NOT_FOUND');

		const ambiguous = createHarness({
			windows: [
				{id: 4242, title: 'Notepad'},
				{id: 777, title: 'Notepad'},
			],
		});
		const ambiguousError = await rejectionOf(ambiguous.backend.closeWindow('Notepad'));
		expect(ambiguousError).toBeInstanceOf(WinBackendError);
		expect((ambiguousError as WinBackendError).code).toBe('AMBIGUOUS');
	});
});

describe('typed failure passthrough', () => {
	it('propagates sidecar failures with their BACKEND_UNAVAILABLE code intact', async () => {
		const {backend, client} = createHarness();
		client.failures.capture = new SidecarError(
			'timeout',
			'BACKEND_UNAVAILABLE',
			'sidecar request "capture" (id 3) timed out after 5000 ms.',
		);

		const error = await rejectionOf(backend.capture());
		expect(error).toBeInstanceOf(SidecarError);
		const sidecarError = error as SidecarError;
		expect(sidecarError.code).toBe('BACKEND_UNAVAILABLE');
		expect(sidecarError.kind).toBe('timeout');
	});

	it('propagates a windowAtPoint SidecarError untouched', async () => {
		const {backend, client} = createHarness();
		client.failures.windowAtPoint = new SidecarError(
			'protocol',
			'BACKEND_UNAVAILABLE',
			'the sidecar "windowAtPoint" response is malformed.',
		);

		const error = await rejectionOf(backend.windowAtPoint(1, 2));
		expect(error).toBeInstanceOf(SidecarError);
		const sidecarError = error as SidecarError;
		expect(sidecarError.code).toBe('BACKEND_UNAVAILABLE');
		expect(sidecarError.kind).toBe('protocol');
	});

	it('propagates the sidecar\'s own FOCUS_FAILED remote error untouched', async () => {
		const {backend, client} = createHarness({windows: [{id: 4242, title: 'Untitled - Notepad'}]});
		client.failures.focusWindow = new SidecarError(
			'remote',
			'FOCUS_FAILED',
			'SetForegroundWindow failed (GetLastError=5)',
		);

		const error = await rejectionOf(backend.focusWindow(4242));
		expect(error).toBeInstanceOf(SidecarError);
		const sidecarError = error as SidecarError;
		expect(sidecarError.code).toBe('FOCUS_FAILED');
		expect(sidecarError.kind).toBe('remote');
	});

	it('never masks a dying sidecar as a focus-verification failure', async () => {
		const {backend, client} = createHarness({windows: [{id: 4242, title: 'Untitled - Notepad'}]});
		client.failures.listWindows = new SidecarError(
			'exit',
			'BACKEND_UNAVAILABLE',
			'the Windows sidecar exited unexpectedly (code=1) while 1 request(s) were pending.',
		);

		const error = await rejectionOf(backend.focusWindow(4242));
		expect(error).toBeInstanceOf(SidecarError);
		expect((error as SidecarError).code).toBe('BACKEND_UNAVAILABLE');
	});
});

describe('minimizeWindow / restoreWindow', () => {
	it('minimizes and restores by hwnd without verifying the foreground (a minimized window is not foreground)', async () => {
		const {backend, client} = createHarness({windows: [{id: 4242, title: 'Untitled - Notepad'}, {id: 505, title: 'Terminal'}]});
		await backend.minimizeWindow(4242);
		await backend.restoreWindow(505);
		expect(client.calls.filter((call) => call.method !== 'listWindows')).toEqual([
			{method: 'minimizeWindow', args: [4242]},
			{method: 'restoreWindow', args: [505]},
		]);
	});

	it('resolves a unique case-insensitive title to its hwnd first', async () => {
		const {backend, client} = createHarness({windows: [{id: 4242, title: 'Untitled - Notepad'}, {id: 505, title: 'Terminal'}]});
		await backend.minimizeWindow('untitled - notepad');
		expect(client.calls.filter((call) => call.method === 'minimizeWindow')).toEqual([{method: 'minimizeWindow', args: [4242]}]);
	});

	it('fails with a typed WINDOW_NOT_FOUND for an unknown title', async () => {
		const {backend, client} = createHarness({windows: [{id: 505, title: 'Terminal'}]});
		const error = await rejectionOf(backend.restoreWindow('Nope'));
		expect(error).toBeInstanceOf(WinBackendError);
		expect((error as WinBackendError).code).toBe('WINDOW_NOT_FOUND');
		expect(client.calls.some((call) => call.method === 'restoreWindow')).toBe(false);
	});
});
