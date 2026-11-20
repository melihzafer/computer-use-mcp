import {
	beforeEach, describe, expect, it, vi,
} from 'vitest';

const nut = vi.hoisted(() => ({
	grab: vi.fn(),
	screenWidth: vi.fn(),
	screenHeight: vi.fn(),
	setPosition: vi.fn(),
	click: vi.fn(),
	pressButton: vi.fn(),
	releaseButton: vi.fn(),
	scrollUp: vi.fn(),
	scrollDown: vi.fn(),
	scrollLeft: vi.fn(),
	scrollRight: vi.fn(),
	type: vi.fn(),
	keyPress: vi.fn(),
	keyRelease: vi.fn(),
	getWindows: vi.fn(),
}));

vi.mock('@nut-tree-fork/nut-js', () => ({
	screen: {
		grab: nut.grab,
		width: nut.screenWidth,
		height: nut.screenHeight,
	},
	mouse: {
		setPosition: nut.setPosition,
		click: nut.click,
		pressButton: nut.pressButton,
		releaseButton: nut.releaseButton,
		scrollUp: nut.scrollUp,
		scrollDown: nut.scrollDown,
		scrollLeft: nut.scrollLeft,
		scrollRight: nut.scrollRight,
	},
	keyboard: {
		type: nut.type,
		pressKey: nut.keyPress,
		releaseKey: nut.keyRelease,
	},
	getWindows: nut.getWindows,
	Point: class Point {
		constructor(public x: number, public y: number) {}
	},
	Button: {LEFT: 0, MIDDLE: 1, RIGHT: 2},
	Key: new Proxy({}, {get: (_target, prop) => String(prop)}),
}));

import {isPlatformBackend} from '../backend.js';
import {NutBackend} from './backend.js';

function window(title: string) {
	return {
		getTitle: vi.fn().mockResolvedValue(title),
		focus: vi.fn().mockResolvedValue(true),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe('NutBackend screen', () => {
	it('maps screen.grab to a CaptureResult', async () => {
		const data = Buffer.from('pixel-data');
		nut.grab.mockResolvedValue({width: 800, height: 600, data});
		const result = await new NutBackend().capture({displayId: 2});
		expect(nut.grab).toHaveBeenCalledTimes(1);
		expect(result).toEqual({
			data, width: 800, height: 600, origin: {x: 0, y: 0}, scale: 1, displayId: 2,
		});
	});

	it('defaults the display id to 0', async () => {
		nut.grab.mockResolvedValue({width: 1, height: 1, data: Buffer.from('x')});
		expect((await new NutBackend().capture()).displayId).toBe(0);
	});

	it('lists a single synthetic display from nut.js dimensions', async () => {
		nut.screenWidth.mockResolvedValue(1920);
		nut.screenHeight.mockResolvedValue(1080);
		expect(await new NutBackend().listDisplays()).toEqual([{
			id: 0, name: 'Display 0', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true,
		}]);
	});
});

describe('NutBackend pointer', () => {
	it('moves to the requested point', async () => {
		await new NutBackend().move(33, 44);
		expect(nut.setPosition).toHaveBeenCalledWith(expect.objectContaining({x: 33, y: 44}));
	});

	it.each([
		[undefined, 0],
		['left', 0],
		['middle', 1],
		['right', 2],
	] as const)('clicks button %s', async (button, expected) => {
		await new NutBackend().click(button);
		expect(nut.click).toHaveBeenCalledWith(expected);
	});

	it('presses and releases buttons', async () => {
		const backend = new NutBackend();
		await backend.down('right');
		await backend.up('right');
		expect(nut.pressButton).toHaveBeenCalledWith(2);
		expect(nut.releaseButton).toHaveBeenCalledWith(2);
	});

	it.each([
		['up', 'scrollUp'],
		['down', 'scrollDown'],
		['left', 'scrollLeft'],
		['right', 'scrollRight'],
	] as const)('scrolls %s', async (direction, method) => {
		await new NutBackend().scroll(direction, 7);
		expect(nut[method]).toHaveBeenCalledWith(7);
	});
});

describe('NutBackend keyboard', () => {
	it('types text', async () => {
		await new NutBackend().typeText('merhaba');
		expect(nut.type).toHaveBeenCalledWith('merhaba');
	});

	it('presses and releases a key combination', async () => {
		await new NutBackend().pressKey(['ctrl', 's']);
		expect(nut.keyPress).toHaveBeenCalledWith('LeftControl', 'S');
		expect(nut.keyRelease).toHaveBeenCalledWith('LeftControl', 'S');
	});
});

describe('NutBackend windows', () => {
	it('focuses a uniquely matched window case-insensitively', async () => {
		const editor = window('Editor');
		nut.getWindows.mockResolvedValue([window('Other'), editor]);
		await new NutBackend().focusWindow('editor');
		expect(editor.focus).toHaveBeenCalledTimes(1);
	});

	it('throws when no window matches', async () => {
		nut.getWindows.mockResolvedValue([window('Other')]);
		await expect(new NutBackend().focusWindow('Editor')).rejects.toThrow(/No window found/);
	});

	it('throws when the title is ambiguous', async () => {
		nut.getWindows.mockResolvedValue([window('Editor'), window('Editor')]);
		await expect(new NutBackend().focusWindow('Editor')).rejects.toThrow(/Multiple windows/);
	});

	it('closes with Alt+F4 on win32 and Cmd+W on darwin', async () => {
		const editor = window('Editor');
		nut.getWindows.mockResolvedValue([editor]);

		await new NutBackend('win32').closeWindow('Editor');
		expect(nut.keyPress).toHaveBeenCalledWith('LeftAlt', 'F4');

		vi.clearAllMocks();
		await new NutBackend('darwin').closeWindow('Editor');
		// xdotoolStringToKeys maps `cmd` to the platform super key.
		expect(nut.keyPress).toHaveBeenCalledWith('LeftSuper', 'W');
		// clearAllMocks() reset the window spy, so only the darwin focus remains.
		expect(editor.focus).toHaveBeenCalledTimes(1);
	});
});

describe('NutBackend interface conformance', () => {
	it('satisfies PlatformBackend', () => {
		expect(isPlatformBackend(new NutBackend())).toBe(true);
	});
});
