/**
 * M8.4 / WS8.4: the capability report must be honest and must never touch
 * a real GUI session, shell, screencapture binary or xdotool. Platform,
 * environment, AX trust and executable lookup are all injected here.
 */
import {
	describe, expect, it, vi,
} from 'vitest';
import {getPlatformCapabilities} from './capabilities.js';

/** Executable lookup fake: only the listed names exist. */
function onPath(...names: string[]): (name: string) => boolean {
	const present = new Set(names);
	return (name: string) => present.has(name);
}

describe('getPlatformCapabilities (M8.4)', () => {
	it('reports full support on win32', async () => {
		const executableExists = vi.fn(onPath());
		const macAccessibilityTrusted = vi.fn(() => false);

		const result = await getPlatformCapabilities({
			platform: 'win32',
			env: {},
			executableExists,
			macAccessibilityTrusted,
		});

		expect(result).toEqual({
			platform: 'win32',
			supports: {
				uia: true,
				ocr: true,
				sidecar: true,
				capture: true,
				input: true,
			},
			limitations: [],
			permissions: {},
		});
		// Windows is static: no executable or AX probe needed.
		expect(executableExists).not.toHaveBeenCalled();
		expect(macAccessibilityTrusted).not.toHaveBeenCalled();
	});

	it('reports macOS capture and input when the AX probe grants trust', async () => {
		const result = await getPlatformCapabilities({
			platform: 'darwin',
			env: {PATH: '/usr/bin:/bin'},
			executableExists: onPath('screencapture'),
			macAccessibilityTrusted: () => true,
		});

		expect(result.platform).toBe('darwin');
		expect(result.supports).toEqual({
			uia: false,
			ocr: false,
			sidecar: false,
			capture: true,
			input: true,
		});
		expect(result.permissions).toEqual({macAccessibility: true});
		expect(result.limitations.join(' ')).not.toMatch(/accessibility/i);
	});

	it('refuses macOS input when the AX probe denies trust', async () => {
		const result = await getPlatformCapabilities({
			platform: 'darwin',
			env: {PATH: '/usr/bin:/bin'},
			executableExists: onPath('screencapture'),
			macAccessibilityTrusted: () => false,
		});

		expect(result.supports.input).toBe(false);
		expect(result.supports.capture).toBe(true);
		expect(result.permissions).toEqual({macAccessibility: false});
		expect(result.limitations.join(' ')).toMatch(/accessibility permission has not been granted/i);
	});

	it('reports unknown macOS trust without guessing and without throwing', async () => {
		vi.stubGlobal('__computerUseAxIsProcessTrusted', undefined);
		try {
			const result = await getPlatformCapabilities({
				platform: 'darwin',
				env: {PATH: ''},
				executableExists: onPath(),
				// A native probe that throws must degrade to "unknown".
				macAccessibilityTrusted() {
					throw new Error('AX call unavailable');
				},
			});

			expect(result.supports.input).toBe(false);
			expect(result.supports.capture).toBe(false);
			expect(result.permissions).toEqual({});
			const text = result.limitations.join(' ');
			expect(text).toMatch(/accessibility permission is unknown/i);
			expect(text).toMatch(/screencapture/i);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('uses a host-installed AX hook when no probe is injected', async () => {
		vi.stubGlobal('__computerUseAxIsProcessTrusted', () => true);
		try {
			const result = await getPlatformCapabilities({
				platform: 'darwin',
				env: {PATH: '/usr/sbin'},
				executableExists: onPath('screencapture'),
			});

			expect(result.permissions).toEqual({macAccessibility: true});
			expect(result.supports.input).toBe(true);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('reports Wayland (XDG_SESSION_TYPE) as unsupported', async () => {
		const executableExists = vi.fn(onPath('xdotool'));

		const result = await getPlatformCapabilities({
			platform: 'linux',
			env: {XDG_SESSION_TYPE: 'wayland'},
			executableExists,
		});

		expect(result.supports).toEqual({
			uia: false,
			ocr: false,
			sidecar: false,
			capture: false,
			input: false,
		});
		expect(result.permissions).toEqual({});
		expect(result.limitations.join(' ')).toMatch(/Wayland is unsupported/i);
		// No point probing X11 tools on a Wayland session.
		expect(executableExists).not.toHaveBeenCalled();
	});

	it('reports Wayland as unsupported when only WAYLAND_DISPLAY is set', async () => {
		const result = await getPlatformCapabilities({
			platform: 'linux',
			env: {WAYLAND_DISPLAY: 'wayland-0'},
			executableExists: onPath('xdotool'),
		});

		expect(result.supports.capture).toBe(false);
		expect(result.supports.input).toBe(false);
		expect(result.limitations.join(' ')).toMatch(/Wayland is unsupported/i);
	});

	it('reports X11 with xdotool as capture/input-capable', async () => {
		const executableExists = vi.fn(onPath('xdotool'));

		const result = await getPlatformCapabilities({
			platform: 'linux',
			env: {XDG_SESSION_TYPE: 'x11'},
			executableExists,
		});

		expect(result.supports).toEqual({
			uia: false,
			ocr: false,
			sidecar: false,
			capture: true,
			input: true,
		});
		expect(result.limitations.join(' ')).not.toMatch(/xdotool/i);
		expect(executableExists).toHaveBeenCalledExactlyOnceWith('xdotool');
	});

	it('notes a missing xdotool on X11 without claiming input is impossible', async () => {
		const result = await getPlatformCapabilities({
			platform: 'linux',
			env: {XDG_SESSION_TYPE: 'x11'},
			executableExists: onPath(),
		});

		expect(result.supports.capture).toBe(true);
		expect(result.supports.input).toBe(true);
		expect(result.limitations.join(' ')).toMatch(/xdotool was not found/i);
	});

	it('fails closed on an unrecognised platform', async () => {
		const result = await getPlatformCapabilities({
			platform: 'freebsd',
			env: {},
			executableExists: onPath(),
		});

		expect(result.platform).toBe('freebsd');
		expect(result.supports).toEqual({
			uia: false,
			ocr: false,
			sidecar: false,
			capture: false,
			input: false,
		});
		expect(result.limitations.join(' ')).toMatch(/unsupported/i);
	});
});
