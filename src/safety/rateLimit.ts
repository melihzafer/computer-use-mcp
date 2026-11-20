/**
 * Per-tier token-bucket rate limits (M6 / WS6.2).
 *
 * A safety NET, not a security boundary: the buckets cap how fast the model
 * can drive one server process per action tier, so a runaway loop degrades
 * into `POLICY_DENIED` results with a retry hint instead of a machine-gun
 * of synthetic input. The real boundaries stay where they were — the
 * registration-time surface (policy/target.ts), the call-time guard
 * (utils/guard.ts) and the confirm broker (safety/confirm.ts).
 *
 * Design points:
 *
 * - One bucket per RATE-LIMIT tier. The frozen `ActionTier` union is wider
 *   than the six tiers named in the M6 plan; `browser`, `registry`,
 *   `process` and `recording` deliberately map to NO bucket (unlimited)
 *   — their gated domains carry their own flags, and the confirm set
 *   covers the dangerous browser actions. {@link rateLimitTierFor} is the
 *   single mapping point.
 * - Tokens refill continuously (`elapsed / refillIntervalMs`), fractional
 *   tokens kept internally, so a steady once-per-interval cadence never
 *   trips the bucket while bursts drain it.
 * - Configuration is explicit: only tiers listed in `options.config` are
 *   limited; everything else — including the whole limiter when absent
 *   from the registration options — allows freely (v1 parity).
 *   {@link DEFAULT_RATE_LIMITS} is the suggested starting record.
 * - Invalid configuration (non-integer capacity, non-positive interval,
 *   unknown tier) throws at CONSTRUCTION, never mid-call: a tool call
 *   must not suddenly fail — or worse, silently allow — on bad config.
 * - The clock is injectable; production uses `Date.now`. A clock that
 *   runs backwards is clamped (elapsed < 0 → 0) so it can never mint
 *   tokens out of thin air.
 *
 * Framework-free: imports only the frozen type contract.
 */

import type {ActionTier} from '../core/types.js';

// ─── Tiers ─────────────────────────────────────────────────────────────────────

/**
 * The six rate-limited action tiers (M6 plan): the generic effect ladder
 * plus the three gated domains whose misuse is a volume problem (network,
 * shell, filesystem). Other `ActionTier`s map to no bucket.
 */
export const RATE_LIMIT_TIERS = ['read', 'write', 'destructive', 'network', 'shell', 'filesystem'] as const;

/** A tier a token bucket can be configured for. */
export type RateLimitTier = (typeof RATE_LIMIT_TIERS)[number];

/**
 * Map a frozen `ActionTier` onto a rate-limit tier. `browser`, `registry`,
 * `process` and `recording` return `undefined` — unlimited by design (see
 * the module header); the caller skips the limiter for them.
 */
export function rateLimitTierFor(tier: ActionTier): RateLimitTier | undefined {
	return (RATE_LIMIT_TIERS as readonly string[]).includes(tier) ? tier as RateLimitTier : undefined;
}

// ─── Configuration ──────────────────────────────────────────────────────────────

/** One bucket's shape: how many tokens it holds and how fast they return. */
export type RateLimitBucketConfig = {
	/**
	 * Bucket capacity — also the initial token count, so a fresh bucket
	 * permits this many back-to-back calls before throttling. Positive
	 * integer; 1 means "strictly serialised, one per refill interval".
	 */
	capacity: number;
	/** One token refills every this many milliseconds. Positive, finite. */
	refillIntervalMs: number;
};

/**
 * Suggested per-tier defaults, generous enough that no honest workflow
 * notices them (the plan's exit loops make a handful of calls per step)
 * while a runaway loop trips within seconds. `createRateLimiter` does NOT
 * install these implicitly — pass `{config: DEFAULT_RATE_LIMITS}` to use
 * them, or a partial record to limit exactly the tiers you choose.
 */
export const DEFAULT_RATE_LIMITS: Readonly<Record<RateLimitTier, RateLimitBucketConfig>> = {
	read: {capacity: 240, refillIntervalMs: 250},
	write: {capacity: 120, refillIntervalMs: 500},
	destructive: {capacity: 20, refillIntervalMs: 3_000},
	network: {capacity: 30, refillIntervalMs: 1_000},
	shell: {capacity: 10, refillIntervalMs: 10_000},
	filesystem: {capacity: 60, refillIntervalMs: 500},
};

