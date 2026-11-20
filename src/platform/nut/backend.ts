/**
 * Thin nut.js adapter for the platform backend abstraction.
 * All cross-platform policy lives above this layer; this file only maps the
 * PlatformBackend calls to nut-js primitives.
 */
import {
	Button,
	Point,
	getWindows,
	keyboard,
	mouse,
	screen,
} from '@nut-tree-fork/nut-js';
import {toKeys} from '../../xdotoolStringToKeys.js';
import {
	DEFAULT_MOUSE_BUTTON,
	type CaptureOptions,
	type CaptureResult,
	type DisplayInfo,
	type MouseButton,
	type PlatformBackend,
	type ScrollDirection,
} from '../backend.js';

const BUTTON_MAP: Record<MouseButton, Button> = {
	left: Button.LEFT,
	middle: Button.MIDDLE,
	right: Button.RIGHT,
};

type NutWindow = Awaited<ReturnType<typeof getWindows>>[number];

export class NutBackend implements PlatformBackend {
	readonly kind = 'nut' as const;

	private readonly platform: NodeJS.Platform;

	constructor(platform: NodeJS.Platform = process.platform) {
		this.platform = platform;
	}

	/**
	 * Grab the main display. Per-monitor capture on Windows is intentionally
	 * out of scope for this thin adapter (it requires the PowerShell capture
	 * path that lives in the existing tools layer).
	 */
	async capture(options: CaptureOptions = {}): Promise<CaptureResult> {
		const image = await screen.grab();
		return {
			data: image.data,
			width: image.width,
			height: image.height,
			origin: {x: 0, y: 0},
			scale: 1,
			displayId: options.displayId ?? 0,
		};
	}

	async listDisplays(): Promise<DisplayInfo[]> {
		const width = await screen.width();
		const height = await screen.height();
		return [{
			id: 0, name: 'Display 0', x: 0, y: 0, width, height, scale: 1, primary: true,
		}];
	}

	async move(x: number, y: number): Promise<void> {
		await mouse.setPosition(new Point(x, y));
	}

	async click(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await mouse.click(BUTTON_MAP[button]);
	}

	async down(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await mouse.pressButton(BUTTON_MAP[button]);
	}

	async up(button: MouseButton = DEFAULT_MOUSE_BUTTON): Promise<void> {
		await mouse.releaseButton(BUTTON_MAP[button]);
	}

	async scroll(direction: ScrollDirection, amount: number): Promise<void> {
		switch (direction) {
			case 'up':
				await mouse.scrollUp(amount);
				break;
			case 'down':
				await mouse.scrollDown(amount);
				break;
			case 'left':
				await mouse.scrollLeft(amount);
				break;
			case 'right':
				await mouse.scrollRight(amount);
				break;
		}
	}

	async typeText(text: string): Promise<void> {
		await keyboard.type(text);
	}

	/** `keys` use the project's xdotool-style names (e.g. ['ctrl', 's']). */
	async pressKey(keys: string[]): Promise<void> {
		const nutKeys = toKeys(keys.join('+'));
		await keyboard.pressKey(...nutKeys);
		await keyboard.releaseKey(...nutKeys);
	}

	async focusWindow(title: string): Promise<void> {
		const window = await this.findUniqueWindow(title);
		await window.focus();
	}

	async closeWindow(title: string): Promise<void> {
		const window = await this.findUniqueWindow(title);
		await window.focus();
		const combo = this.platform === 'darwin' ? 'cmd+w' : 'alt+f4';
		const nutKeys = toKeys(combo);
		await keyboard.pressKey(...nutKeys);
		await keyboard.releaseKey(...nutKeys);
	}

	/** Case-insensitive exact-title match; unique or throw. */
	private async findUniqueWindow(title: string): Promise<NutWindow> {
		const windows = await getWindows();
		const lower = title.toLowerCase();
		// Resolve titles in parallel but pair them back by index, never by
		// completion order.
		const titles = await Promise.all(windows.map(async (window) => {
			try {
				return await window.getTitle();
			} catch {
				return null;
			}
		}));
		const matches = windows.filter((_window, index) => titles[index]?.toLowerCase() === lower);

		if (matches.length === 0) {
			throw new Error(`No window found with title '${title}'.`);
		}

		if (matches.length > 1) {
			throw new Error(`Multiple windows match '${title}'; the target is ambiguous.`);
		}

		return matches[0]!;
	}
}
