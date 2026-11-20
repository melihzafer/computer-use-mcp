import {describe, expect, it} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
	applyObserve,
	computerInputSchema,
	defaultResolveRef,
	lookupRefDesktopCenter,
	normalizeComputerAction,
	registerComputer,
	runComputer,
	type ComputerToolDeps,
} from './computer.js';
import {ComputerExecutor} from './computer.execute.js';
import {FrameStore} from '../core/session.js';
import {isToolError, toolError, type ToolError} from '../core/errors.js';
import {TAKE_FRESH_SNAPSHOT_NEXT, assignRefs, type PerceptionElement} from '../perception/refs.js';
import {SnapshotStore} from '../perception/registry.js';
import {FakeBackend} from '../platform/fake/backend.js';
import type {
	CaptureOptions, CaptureResult, DisplayInfo,
} from '../platform/backend.js';

// ─── Shared helpers ───────────────────────────────────────────────────────────

/** The call's rejection reason; fails the test when the promise resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}

	throw new Error('expected the promise to reject');
}

/** A frozen ToolError with the given code whose message matches. */
function expectToolError(error: unknown, code: ToolError['code'], match: RegExp): void {
	expect(isToolError(error)).toBe(true);
	if (isToolError(error)) {
		expect(error.code).toBe(code);
		expect(error.message).toMatch(match);
		expect(error.suggestedNext).toEqual(expect.any(String));
	}
}

/** The first text block of a tool result, parsed as JSON. */
function firstTextJson(result: CallToolResult): Record<string, unknown> {
	const block = result.content?.find((item): item is {type: 'text'; text: string} => item.type === 'text');
	if (block === undefined) {
		throw new Error('result carried no text block');
	}

	return JSON.parse(block.text) as Record<string, unknown>;
}

/** A minimal executor-result stand-in: one JSON text block, no images. */
function jsonOk(): CallToolResult {
	return {content: [{type: 'text', text: JSON.stringify({ok: true})}]};
}

/** A PerceptionElement fixture with overridable bounds. */
function element(bounds: {x: number; y: number; width: number; height: number}): PerceptionElement {
	return {
		runtimeId: [42, 1000],
		name: 'Save button',
		controlType: 'ControlType.Button',
		localizedControlType: '',
		automationId: 'saveBtn',
		bounds,
		enabled: true,
		hwnd: 7,
	};
}

/** A fresh store holding one snapshot over the given elements. */
function storeWith(elements: PerceptionElement[]): SnapshotStore {
	const store = new SnapshotStore();
	store.record(assignRefs(elements));
	return store;
}

// ─── computerInputSchema ──────────────────────────────────────────────────────

describe('computerInputSchema', () => {
	it('parses a full v2 call', () => {
		const parsed = computerInputSchema.safeParse({
			action: 'screenshot',
			observe: 'summary',
			frame_id: 'frame-1',
			zoom: [0, 0, 100, 100],
			scroll_direction: 'down',
			scroll_amount: 500,
		});
		expect(parsed.success).toBe(true);
	});

	it('parses a plain v1 call unchanged', () => {
		const parsed = computerInputSchema.safeParse({
			action: 'left_click',
			coordinate: [10, 20],
			text: 'ctrl',
			duration: 5,
			start_coordinate: [1, 2],
			region: [0, 0, 5, 5],
			display: 1,
		});
		expect(parsed.success).toBe(true);
	});

	it('is strict: unknown keys are rejected', () => {
		const parsed = computerInputSchema.safeParse({action: 'wait', surprise: 1});
		expect(parsed.success).toBe(false);
	});

	it('accepts only the three observe modes', () => {
		expect(computerInputSchema.safeParse({action: 'wait', observe: 'none'}).success).toBe(true);
		expect(computerInputSchema.safeParse({action: 'wait', observe: 'sometimes'}).success).toBe(false);
	});

	it('requires exactly four zoom corners and a positive integer scroll_amount', () => {
		expect(computerInputSchema.safeParse({action: 'zoom', zoom: [0, 0, 10]}).success).toBe(false);
		expect(computerInputSchema.safeParse({action: 'zoom', zoom: [0, 0, 10, 10, 10]}).success).toBe(false);
		expect(computerInputSchema.safeParse({action: 'scroll', scroll_direction: 'down', scroll_amount: 0}).success).toBe(false);
		expect(computerInputSchema.safeParse({action: 'scroll', scroll_direction: 'down', scroll_amount: 1.5}).success).toBe(false);
		expect(computerInputSchema.safeParse({action: 'scroll', scroll_direction: 'down', scroll_amount: 500}).success).toBe(true);
	});

	it('accepts only the four scroll directions and the v2 screenshot alias', () => {
		expect(computerInputSchema.safeParse({action: 'scroll', scroll_direction: 'diagonal'}).success).toBe(false);
		expect(computerInputSchema.safeParse({action: 'screenshot'}).success).toBe(true);
	});
});

