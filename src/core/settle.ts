/**
 * Post-action settling helpers (M3.3 / WS3.3).
 *
 * A UI action often needs a short pause before the next observation (menu
 * animation, focus change, repaint). This module offers three strategies:
 *
 * - `none` — resolve immediately;
 * - `fixed` — sleep a bounded number of milliseconds;
 * - `frame` — poll a predicate until it is true or a deadline expires, waiting
 *   between polls. An optional `waitForFrame` hook replaces the plain sleep,
 *   so callers can wait for a real animation frame / fresh capture.
 *
 * All delays are clamped to `[MIN_DELAY_MS, MAX_DELAY_MS]` so a bad config
 * cannot hang the server. Time is taken from an injectable `clock` and waits
 * go through an injectable `sleep`, which keeps unit tests free of real timers.
 * The defaults use `Date.now()` / `setTimeout` and are only used in production.
 *
 * Framework-free: imports nothing.
 */

export const DEFAULT_FIXED_DELAY_MS = 50;
export const DEFAULT_FRAME_TIMEOUT_MS = 1_000;
export const DEFAULT_FRAME_INTERVAL_MS = 16;
export const MIN_DELAY_MS = 0;
export const MAX_DELAY_MS = 10_000;

/** Predicate polled by the `frame` strategy; may be synchronous or async. */
export type FramePredicate = () => boolean | Promise<boolean>;

type SettleKind = 'none' | 'fixed' | 'frame';

/**
 * A strategy name, or an object carrying its parameters. Bare names use the
 * defaults (`fixed` → DEFAULT_FIXED_DELAY_MS, `frame` → default timeout and
 * interval with a predicate that is immediately true).
 */
export type SettleStrategy =
	| SettleKind
	| {kind: 'none'}
	| {kind: 'fixed'; delayMs?: number | undefined}
	| {
		kind: 'frame';
		predicate?: FramePredicate | undefined;
		timeoutMs?: number | undefined;
		intervalMs?: number | undefined;
	};

/** Injectable time sources for tests and host adapters. */
export type SettleOptions = {
	/** Monotonic-ish millisecond clock; defaults to `Date.now`. */
	clock?: (() => number) | undefined;
	/** Wait helper; defaults to `setTimeout`. */
	sleep?: ((ms: number) => Promise<void>) | undefined;
	/** Frame strategy: replaces `sleep(intervalMs)` between predicate polls. */
	waitForFrame?: (() => Promise<void>) | undefined;
};

/** Clamp a millisecond delay into the allowed range; NaN becomes the minimum. */
export function clampDelay(ms: number): number {
	if (Number.isNaN(ms)) {
		return MIN_DELAY_MS;
	}

	return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, Math.round(ms)));
}

async function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

function assertNever(value: never): never {
	throw new Error(`Unhandled settle strategy: ${String(value)}`);
}

/** Apply the selected strategy. Resolves when the strategy is satisfied. */
export async function settle(strategy: SettleStrategy = 'none', options: SettleOptions = {}): Promise<void> {
	const kind: SettleKind = typeof strategy === 'string' ? strategy : strategy.kind;
	if (kind === 'none') {
		return;
	}

	const sleep = options.sleep ?? defaultSleep;

	if (kind === 'fixed') {
		const requested = typeof strategy === 'object' && strategy.kind === 'fixed' && strategy.delayMs !== undefined
			? strategy.delayMs
			: DEFAULT_FIXED_DELAY_MS;
		await sleep(clampDelay(requested));
		return;
	}

	if (kind === 'frame') {
		const frame = typeof strategy === 'object' && strategy.kind === 'frame' ? strategy : undefined;
		const predicate = frame?.predicate ?? (() => true);
		const now = options.clock ?? (() => Date.now());
		const timeoutMs = clampDelay(frame?.timeoutMs ?? DEFAULT_FRAME_TIMEOUT_MS);
		const intervalMs = clampDelay(frame?.intervalMs ?? DEFAULT_FRAME_INTERVAL_MS);
		const waitFrame = options.waitForFrame ?? (async () => {
			await sleep(intervalMs);
		});
		const deadline = now() + timeoutMs;

		while (now() < deadline) {
			// eslint-disable-next-line no-await-in-loop
			if (await predicate()) {
				return;
			}

			// eslint-disable-next-line no-await-in-loop
			await waitFrame();
		}

		return;
	}

	assertNever(kind);
}
