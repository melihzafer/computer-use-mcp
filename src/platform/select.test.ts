import {
	beforeEach, describe, expect, it, vi,
} from 'vitest';

const mocks = vi.hoisted(() => ({
	fakeArgs: vi.fn(),
	nutArgs: vi.fn(),
	sidecarConstructed: vi.fn(),
}));

vi.mock('./fake/backend.js', () => ({
	FakeBackend: class FakeBackend {
		get kind(): 'fake' {
			return 'fake';
		}

		constructor(...args: unknown[]) {
			mocks.fakeArgs(...args);
		}
	},
}));

vi.mock('./nut/backend.js', () => ({
	NutBackend: class NutBackend {
		get kind(): 'nut' {
			return 'nut';
		}

		constructor(...args: unknown[]) {
			mocks.nutArgs(...args);
		}
	},
}));

vi.mock('./win/sidecarClient.js', async () => {
	const actual = await vi.importActual('./win/sidecarClient.js');
	return {
		// The real constants and error types pass through untouched; only
		// the class is replaced, so a test that forgets to inject
		// `createSidecarClient` fails loudly instead of spawning.
		...actual,
		SidecarClient: vi.fn(() => {
			mocks.sidecarConstructed();
			throw new Error('the real SidecarClient must not be constructed in unit tests; inject createSidecarClient.');
		}),
	};
});

import {isAbsolute, join} from 'node:path';
import {
	BACKEND_ENV_VAR, createBackend, resolveBackendName, sidecarBinaryPath,
} from './select.js';
import {SIDECAR_PATH_ENV_VAR, SidecarError} from './win/sidecarClient.js';
import type {SidecarClientLike} from './win/winBackend.js';

/**
 * Minimal structural client for selection tests: only `ping` and
 * `kill` are ever called by the selector, the rest exist to satisfy
 * `SidecarClientLike`.
 */
function probeClient(overrides: {ping?: () => Promise<void>} = {}): SidecarClientLike {
	return {
		ping: vi.fn(overrides.ping ?? (async () => undefined)),
		kill: vi.fn(async () => undefined),
		capture: vi.fn(),
		listDisplays: vi.fn(),
		move: vi.fn(),
		click: vi.fn(),
		down: vi.fn(),
		up: vi.fn(),
		scroll: vi.fn(),
		typeText: vi.fn(),
		pressKey: vi.fn(),
		listWindows: vi.fn(),
		focusWindow: vi.fn(),
		closeWindow: vi.fn(),
		minimizeWindow: vi.fn(),
		restoreWindow: vi.fn(),
		windowAtPoint: vi.fn(async () => ({found: false as const})),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe('resolveBackendName', () => {
	it.each(['win32', 'darwin', 'linux'] as NodeJS.Platform[])(
		// Static resolution only: on win32 the auto upgrade to the sidecar
		// happens inside createBackend, which can probe asynchronously.
		'uses the nut base for auto on %s',
		(platform) => {
			expect(resolveBackendName({}, platform)).toBe('nut');
			expect(resolveBackendName({[BACKEND_ENV_VAR]: 'auto'}, platform)).toBe('nut');
		},
	);

	it('falls back to fake for auto on an unsupported platform', () => {
		expect(resolveBackendName({}, 'freebsd')).toBe('fake');
	});

	it('honours an explicit nut request on any platform', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: 'nut'}, 'freebsd')).toBe('nut');
	});

	it('honours an explicit sidecar request on any platform', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: 'sidecar'}, 'win32')).toBe('sidecar');
		expect(resolveBackendName({[BACKEND_ENV_VAR]: ' SIDECAR '}, 'freebsd')).toBe('sidecar');
	});

	it('honours an explicit fake request even on a native platform', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: 'fake'}, 'win32')).toBe('fake');
	});

	it('normalises case and surrounding whitespace', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: '  FAKE\t'}, 'win32')).toBe('fake');
		expect(resolveBackendName({[BACKEND_ENV_VAR]: ' NUT '}, 'freebsd')).toBe('nut');
		expect(resolveBackendName({[BACKEND_ENV_VAR]: 'Sidecar'}, 'linux')).toBe('sidecar');
	});

	it('treats an empty value as auto', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: '   '}, 'linux')).toBe('nut');
	});

	it('rejects unknown backend names instead of silently degrading', () => {
		expect(() => resolveBackendName({[BACKEND_ENV_VAR]: 'banana'}, 'win32'))
			.toThrow(/COMPUTER_USE_BACKEND must be one of auto\|sidecar\|nut\|fake/);
	});
});