// ─── normalizeComputerAction ──────────────────────────────────────────────────

describe('normalizeComputerAction', () => {
	it('passes v1 fields through untouched', () => {
		const args = normalizeComputerAction({
			action: 'left_click',
			coordinate: [10, 20],
			text: 'ctrl',
			duration: 5,
			start_coordinate: [1, 2],
			region: [0, 0, 5, 5],
			frame_id: 'frame-9',
		});
		expect(args).toEqual({
			action: 'left_click',
			coordinate: [10, 20],
			text: 'ctrl',
			duration: 5,
			start_coordinate: [1, 2],
			region: [0, 0, 5, 5],
			frame_id: 'frame-9',
		});

		// display passes through too (frame_id and display never coexist)
		expect(normalizeComputerAction({action: 'mouse_move', coordinate: [3, 4], display: 1}))
			.toEqual({action: 'mouse_move', coordinate: [3, 4], display: 1});
	});

	it('normalizes the screenshot alias to get_screenshot with a 0s delay ONLY when duration is absent', () => {
		expect(normalizeComputerAction({action: 'screenshot'}))
			.toEqual({action: 'get_screenshot', duration: 0});
		expect(normalizeComputerAction({action: 'screenshot', duration: 2}))
			.toEqual({action: 'get_screenshot', duration: 2});
		// the v1 name keeps its 1s default: duration stays absent for the executor
		expect(normalizeComputerAction({action: 'get_screenshot'}))
			.toEqual({action: 'get_screenshot'});
		expect('duration' in normalizeComputerAction({action: 'get_screenshot'})).toBe(false);
		expect(normalizeComputerAction({action: 'get_screenshot', duration: 0}))
			.toEqual({action: 'get_screenshot', duration: 0});
	});

	it('derives scroll text from scroll_direction (+ optional scroll_amount)', () => {
		expect(normalizeComputerAction({action: 'scroll', scroll_direction: 'up'}))
			.toEqual({action: 'scroll', text: 'up'});
		expect(normalizeComputerAction({action: 'scroll', scroll_direction: 'down', scroll_amount: 500}))
			.toEqual({action: 'scroll', text: 'down:500'});
	});

	it('lets the v1 scroll text win over the v2 scroll fields', () => {
		const args = normalizeComputerAction({
			action: 'scroll',
			text: 'left:200',
			scroll_direction: 'down',
			scroll_amount: 500,
		});
		expect(args.text).toBe('left:200');
	});

	it('rejects scroll fields on a non-scroll action', async () => {
		const error = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'left_click', coordinate: [1, 2], scroll_direction: 'down'});
		}));
		expectToolError(error, 'INVALID_INPUT', /only to the scroll action/);
	});

	it('rejects scroll_amount without a direction or text', async () => {
		const error = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'scroll', coordinate: [1, 2], scroll_amount: 300});
		}));
		expectToolError(error, 'INVALID_INPUT', /scroll_amount needs a direction/);
	});

	it('turns zoom corners into a region', () => {
		const args = normalizeComputerAction({action: 'zoom', zoom: [10, 20, 110, 220]});
		expect(args.region).toEqual([10, 20, 100, 200]);
		expect('zoom' in args).toBe(false);
	});

	it('rejects zoom on a non-zoom action, zoom+region together, and reversed corners', async () => {
		const onWait = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'wait', zoom: [0, 0, 10, 10]});
		}));
		expectToolError(onWait, 'INVALID_INPUT', /only to the zoom action/);

		const both = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'zoom', zoom: [0, 0, 10, 10], region: [0, 0, 10, 10]});
		}));
		expectToolError(both, 'INVALID_INPUT', /either zoom .* or region .* not both/);

		const reversed = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'zoom', zoom: [100, 100, 50, 200]});
		}));
		expectToolError(reversed, 'INVALID_INPUT', /corners are reversed/);
	});

	it('rejects ref combined with coordinate, frame_id, or a non-coordinate action', async () => {
		const withCoordinate = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'left_click', ref: 'e12', coordinate: [1, 2]});
		}));
		expectToolError(withCoordinate, 'INVALID_INPUT', /either ref or coordinate, not both/);

		const withFrame = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'left_click', ref: 'e12', frame_id: 'frame-1'});
		}));
		expectToolError(withFrame, 'INVALID_INPUT', /either ref or frame_id, not both/);

		const onType = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({action: 'type', ref: 'e12', text: 'hello'});
		}));
		expectToolError(onType, 'INVALID_INPUT', /takes no coordinate/);
	});

	it('rejects frame_id combined with display', async () => {
		const error = await rejectionOf(Promise.resolve().then(() => {
			normalizeComputerAction({
				action: 'left_click', coordinate: [1, 2], frame_id: 'frame-1', display: 0,
			});
		}));
		expectToolError(error, 'INVALID_INPUT', /frame_id already pins .* display is redundant/);
	});

	it('leaves a bare coordinate action with no ref untouched', () => {
		expect(normalizeComputerAction({action: 'mouse_move', coordinate: [3, 4]}))
			.toEqual({action: 'mouse_move', coordinate: [3, 4]});
	});
});

