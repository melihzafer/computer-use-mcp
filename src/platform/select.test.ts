import {
	beforeEach, describe, expect, it, vi,
} from 'vitest';

const mocks = vi.hoisted(() => ({
	fakeArgs: vi.fn(),
	nutArgs: vi.fn(),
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

import {BACKEND_ENV_VAR, createBackend, resolveBackendName} from './select.js';

beforeEach(() => {
	vi.clearAllMocks();
});

describe('resolveBackendName', () => {
	it.each(['win32', 'darwin', 'linux'] as NodeJS.Platform[])(
		'uses nut for auto on %s',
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

	it('honours an explicit fake request even on a native platform', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: 'fake'}, 'win32')).toBe('fake');
	});

	it('normalises case and surrounding whitespace', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: '  FAKE\t'}, 'win32')).toBe('fake');
		expect(resolveBackendName({[BACKEND_ENV_VAR]: ' NUT '}, 'freebsd')).toBe('nut');
	});

	it('treats an empty value as auto', () => {
		expect(resolveBackendName({[BACKEND_ENV_VAR]: '   '}, 'linux')).toBe('nut');
	});

	it('rejects unknown backend names instead of silently degrading', () => {
		expect(() => resolveBackendName({[BACKEND_ENV_VAR]: 'banana'}, 'win32'))
			.toThrow(/COMPUTER_USE_BACKEND must be one of auto\|nut\|fake/);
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
});