describe('sidecarBinaryPath', () => {
	it('uses the SIDECAR_PATH override verbatim', () => {
		expect(sidecarBinaryPath({[SIDECAR_PATH_ENV_VAR]: '  C:\\tools\\sidecar.exe '}))
			.toBe('C:\\tools\\sidecar.exe');
	});

	it('falls back to the packaged default under the package root', () => {
		const path = sidecarBinaryPath({});
		expect(isAbsolute(path)).toBe(true);
		expect(path).toContain(join('native', 'win-sidecar', 'sidecar.exe'));
	});
});

describe('createBackend', () => {
	it('creates the fake backend without loading nut.js', async () => {
		const backend = await createBackend('fake');
		expect(backend).toMatchObject({kind: 'fake'});
		expect(mocks.fakeArgs).toHaveBeenCalledWith(undefined);
		expect(mocks.nutArgs).not.toHaveBeenCalled();
	});

	it('creates the nut backend for an explicit request', async () => {
		await createBackend('nut');
		expect(mocks.nutArgs).toHaveBeenCalledWith(undefined);
		expect(mocks.fakeArgs).not.toHaveBeenCalled();
	});

	it('resolves from the environment when no name is given', async () => {
		await createBackend(undefined, {
			env: {[BACKEND_ENV_VAR]: 'fake'},
			platform: 'win32',
		});
		expect(mocks.fakeArgs).toHaveBeenCalledWith(undefined);
	});

	it('resolves auto against the supplied platform', async () => {
		await createBackend(undefined, {env: {}, platform: 'freebsd'});
		expect(mocks.fakeArgs).toHaveBeenCalledWith(undefined);
	});

	it('forwards fake options and the platform to the chosen backend', async () => {
		await createBackend('fake', {fake: {topology: 'dual-left'}});
		expect(mocks.fakeArgs).toHaveBeenCalledWith({topology: 'dual-left'});

		await createBackend('nut', {platform: 'darwin'});
		expect(mocks.nutArgs).toHaveBeenCalledWith('darwin');
	});

	it('creates independent backend instances', async () => {
		const first = await createBackend('fake');
		const second = await createBackend('fake');
		expect(first).not.toBe(second);
	});

	it('keeps an explicit nut request on win32 away from the sidecar probe', async () => {
		const factory = vi.fn(() => probeClient());
		await createBackend('nut', {
			env: {[BACKEND_ENV_VAR]: 'auto'},
			platform: 'win32',
			createSidecarClient: factory,
		});
		expect(factory).not.toHaveBeenCalled();
		expect(mocks.nutArgs).toHaveBeenCalledWith('win32');
	});
});