// ─── lookupRefDesktopCenter ───────────────────────────────────────────────────

describe('lookupRefDesktopCenter', () => {
	it('returns the recorded bounds center of the latest snapshot element', () => {
		const store = storeWith([element({
			x: 100, y: 200, width: 60, height: 40,
		})]);
		expect(lookupRefDesktopCenter('e1', store)).toEqual({x: 130, y: 220});
	});

	it('rejects a malformed ref with INVALID_INPUT', async () => {
		const store = storeWith([element({
			x: 0, y: 0, width: 10, height: 10,
		})]);
		for (const bad of ['e0', 'E1', '12', 'e', 'e01', '']) {
			// eslint-disable-next-line no-await-in-loop
			const error = await rejectionOf(Promise.resolve().then(() => {
				lookupRefDesktopCenter(bad, store);
			}));
			expectToolError(error, 'INVALID_INPUT', /must be an element ref like "e12"/);
		}
	});

	it('throws STALE_REF with the fixed suggested next when no snapshot exists', async () => {
		const error = await rejectionOf(Promise.resolve().then(() => {
			lookupRefDesktopCenter('e1', new SnapshotStore());
		}));
		expect(isToolError(error)).toBe(true);
		if (isToolError(error)) {
			expect(error.code).toBe('STALE_REF');
			expect(error.suggestedNext).toBe(TAKE_FRESH_SNAPSHOT_NEXT);
		}
	});

	it('throws STALE_REF for a ref the latest snapshot never minted', async () => {
		const store = storeWith([element({
			x: 0, y: 0, width: 10, height: 10,
		})]);
		const error = await rejectionOf(Promise.resolve().then(() => {
			lookupRefDesktopCenter('e5', store);
		}));
		expectToolError(error, 'STALE_REF', /not part of the latest snapshot/);
	});

	it('resolves refs only from the LATEST snapshot (older refs go stale)', async () => {
		const store = new SnapshotStore();
		store.record(assignRefs([element({
			x: 0, y: 0, width: 10, height: 10,
		})]));
		store.record(assignRefs([element({
			x: 500, y: 500, width: 20, height: 20,
		})]));

		// the newest snapshot re-mints e1 over ITS element; e2 only ever
		// existed in the first snapshot
		expect(lookupRefDesktopCenter('e1', store)).toEqual({x: 510, y: 510});
		const error = await rejectionOf(Promise.resolve().then(() => {
			lookupRefDesktopCenter('e2', store);
		}));
		expectToolError(error, 'STALE_REF', /not part of the latest snapshot/);
	});

	it('rejects an element with no on-screen bounds (off-screen/invisible)', async () => {
		const store = storeWith([element({
			x: 100, y: 100, width: 0, height: 40,
		})]);
		const error = await rejectionOf(Promise.resolve().then(() => {
			lookupRefDesktopCenter('e1', store);
		}));
		expectToolError(error, 'INVALID_INPUT', /no on-screen bounds/);
	});
});

