/** Backend selection for the platform abstraction (M3.4). */
import type {FakeBackendOptions} from './fake/backend.js';
import type {PlatformBackend} from './backend.js';

/** Environment variable that chooses the backend. */
export const BACKEND_ENV_VAR = 'COMPUTER_USE_BACKEND';

export type BackendName = 'nut' | 'fake';

/** Platforms where the real nut.js backend is available. */
const NATIVE_PLATFORMS: readonly NodeJS.Platform[] = ['win32', 'darwin', 'linux'];

/**
 * Resolve the backend name from the environment and host platform.
 *
 * - `fake` / `nut`: explicit request, honoured everywhere.
 * - unset / `auto`: native backend on win32, darwin and linux; fake elsewhere.
 * - any other value: throw, so an invalid setting never silently degrades.
 */
export function resolveBackendName(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): BackendName {
	const raw = env[BACKEND_ENV_VAR];
	const requested = typeof raw === 'string' ? raw.trim().toLowerCase() : '';

	if (requested === 'fake') {
		return 'fake';
	}

	if (requested === 'nut') {
		return 'nut';
	}

	if (requested !== '' && requested !== 'auto') {
		throw new Error(`${BACKEND_ENV_VAR} must be one of auto|nut|fake; received ${JSON.stringify(raw)}.`);
	}

	return NATIVE_PLATFORMS.includes(platform) ? 'nut' : 'fake';
}

export type CreateBackendOptions = {
	/** Env to read when `name` is omitted (defaults to process.env). */
	env?: NodeJS.ProcessEnv;
	/** Platform to consider when resolving `auto` (defaults to process.platform). */
	platform?: NodeJS.Platform;
	/** Options forwarded to the fake backend. */
	fake?: FakeBackendOptions;
};

/**
 * Create a backend. When `name` is omitted it is resolved from
 * {@link BACKEND_ENV_VAR}. Backend modules are loaded lazily so selecting the
 * fake backend never pulls in nut.js native bindings.
 */
export async function createBackend(
	name?: BackendName,
	options: CreateBackendOptions = {},
): Promise<PlatformBackend> {
	const resolved = name ?? resolveBackendName(options.env, options.platform);
	if (resolved === 'fake') {
		const {FakeBackend} = await import('./fake/backend.js');
		return new FakeBackend(options.fake);
	}

	const {NutBackend} = await import('./nut/backend.js');
	return new NutBackend(options.platform);
}
