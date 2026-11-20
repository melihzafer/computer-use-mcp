/**
 * Deterministic fake platform backend for tests and dry runs.
 * No native modules, no GUI, no timing-dependent behaviour.
 */
import {
	DEFAULT_MOUSE_BUTTON,
	type CaptureOptions,
	type CaptureResult,
	type DisplayInfo,
	type MouseButton,
	type PlatformBackend,
	type PlatformPoint,
	type ScrollDirection,
} from '../backend.js';

/** Named, deterministic display layouts. */
export type FakeTopology =
	| 'single'
	| 'dual-left'
	| 'dual-right'
	| 'scale-125'
	| 'scale-150'
	| 'scale-200';

export type FakeBackendOptions = {
	topology?: FakeTopology;
};

/** A single recorded call. `seq` is a monotonic invocation counter. */
export type RecordedCall = {
	seq: number;
	method: string;
	args: unknown[];
};

const BASE_WIDTH = 1920;
const BASE_HEIGHT = 1080;

function display(
	id: number,
	name: string,
	x: number,
	y: number,
	width: number,
	height: number,
	scale: number,
	primary: boolean,
): DisplayInfo {
	return {
		id, name, x, y, width, height, scale, primary,
	};
}

/** Build the display layout for a named topology. */
function buildDisplays(topology: FakeTopology): DisplayInfo[] {
	switch (topology) {
		case 'single':
			return [display(0, 'Display 0', 0, 0, BASE_WIDTH, BASE_HEIGHT, 1, true)];
		case 'dual-left':
			return [
				display(0, 'Display 0', 0, 0, BASE_WIDTH, BASE_HEIGHT, 1, true),
				display(1, 'Display 1', -BASE_WIDTH, 0, BASE_WIDTH, BASE_HEIGHT, 1, false),
			];
		case 'dual-right':
			return [
				display(0, 'Display 0', 0, 0, BASE_WIDTH, BASE_HEIGHT, 1, true),
				display(1, 'Display 1', BASE_WIDTH, 0, BASE_WIDTH, BASE_HEIGHT, 1, false),
			];
		case 'scale-125':
			return [display(0, 'Display 0', 0, 0, 2400, 1350, 1.25, true)];
		case 'scale-150':
			return [display(0, 'Display 0', 0, 0, 2880, 1620, 1.5, true)];
		case 'scale-200':
			return [display(0, 'Display 0', 0, 0, 3840, 2160, 2, true)];
	}
}

/** Fixed-size, content-addressed synthetic image buffer. */
function syntheticBuffer(displayId: number, width: number, height: number, scale: number): Buffer {
	const buffer = Buffer.alloc(64);
	const header = `CUFAKE|${displayId}|${width}x${height}|${scale}`;
	buffer.write(header, 0, 'utf8');
	for (let i = header.length; i < buffer.length; i += 1) {
		buffer[i] = ((i * 31) + displayId) % 256;
	}

	return buffer;
}

export class FakeBackend implements PlatformBackend {
	readonly kind = 'fake' as const;

	private readonly topology: FakeTopology;
	private readonly displays: DisplayInfo[];
	private readonly callLog: RecordedCall[] = [];
	private readonly heldButtons = new Set<MouseButton>();
	private seq = 0;
	private pointer: PlatformPoint = {x: 0, y: 0};

	constructor(options: FakeBackendOptions = {}) {
		this.topology = options.topology ?? 'single';
		this.displays = buildDisplays(this.topology);
	}

	get selectedTopology(): FakeTopology {
		return this.topology;
	}

	/** Snapshot of all recorded calls; mutating it never affects the backend. */
	getCalls(): RecordedCall[] {
		return this.callLog.map((call) => ({...call, args: [...call.args]}));
	}

	clearCalls(): void {
		this.callLog.length = 0;
	}

	/** Snapshot of the last pointer position (defaults to the origin). */
	getPosition(): PlatformPoint {
		return {...this.pointer};
	}

	/** Buttons currently held down by `down()` and not yet released by `up()`. */
	getHeldButtons(): MouseButton[] {
		return [...this.heldButtons];
	}

	async listDisplays(): Promise<DisplayInfo[]> {
		this.record('listDisplays', []);
		return this.displays.map((item) => ({...item}));
	}

	async capture(options: CaptureOptions = {}): Promise<CaptureResult> {
		const displayId = options.displayId ?? this.displays.find((item) => item.primary)?.id ?? 0;
		const display = this.displays.find((item) => item.id === displayId);
		if (!display) {
			throw new Error(`FakeBackend has no display with id ${displayId}. Valid ids: ${this.displays.map((item) => item.id).join(', ')}.`);
		}

		const {region} = options;
		if (region && (region.width <= 0 || region.height <= 0)) {
			throw new RangeError(`Invalid capture region: ${JSON.stringify(region)}.`);
		}

		const width = region?.width ?? display.width;
		const height = region?.height ?? display.height;
		const origin: PlatformPoint = region
			? {x: region.x, y: region.y}
			: {x: display.x, y: display.y};

		this.record('capture', [{displayId, ...(region ? {region: {...region}} : {})}]);
		return {
			data: syntheticBuffer(display.id, width, height, display.scale),
			width,
			height,
			origin,
			scale: display.scale,
			displayId: display.id,
		};
	}

	async move(x: number, y: number): Promise<void> {
		this.record('move', [x, y]);
		this.pointer = {x, y};
	}

	async click(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		this.record('click', [button]);
	}

	async down(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		this.record('down', [button]);
		this.heldButtons.add(button);
	}

	async up(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		this.record('up', [button]);
		this.heldButtons.delete(button);
	}

	async scroll(direction: ScrollDirection, amount: number): Promise<void> {
		this.record('scroll', [direction, amount]);
	}

	async typeText(text: string): Promise<void> {
		this.record('typeText', [text]);
	}

	async pressKey(keys: string[]): Promise<void> {
		this.record('pressKey', [[...keys]]);
	}

	async focusWindow(title: string): Promise<void> {
		this.record('focusWindow', [title]);
	}

	async closeWindow(title: string): Promise<void> {
		this.record('closeWindow', [title]);
	}

	private record(method: string, args: unknown[]): void {
		this.seq += 1;
		this.callLog.push({seq: this.seq, method, args});
	}
}