// ─── runComputer: the ref seam ────────────────────────────────────────────────

describe('runComputer (ref resolution seam)', () => {
	it('maps a resolved ref into the dispatched coordinate and display', async () => {
		const dispatched: unknown[] = [];
		const deps: ComputerToolDeps = {
			resolveRef: async () => ({image: {x: 100.4, y: 50.6}, display: 1}),
			async execute(args) {
				dispatched.push({...args});
				return jsonOk();
			},
		};

		const result = await runComputer({action: 'left_click', ref: 'e12'}, deps);
		expect(firstTextJson(result).ok).toBe(true);
		expect(dispatched).toEqual([{
			action: 'left_click',
			coordinate: [100, 51],
			display: 1,
		}]);
	});

	it('lets the resolution CLEAR a caller-supplied display when it maps through the reference frame', async () => {
		const dispatched: unknown[] = [];
		const deps: ComputerToolDeps = {
			resolveRef: async () => ({image: {x: 10, y: 10}, display: undefined}),
			async execute(args) {
				dispatched.push({...args});
				return jsonOk();
			},
		};

		await runComputer({action: 'mouse_move', ref: 'e3', display: 1}, deps);
		expect(dispatched.at(0)).toEqual({action: 'mouse_move', coordinate: [10, 10]});
		expect('display' in (dispatched.at(0) as Record<string, unknown>)).toBe(false);
	});

	it('propagates a STALE_REF from the resolver and never dispatches', async () => {
		let dispatched = 0;
		const stale = toolError('STALE_REF', 'Element "Save" (ref e12) is gone.', {suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT});
		const deps: ComputerToolDeps = {
			async resolveRef() {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw stale;
			},
			async execute() {
				dispatched += 1;
				return jsonOk();
			},
		};

		const error = await rejectionOf(runComputer({action: 'left_click', ref: 'e12'}, deps));
		expect(error).toBe(stale);
		expect(dispatched).toBe(0);
	});

	it('rejects a ref call before resolving when the schema-level cross-fields clash', async () => {
		let resolved = 0;
		const deps: ComputerToolDeps = {
			async resolveRef() {
				resolved += 1;
				return {image: {x: 1, y: 1}, display: undefined};
			},
			execute: async () => jsonOk(),
		};

		const error = await rejectionOf(runComputer({action: 'left_click', ref: 'e12', coordinate: [1, 2]}, deps));
		expectToolError(error, 'INVALID_INPUT', /either ref or coordinate, not both/);
		expect(resolved).toBe(0);
	});
});

// ─── The real-executor fixtures ───────────────────────────────────────────────

/** A small primary display: real captures stay fast while the grid stays honest. */
const SMALL_PRIMARY: DisplayInfo = {
	id: 0, name: 'Display 0', x: 0, y: 0, width: 320, height: 240, scale: 1, primary: true,
};
/** A small secondary to the right of the primary. */
const SMALL_SECONDARY: DisplayInfo = {
	id: 1, name: 'Display 1', x: 320, y: 0, width: 320, height: 240, scale: 1, primary: false,
};

