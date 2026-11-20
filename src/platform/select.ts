/**
 * Backend selection for the platform abstraction (M3.4 / M4.3).
 *
 * `COMPUTER_USE_BACKEND` selects the backend:
 *
 * - `sidecar` — the native Windows sidecar (win/winBackend.ts). Probed
 *   with a `ping` before it is handed out; a failure propagates as the
 *   client's typed `BACKEND_UNAVAILABLE` / `PLATFORM_UNSUPPORTED`
 *   rejection and never silently falls back.
 * - `nut` — the existing cross-platform backend, honoured everywhere.
 * - `fake` — the deterministic test backend, honoured everywhere.
 * - `auto` / unset — on win32 the sidecar when its binary exists and a
 *   ping succeeds, else `nut`; on darwin/linux `nut`; elsewhere `fake`.
 *
 * Loading stays lazy: selecting `nut` or `fake` never imports the
 * sidecar modules, and importing this module spawns nothing — the
 * sidecar process is only ever started by the probe inside
 * `createBackend`.
 */
import {existsSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {PlatformBackend} from './backend.js';
import type {FakeBackendOptions} from './fake/backend.js';
import type {SidecarBackend, SidecarClientLike} from './win/winBackend.js';
import {resolveDefaultSidecarPath, SIDECAR_PATH_ENV_VAR, type SidecarClientOptions} from './win/sidecarClient.js';

/** Environment variable that chooses the backend. */
export const BACKEND_ENV_VAR = 'COMPUTER_USE_BACKEND';

export type BackendName = 'sidecar' | 'nut' | 'fake';

/** Platforms where the real nut.js backend is available. */
const NATIVE_PLATFORMS: readonly NodeJS.Platform[] = ['win32', 'darwin', 'linux'];

/** Normalised {@link BACKEND_ENV_VAR} value; unset or blank becomes ''. */
function requestedName(env: NodeJS.ProcessEnv = process.env): string {
	const raw = env[BACKEND_ENV_VAR];
	return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** True when the environment asks for `auto` (or says nothing). */
function isAuto(env: NodeJS.ProcessEnv = process.env): boolean {
	const requested = requestedName(env);
	return requested === '' || requested === 'auto';
}

/**
 * Resolve the backend name from the environment and host platform.
 *
 * - `sidecar` / `nut` / `fake`: explicit requests, honoured everywhere.
 * - unset / `auto`: the *static* base — `nut` on win32, darwin and
 *   linux, `fake` elsewhere. On win32, `createBackend` first tries to
 *   upgrade `auto` to the sidecar (binary exists + ping); this
 *   function cannot, because probing is asynchronous.
 * - any other value: throw, so an invalid setting never silently degrades.
 */
export function resolveBackendName(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): BackendName {
	const requested = requestedName(env);
	if (requested === 'fake') {
		return 'fake';
	}

	if (requested === 'nut') {
		return 'nut';
	}

	if (requested === 'sidecar') {
		return 'sidecar';
	}

	if (requested !== '' && requested !== 'auto') {
		throw new Error(`${BACKEND_ENV_VAR} must be one of auto|sidecar|nut|fake; received ${JSON.stringify(env[BACKEND_ENV_VAR])}.`);
	}

	return NATIVE_PLATFORMS.includes(platform) ? 'nut' : 'fake';
}

/**
 * The sidecar executable the `auto` probe checks: the
 * {@link SIDECAR_PATH_ENV_VAR} override verbatim, else the same default
 * the client resolves. Mirrors the client's own resolution, so the probe
 * never spawns a path it did not check.
 */
export function sidecarBinaryPath(env: NodeJS.ProcessEnv = process.env): string {
	const raw = env[SIDECAR_PATH_ENV_VAR];
	const configured = typeof raw === 'string' ? raw.trim() : '';
	if (configured !== '') {
		return configured;
	}

	return resolveDefaultSidecarPath(resolvePackageRoot());
}

/** Package root: src/platform → repo root, dist/platform → package root. */
function resolvePackageRoot(): string {
	return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

export type CreateBackendOptions = {
	/** Env to read when `name` is omitted (defaults to process.env). */
	env?: NodeJS.ProcessEnv;
	/** Platform to consider when resolving `auto` (defaults to process.platform). */
	platform?: NodeJS.Platform;
	/** Options forwarded to the fake backend. */
	fake?: FakeBackendOptions;
	/**
	 * Injectable sidecar client factory (tests). Default: a real
	 * `SidecarClient` bound to the env/platform above.
	 */
	createSidecarClient?: () => SidecarClientLike;
	/** Injectable binary-existence probe used by `auto` (tests). Default: fs.existsSync. */
	sidecarBinaryExists?: (path: string) => boolean;
};

/**
 * Create a backend. When `name` is omitted it is resolved from
 * {@link BACKEND_ENV_VAR}. Backend modules are loaded lazily so
 * selecting one never pulls in the others' machinery, and importing
 * this module spawns nothing.
 *
 * `sidecar` is probed with a `ping` before it is returned: an explicit
 * request that fails never silently falls back — the client's typed
 * `SidecarError` (`BACKEND_UNAVAILABLE`, or `PLATFORM_UNSUPPORTED`
 * off Windows) propagates, and the half-started process is killed
 * behind the error. `auto` on win32 probes the same way but falls
 * back to `nut` on any probe failure.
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

	if (resolved === 'nut') {
		// `nut` here is either an explicit request or the static base
		// for `auto`. Only `auto` on win32 tries the sidecar first, and
		// only when the binary exists and a ping succeeds.
		const autoOnWindows = name === undefined
			&& isAuto(options.env)
			&& (options.platform ?? process.platform) === 'win32';
		if (autoOnWindows) {
			const sidecar = await trySidecar(options);
			if (sidecar !== null) {
				return sidecar;
			}
		}

		const {NutBackend} = await import('./nut/backend.js');
		return new NutBackend(options.platform);
	}

	// resolved === 'sidecar': an explicit request never falls back.
	return startSidecarBackend(options);
}

/**
 * Construct a sidecar backend after a successful ping. The ping
 * rejects with the client's own typed `SidecarError`; a failed probe
 * also kills the half-started process so nothing lingers behind the
 * error.
 */
async function startSidecarBackend(options: CreateBackendOptions): Promise<SidecarBackend> {
	const {SidecarClient} = await import('./win/sidecarClient.js');
	const {SidecarBackend} = await import('./win/winBackend.js');
	const client = options.createSidecarClient?.() ?? new SidecarClient(sidecarClientOptions(options));
	try {
		await client.ping();
	} catch (error) {
		await client.kill().catch(() => undefined);
		throw error;
	}

	return new SidecarBackend({client});
}

/**
 * The `auto` upgrade on win32: the sidecar only when the binary exists
 * and a ping succeeds; any failure falls back to `nut`.
 */
async function trySidecar(options: CreateBackendOptions): Promise<SidecarBackend | null> {
	const exists: (path: string) => boolean = options.sidecarBinaryExists ?? existsSync;
	if (!exists(sidecarBinaryPath(options.env))) {
		return null;
	}

	try {
		return await startSidecarBackend(options);
	} catch {
		// Spawn failure, timeout, digest mismatch, … — not usable; nut takes over.
		return null;
	}
}

/**
 * Env/platform shaped for `new SidecarClient`; `undefined` is kept out
 * of the optional fields because exactOptionalPropertyTypes is on.
 */
function sidecarClientOptions(options: CreateBackendOptions): SidecarClientOptions {
	const shaped: SidecarClientOptions = {};
	if (options.env !== undefined) {
		shaped.env = options.env;
	}

	if (options.platform !== undefined) {
		shaped.platform = options.platform;
	}

	return shaped;
}