describe('createBackend: sidecar selection', () => {
	it('creates the sidecar backend for an explicit request', async () => {
		const client = probeClient();
		const backend = await createBackend('sidecar', {
			env: {},
			platform: 'win32',
			createSidecarClient: () => client,
		});
		expect(backend).toMatchObject({kind: 'sidecar'});
		expect(vi.mocked(client.ping)).toHaveBeenCalledTimes(1);
		expect(mocks.nutArgs).not.toHaveBeenCalled();
		expect(mocks.fakeArgs).not.toHaveBeenCalled();
	});

	it('honours an explicit sidecar request from the environment', async () => {
		const client = probeClient();
		const backend = await createBackend(undefined, {
			env: {[BACKEND_ENV_VAR]: 'sidecar'},
			platform: 'win32',
			createSidecarClient: () => client,
		});
		expect(backend).toMatchObject({kind: 'sidecar'});
		expect(mocks.nutArgs).not.toHaveBeenCalled();
	});

	it('reports BACKEND_UNAVAILABLE for an explicit request when the ping fails, never falling back', async () => {
		const failure = new SidecarError(
			'spawn',
			'BACKEND_UNAVAILABLE',
			'the Windows sidecar failed to start or was lost: ENOENT',
		);
		const client = probeClient({
			async ping() {
				throw failure;
			},
		});

		await expect(createBackend('sidecar', {
			env: {},
			platform: 'win32',
			createSidecarClient: () => client,
		})).rejects.toBe(failure);
		expect(vi.mocked(client.kill)).toHaveBeenCalledTimes(1);
		expect(mocks.nutArgs).not.toHaveBeenCalled();
		expect(mocks.fakeArgs).not.toHaveBeenCalled();
	});

	it('propagates PLATFORM_UNSUPPORTED for an explicit sidecar request off Windows', async () => {
		const failure = new SidecarError(
			'platform',
			'PLATFORM_UNSUPPORTED',
			'the Windows sidecar is not available on darwin; only win32 is supported.',
		);
		const client = probeClient({
			async ping() {
				throw failure;
			},
		});

		await expect(createBackend('sidecar', {
			env: {},
			platform: 'darwin',
			createSidecarClient: () => client,
		})).rejects.toBe(failure);
		expect(mocks.nutArgs).not.toHaveBeenCalled();
	});

	it('prefers the sidecar for auto on win32 when the binary exists and the ping succeeds', async () => {
		const client = probeClient();
		const exists = vi.fn(() => true);
		const backend = await createBackend(undefined, {
			env: {[BACKEND_ENV_VAR]: 'auto'},
			platform: 'win32',
			createSidecarClient: () => client,
			sidecarBinaryExists: exists,
		});
		expect(backend).toMatchObject({kind: 'sidecar'});
		expect(vi.mocked(client.ping)).toHaveBeenCalledTimes(1);
		expect(exists).toHaveBeenCalledTimes(1);
		expect(mocks.nutArgs).not.toHaveBeenCalled();
	});

	it('checks the configured sidecar path override for auto', async () => {
		const exists = vi.fn(() => true);
		await createBackend(undefined, {
			env: {[BACKEND_ENV_VAR]: 'auto', [SIDECAR_PATH_ENV_VAR]: 'D:\\tools\\sidecar.exe'},
			platform: 'win32',
			createSidecarClient: () => probeClient(),
			sidecarBinaryExists: exists,
		});
		expect(exists).toHaveBeenCalledWith('D:\\tools\\sidecar.exe');
	});

	it('falls back to nut for auto when the binary is missing, without pinging anything', async () => {
		const factory = vi.fn(() => probeClient());
		const exists = vi.fn(() => false);
		const backend = await createBackend(undefined, {
			env: {},
			platform: 'win32',
			createSidecarClient: factory,
			sidecarBinaryExists: exists,
		});
		expect(backend).toMatchObject({kind: 'nut'});
		expect(exists).toHaveBeenCalledTimes(1);
		expect(factory).not.toHaveBeenCalled();
		expect(mocks.nutArgs).toHaveBeenCalledWith('win32');
	});

	it('falls back to nut for auto when the ping fails', async () => {
		const client = probeClient({
			async ping() {
				throw new SidecarError(
					'timeout',
					'BACKEND_UNAVAILABLE',
					'sidecar request "ping" (id 1) timed out after 2000 ms.',
				);
			},
		});
		const backend = await createBackend(undefined, {
			env: {[BACKEND_ENV_VAR]: 'auto'},
			platform: 'win32',
			createSidecarClient: () => client,
			sidecarBinaryExists: () => true,
		});
		expect(backend).toMatchObject({kind: 'nut'});
		expect(vi.mocked(client.ping)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(client.kill)).toHaveBeenCalledTimes(1);
	});

	it('skips the sidecar probe off win32 and uses nut for auto', async () => {
		const factory = vi.fn(() => probeClient());
		const exists = vi.fn(() => true);
		const backend = await createBackend(undefined, {
			env: {[BACKEND_ENV_VAR]: 'auto'},
			platform: 'darwin',
			createSidecarClient: factory,
			sidecarBinaryExists: exists,
		});
		expect(backend).toMatchObject({kind: 'nut'});
		expect(exists).not.toHaveBeenCalled();
		expect(factory).not.toHaveBeenCalled();
	});

	it('never constructs or spawns a sidecar merely by importing the selector', async () => {
		await import('./select.js');
		await import('./win/winBackend.js');
		expect(mocks.sidecarConstructed).not.toHaveBeenCalled();
	});
});