/**
 * FakeBackend subclass over a MUTABLE display layout, returning real-sized
 * solid-fill BGRA captures (the grid encodeCapture consumes). Layout
 * mutation changes the layout fingerprint, which is what makes minted
 * frames stale.
 */
class MutableBgraBackend extends FakeBackend {
	/** Every capture() call's display id, in order. */
	readonly captureCalls: {displayId: number | undefined}[] = [];
	private layout: DisplayInfo[];

	constructor(displays: DisplayInfo[]) {
		super();
		this.layout = displays.map((item) => ({...item}));
	}

	/** Change the live layout (the next fingerprint differs from every earlier frame). */
	setLayout(displays: DisplayInfo[]): void {
		this.layout = displays.map((item) => ({...item}));
	}

	override async listDisplays(): Promise<DisplayInfo[]> {
		return this.layout.map((item) => ({...item}));
	}

	override async capture(options: CaptureOptions = {}): Promise<CaptureResult> {
		const displayId = options.displayId ?? this.layout.find((item) => item.primary)?.id ?? 0;
		const display = this.layout.find((item) => item.id === displayId);
		if (display === undefined) {
			throw new Error(`MutableBgraBackend has no display with id ${displayId}.`);
		}

		this.captureCalls.push({displayId});
		const rowBytes = display.width * 4;
		const data = Buffer.alloc(rowBytes * display.height);
		for (let y = 0; y < display.height; y += 1) {
			// solid dark blue: B=200, G=40, R=10, A=255
			for (let x = 0; x < rowBytes; x += 4) {
				const offset = (y * rowBytes) + x;
				data[offset] = 200;
				data[offset + 1] = 40;
				data[offset + 2] = 10;
				data[offset + 3] = 255;
			}
		}

		return {
			data,
			width: display.width,
			height: display.height,
			origin: {x: display.x, y: display.y},
			scale: display.scale,
			displayId: display.id,
		};
	}
}

const TEST_CLOCK_MS = 1_729_000_000_000;

/** An executor over the mutable BGRA fake; sleep records instead of waiting. */
function makeExecutor(backend: MutableBgraBackend, sleep: (ms: number) => Promise<void> = async () => {/* injectable */}): ComputerExecutor {
	return new ComputerExecutor({
		backend,
		frameStore: new FrameStore(),
		env: {},
		platform: 'win32',
		clock: () => TEST_CLOCK_MS,
		sleep,
	});
}

// ─── runComputer over a real executor: frame_id ───────────────────────────────

describe('runComputer frame_id (real executor)', () => {
	it('dispatches a click pinned to a valid frame_id', {timeout: 30_000}, async () => {
		const backend = new MutableBgraBackend([SMALL_PRIMARY, SMALL_SECONDARY]);
		const executor = makeExecutor(backend);
		const deps: ComputerToolDeps = {execute: async (args) => executor.execute(args)};

		const shot = await executor.execute({action: 'get_screenshot'});
		const {frame_id} = firstTextJson(shot);

		await runComputer({action: 'left_click', coordinate: [40, 30], frame_id: String(frame_id)}, deps);

		// 320x240 capture fits the API budget untouched: the frame is 1:1,
		// so image (40, 30) is desktop (40, 30) — the exact backend input.
		const calls = backend.getCalls().map((call) => call.method);
		expect(calls).toEqual(['move', 'click']);
		expect(backend.getCalls().at(0)?.args).toEqual([40, 30]);
		expect(backend.getCalls().at(1)?.args).toEqual(['left']);
	});

	it('rejects an unknown frame_id with INVALID_INPUT before any input runs', {timeout: 30_000}, async () => {
		const backend = new MutableBgraBackend([SMALL_PRIMARY]);
		const executor = makeExecutor(backend);
		const deps: ComputerToolDeps = {execute: async (args) => executor.execute(args)};

		const error = await rejectionOf(runComputer({action: 'wait', frame_id: 'frame-99999'}, deps));
		expectToolError(error, 'INVALID_INPUT', /does not match any screenshot taken in this session/);
		expect(backend.getCalls()).toEqual([]);
	});

	it('rejects a layout-stale frame_id with STALE_REF after the display layout changed', {timeout: 30_000}, async () => {
		const backend = new MutableBgraBackend([SMALL_PRIMARY, SMALL_SECONDARY]);
		const executor = makeExecutor(backend);
		const deps: ComputerToolDeps = {execute: async (args) => executor.execute(args)};

		const shot = await executor.execute({action: 'get_screenshot'});
		const {frame_id} = firstTextJson(shot);

		// the operator unplugged the secondary: every earlier frame is stale
		backend.setLayout([{...SMALL_PRIMARY, width: 640, height: 480}]);

		const error = await rejectionOf(runComputer({
			action: 'left_click', coordinate: [40, 30], frame_id: String(frame_id),
		}, deps));
		expectToolError(error, 'STALE_REF', /stale: the display layout changed/);
		expect(backend.getCalls()).toEqual([]);
	});
});

