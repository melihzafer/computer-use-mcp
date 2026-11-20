import {
	describe, expect, it, vi,
} from 'vitest';
import {
	DEFAULT_MOUSE_BUTTON,
	SCROLL_DIRECTIONS,
	isPlatformBackend,
	type PlatformBackend,
} from './backend.js';

function makeBackend(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		capture: vi.fn(),
		listDisplays: vi.fn(),
		move: vi.fn(),
		click: vi.fn(),
		down: vi.fn(),
		up: vi.fn(),
		scroll: vi.fn(),
		typeText: vi.fn(),
		pressKey: vi.fn(),
		...overrides,
	};
}

describe('platform backend constants', () => {
	it('uses left as the default pointer button', () => {
		expect(DEFAULT_MOUSE_BUTTON).toBe('left');
	});

	it('exposes exactly the four scroll directions', () => {
		expect([...SCROLL_DIRECTIONS]).toEqual(['up', 'down', 'left', 'right']);
	});
});

describe('isPlatformBackend', () => {
	it('accepts a backend with only the required methods', () => {
		expect(isPlatformBackend(makeBackend())).toBe(true);
	});

	it('accepts optional window methods when they are functions', () => {
		expect(isPlatformBackend(makeBackend({
			focusWindow: vi.fn(),
			closeWindow: vi.fn(),
		}))).toBe(true);
	});

	it('rejects non-objects and missing required methods', () => {
		expect(isPlatformBackend(null)).toBe(false);
		expect(isPlatformBackend(42)).toBe(false);
		expect(isPlatformBackend({})).toBe(false);
		expect(isPlatformBackend(makeBackend({pressKey: undefined}))).toBe(false);
	});

	it('rejects an optional window method that is present but not callable', () => {
		expect(isPlatformBackend(makeBackend({closeWindow: 'nope'}))).toBe(false);
	});

	it('narrows an unknown value to PlatformBackend', () => {
		const value: unknown = makeBackend();
		if (!isPlatformBackend(value)) {
			throw new Error('expected a backend');
		}

		const typed: PlatformBackend = value;
		expect(typeof typed.capture).toBe('function');
	});
});