/** Options for {@link createRateLimiter}. */
export type RateLimitOptions = {
	/**
	 * Exactly the tiers to limit; tiers absent from the record (or mapped
	 * to `undefined`) stay unlimited. Defaults to "no limits at all" —
	 * v1 parity; the registration layer only throttles when a caller
	 * deliberately installs a limiter.
	 */
	config?: Readonly<Partial<Record<RateLimitTier, RateLimitBucketConfig | undefined>>> | undefined;
	/** Injectable millisecond clock; defaults to `Date.now`. */
	now?: (() => number) | undefined;
};

// ─── The bucket ────────────────────────────────────────────────────────────────

/** One decision from {@link RateLimiter.tryConsume}. */
export type RateLimitDecision = {
	/** False: the call is over budget and must not run. */
	allowed: boolean;
	/**
	 * When denied: whole milliseconds until the bucket holds one token
	 * again — the retry hint the denial surfaces. Absent when allowed.
	 */
	retryAfterMs?: number;
};

/** The limiter surface the registration wrapper consumes before a handler. */
export type RateLimiter = {
	/**
	 * Try to take one token from the tier's bucket. Never throws for a
	 * known tier; an unconfigured tier always allows (no bucket, no
	 * limit). A denied call consumes nothing.
	 */
	tryConsume: (tier: RateLimitTier) => RateLimitDecision;
};

/** Live bucket state; `tokens` is fractional and refills with elapsed time. */
type Bucket = {
	tokens: number;
	lastMs: number;
	capacity: number;
	refillIntervalMs: number;
};

/**
 * Validate one bucket config; throws `RangeError` on junk so a typo fails
 * at construction (loud, early) instead of throttling nothing mid-call.
 */
function validateConfig(tier: RateLimitTier, config: RateLimitBucketConfig): void {
	if (!Number.isInteger(config.capacity) || config.capacity < 1) {
		throw new RangeError(`rate limit for '${tier}': capacity must be a positive integer, got ${String(config.capacity)}`);
	}

	if (typeof config.refillIntervalMs !== 'number' || !Number.isFinite(config.refillIntervalMs) || config.refillIntervalMs <= 0) {
		throw new RangeError(`rate limit for '${tier}': refillIntervalMs must be a positive finite number, got ${String(config.refillIntervalMs)}`);
	}
}

/**
 * Build a token-bucket limiter. Buckets start FULL (`capacity` tokens) and
 * refill continuously at `1 / refillIntervalMs` tokens per millisecond,
 * capped at capacity. Concurrency-free by design: the registration wrapper
 * calls `tryConsume` synchronously before every handler.
 */
export function createRateLimiter(options: RateLimitOptions = {}): RateLimiter {
	const now: () => number = options.now ?? Date.now;
	const configured = new Map<RateLimitTier, RateLimitBucketConfig>();
	for (const [tier, config] of Object.entries(options.config ?? {})) {
		if (!(RATE_LIMIT_TIERS as readonly string[]).includes(tier)) {
			throw new RangeError(`rate limit: '${tier}' is not a rate-limit tier (expected one of ${RATE_LIMIT_TIERS.join(', ')})`);
		}

		// A tier explicitly mapped to undefined stays unlimited; that is
		// how a partial record opts a default-limited tier out.
		if (config === undefined) {
			continue;
		}

		validateConfig(tier as RateLimitTier, config);
		configured.set(tier as RateLimitTier, config);
	}

	// Buckets are created lazily on first use so `now()` is read per tier
	// from the same injected clock the test advances.
	const buckets = new Map<RateLimitTier, Bucket>();

	return {
		tryConsume(tier: RateLimitTier): RateLimitDecision {
			const config = configured.get(tier);
			if (config === undefined) {
				return {allowed: true};
			}

			let bucket = buckets.get(tier);
			const currentMs = now();
			if (bucket === undefined) {
				bucket = {
					tokens: config.capacity,
					lastMs: currentMs,
					capacity: config.capacity,
					refillIntervalMs: config.refillIntervalMs,
				};
				buckets.set(tier, bucket);
			} else {
				// Clamp a backwards clock: negative elapsed must never
				// drain (let alone mint) tokens.
				const elapsedMs = Math.max(0, currentMs - bucket.lastMs);
				bucket.lastMs = currentMs;
				bucket.tokens = Math.min(bucket.capacity, bucket.tokens + (elapsedMs / bucket.refillIntervalMs));
			}

			if (bucket.tokens >= 1) {
				bucket.tokens -= 1;
				return {allowed: true};
			}

			return {
				allowed: false,
				retryAfterMs: Math.max(1, Math.ceil((1 - bucket.tokens) * bucket.refillIntervalMs)),
			};
		},
	};
}