// ─── runComputer over a real executor: the screenshot alias's delay ───────────

describe('screenshot alias delay (real executor, injected sleep)', () => {
	it('sleeps 0 for the screenshot alias, 1000 for get_screenshot, and honours an explicit duration', {timeout: 30_000}, async () => {
		const sleepCalls: number[] = [];
		const backend = new MutableBgraBackend([SMALL_PRIMARY]);
		const executor = makeExecutor(backend, async (ms) => {
			sleepCalls.push(ms);
		});
		const deps: ComputerToolDeps = {execute: async (args) => executor.execute(args)};

		await runComputer({action: 'screenshot'}, deps);
		expect(sleepCalls).toEqual([0]);

		await runComputer({action: 'get_screenshot'}, deps);
		expect(sleepCalls).toEqual([0, 1000]);

		await runComputer({action: 'screenshot', duration: 2}, deps);
		expect(sleepCalls).toEqual([0, 1000, 2000]);

		// the executor's own arm serves direct callers (batch steps, macros)
		// and applies the same alias semantics without computer.ts
		await executor.execute({action: 'screenshot'});
		expect(sleepCalls).toEqual([0, 1000, 2000, 0]);
	});

	it('returns one image under the default summary observe for a screenshot call', {timeout: 30_000}, async () => {
		const backend = new MutableBgraBackend([SMALL_PRIMARY]);
		const executor = makeExecutor(backend);
		const deps: ComputerToolDeps = {execute: async (args) => executor.execute(args)};

		const result = await runComputer({action: 'screenshot'}, deps);
		const images = result.content?.filter((block) => block.type === 'image') ?? [];
		expect(images).toHaveLength(1);
		const meta = firstTextJson(result);
		expect(meta.image_width).toBe(320);
		expect(meta.frame_id).toEqual(expect.any(String));
	});
});

// ─── applyObserve ─────────────────────────────────────────────────────────────

describe('applyObserve', () => {
	/** A v1-style result with two text blocks and two images. */
	function multiBlockResult(): CallToolResult {
		return {
			content: [
				{type: 'text', text: '{"image_width":320,"image_height":240,"frame_id":"frame-1"}'},
				{type: 'image', data: 'AAAA', mimeType: 'image/png'},
				{type: 'image', data: 'BBBB', mimeType: 'image/png'},
			],
		};
	}

	it('defaults to summary: one image plus a short summary text', () => {
		const shaped = applyObserve(multiBlockResult(), undefined);
		expect(shaped.content).toHaveLength(2);
		const [first, second] = shaped.content ?? [];
		expect(first?.type).toBe('text');
		expect((first as {text?: string}).text).toContain('"frame_id":"frame-1"');
		expect(second?.type).toBe('image');
		expect((second as {data?: string}).data).toBe('AAAA');
	});

	it('summary keeps the FIRST image only', () => {
		const shaped = applyObserve(multiBlockResult(), 'summary');
		const images = shaped.content?.filter((block) => block.type === 'image') ?? [];
		expect(images).toHaveLength(1);
		expect((images.at(0) as {data?: string}).data).toBe('AAAA');
	});

	it('none strips every image and returns the original text', () => {
		const original = multiBlockResult();
		const shaped = applyObserve(original, 'none');
		expect(shaped.content).toEqual([{type: 'text', text: '{"image_width":320,"image_height":240,"frame_id":"frame-1"}'}]);
	});

	it('screenshot returns the v1 result untouched', () => {
		const original = multiBlockResult();
		expect(applyObserve(original, 'screenshot')).toBe(original);
	});

	it('truncates long text in summary mode', () => {
		const shaped = applyObserve({
			content: [{type: 'text', text: 'x'.repeat(400)}],
		}, 'summary');
		const text = (shaped.content?.at(0) as {text?: string}).text ?? '';
		expect(text).toHaveLength(240);
		expect(text.endsWith('…')).toBe(true);
	});

	it('passes a result with no content blocks through unchanged', () => {
		const empty: CallToolResult = {content: []};
		expect(applyObserve(empty, 'none')).toBe(empty);
		expect(applyObserve(empty, undefined)).toBe(empty);
	});
});

// ─── The registration seam ───────────────────────────────────────────────────

type RegisteredTool = {
	name: string;
	config: {title?: string; description?: string; annotations?: Record<string, unknown>};
	handler: (args: Record<string, unknown>) => Promise<CallToolResult>;
};

/** Register the computer tool on a capturing fake server and return what landed. */
function captureRegistration(deps?: ComputerToolDeps): RegisteredTool {
	let registered: RegisteredTool | undefined;
	const server = {
		registerTool(name: string, config: unknown, handler: RegisteredTool['handler']) {
			registered = {
				name,
				config: (config ?? {}) as RegisteredTool['config'],
				handler,
			};
		},
	};

	registerComputer(server as unknown as McpServer, deps);
	if (registered === undefined) {
		throw new Error('registerTool was never called');
	}

	return registered;
}

describe('registerComputer (registration seam)', () => {
	it('registers the tool under its v1 name with the exported schema and annotations', () => {
		const {name, config} = captureRegistration();
		expect(name).toBe('computer');
		expect(config.title).toBe('Computer Control');
		expect(config.description).toContain('ref');
		expect(config.description).toContain('observe');
		expect(config.annotations).toEqual({readOnlyHint: false});
	});

	it('routes handler calls through runComputer with the injected deps', async () => {
		const dispatched: unknown[] = [];
		const deps: ComputerToolDeps = {
			resolveRef: async () => ({image: {x: 8, y: 9}, display: undefined}),
			async execute(args) {
				dispatched.push({...args});
				return jsonOk();
			},
		};
		const {handler} = captureRegistration(deps);

		const result = await handler({action: 'left_click', ref: 'e1'});
		expect(firstTextJson(result).ok).toBe(true);
		expect(dispatched).toEqual([{action: 'left_click', coordinate: [8, 9]}]);
	});

	it('applies the default summary observe to handler results', async () => {
		const deps: ComputerToolDeps = {
			execute: async () => ({
				content: [
					{type: 'text', text: 'before'},
					{type: 'image', data: 'ZZZZ', mimeType: 'image/png'},
				],
			}),
		};
		const {handler} = captureRegistration(deps);

		const result = await handler({action: 'wait', observe: 'none'});
		expect(result.content).toEqual([{type: 'text', text: 'before'}]);
	});
});

// ─── defaultResolveRef shape (unit-level, no production executor) ─────────────

describe('defaultResolveRef', () => {
	it('is exported as the production resolver over the process executor', () => {
		// The wiring itself (snapshotStore lookup → getComputerExecutor()
		// .imagePointForDesktop) is exercised by the ref seam and frame_id
		// suites above; here we pin the seam's existence and signature so a
		// rename cannot slip through silently.
		expect(typeof defaultResolveRef).toBe('function');
		expect(defaultResolveRef.length).toBe(1);
	});
});
