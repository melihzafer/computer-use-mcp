/**
 * M6 / WS6.2 expectations for the per-tier token buckets:
 *
 * - the six M6 tiers (read/write/destructive/network/shell/filesystem)
 *   are the only ones mapped onto buckets — browser, registry, process
 *   and recording stay unlimited by design;
 * - a fresh bucket permits `capacity` back-to-back calls, then denies
 *   with a concrete retry hint; a denied call consumes nothing, so the
 *   refill point never moves;
 * - refill is continuous and fractional on the injectable clock: half an
 *   interval buys half a token, a steady once-per-interval cadence
 *   never trips, and buckets are isolated per tier;
 * - invalid configuration (junk capacity/interval, unknown tier) throws
 *   RangeError at construction, never mid-call;
 * - a backwards clock is clamped: it can never mint tokens.
 *
 * The clock is a mutable fake; the limiter under test is the real one
 * from safety/rateLimit.ts, framework-free by design.
 */

import {describe, expect, it} from 'vitest';
import type {ActionTier} from '../core/types.js';
import {
	createRateLimiter, DEFAULT_RATE_LIMITS, type RateLimitBucketConfig, RATE_LIMIT_TIERS, type RateLimitTier, rateLimitTierFor,
} from './rateLimit.js';

// ─── Tier mapping ────────────────────────────────────────────────────────────────

describe('rateLimitTierFor', () => {
	it('maps the six M6 tiers onto themselves', () => {
		for (const tier of RATE_LIMIT_TIERS) {
			expect(rateLimitTierFor(tier)).toBe(tier);
		}
	});

	it('leaves browser, registry, process and recording unlimited by design', () => {
		const unlimited: readonly ActionTier[] = ['browser', 'registry', 'process', 'recording'];
		for (const tier of unlimited) {
			expect(rateLimitTierFor(tier)).toBeUndefined();
		}
	});
});

// ─── Unlimited by configuration ───────────────────────────────────────────────────

describe('createRateLimiter without limits', () => {
	it('allows freely when no config is given (v1 parity)', () => {
		const limiter = createRateLimiter();
		for (let i = 0; i < 1_000; i++) {
			expect(limiter.tryConsume('read')).toEqual({allowed: true});
		}
	});

	it('leaves tiers absent from the config unlimited', () => {
		const limiter = createRateLimiter({config: {shell: {capacity: 1, refillIntervalMs: 60_000}}});
		for (let i = 0; i < 100; i++) {
			expect(limiter.tryConsume('read')).toEqual({allowed: true});
		}

		// …while the configured tier still throttles.
		expect(limiter.tryConsume('shell')).toEqual({allowed: true});
		expect(limiter.tryConsume('shell').allowed).toBe(false);
	});

	it('treats a tier explicitly mapped to undefined as unlimited', () => {
		const limiter = createRateLimiter({config: {read: undefined}});
		for (let i = 0; i < 100; i++) {
			expect(limiter.tryConsume('read')).toEqual({allowed: true});
		}
	});
});

// ─── Consume / drain / refill ───────────────────────────────────────────────────

describe('createRateLimiter buckets', () => {
	it('drains a fresh bucket after exactly capacity back-to-back calls', () => {
		const now = 0;
		const limiter = createRateLimiter({config: {destructive: {capacity: 3, refillIntervalMs: 1_000}}, now: () => now});
		expect(limiter.tryConsume('destructive')).toEqual({allowed: true});
		expect(limiter.tryConsume('destructive')).toEqual({allowed: true});
		expect(limiter.tryConsume('destructive')).toEqual({allowed: true});
		// The immediate 4th call is over budget with a concrete retry hint.
		expect(limiter.tryConsume('destructive')).toEqual({allowed: false, retryAfterMs: 1_000});
	});

	it('consumes nothing on a denied call: the refill point never moves', () => {
		let now = 0;
		const limiter = createRateLimiter({config: {shell: {capacity: 1, refillIntervalMs: 1_000}}, now: () => now});
		expect(limiter.tryConsume('shell')).toEqual({allowed: true});
		expect(limiter.tryConsume('shell')).toEqual({allowed: false, retryAfterMs: 1_000});

		// A pile of denials while the bucket is empty must not push the
		// refill point out — a denied call takes no token.
		now = 500;
		for (let i = 0; i < 10; i++) {
			expect(limiter.tryConsume('shell')).toEqual({allowed: false, retryAfterMs: 500});
		}

		// Exactly one interval after the drain, the token is back.
		now = 1_000;
		expect(limiter.tryConsume('shell')).toEqual({allowed: true});
	});

	it('refills fractionally between intervals on the injected clock', () => {
		let now = 0;
		const limiter = createRateLimiter({config: {read: {capacity: 1, refillIntervalMs: 100}}, now: () => now});
		expect(limiter.tryConsume('read')).toEqual({allowed: true});
		expect(limiter.tryConsume('read')).toEqual({allowed: false, retryAfterMs: 100});

		now = 50; // half a token back: still short of one
		expect(limiter.tryConsume('read')).toEqual({allowed: false, retryAfterMs: 50});

		now = 60; // a fractional step forward, still denied
		expect(limiter.tryConsume('read')).toEqual({allowed: false, retryAfterMs: 40});

		now = 110; // 0.6 + 0.5 refilled, capped at capacity: one full token
		expect(limiter.tryConsume('read')).toEqual({allowed: true});
		expect(limiter.tryConsume('read')).toEqual({allowed: false, retryAfterMs: 100});
	});

	it('never trips a steady once-per-interval cadence while bursts drain', () => {
		let now = 0;
		const limiter = createRateLimiter({config: {shell: {capacity: 1, refillIntervalMs: 1_000}}, now: () => now});
		for (let i = 0; i < 30; i++) {
			now = i * 1_000;
			expect(limiter.tryConsume('shell')).toEqual({allowed: true});
		}

		// An immediate second call right after still trips the bucket.
		expect(limiter.tryConsume('shell')).toEqual({allowed: false, retryAfterMs: 1_000});
	});

	it('keeps every tier in its own bucket', () => {
		const now = 0;
		const limiter = createRateLimiter({
			config: {
				read: {capacity: 1, refillIntervalMs: 60_000},
				write: {capacity: 1, refillIntervalMs: 60_000},
			},
			now: () => now,
		});
		expect(limiter.tryConsume('read')).toEqual({allowed: true});
		expect(limiter.tryConsume('read').allowed).toBe(false); // read bucket drained
		expect(limiter.tryConsume('write')).toEqual({allowed: true}); // write untouched
		expect(limiter.tryConsume('write').allowed).toBe(false);
	});

	it('clamps a backwards clock instead of minting tokens', () => {
		let now = 1_000;
		const limiter = createRateLimiter({config: {shell: {capacity: 1, refillIntervalMs: 1_000}}, now: () => now});
		expect(limiter.tryConsume('shell')).toEqual({allowed: true}); // the token is spent

		now = 1_500;
		expect(limiter.tryConsume('shell')).toEqual({allowed: false, retryAfterMs: 500}); // 0.5 tokens

		// The clock jumps backwards: the bucket must not gain anything.
		now = 100;
		expect(limiter.tryConsume('shell')).toEqual({allowed: false, retryAfterMs: 500});
		now = 0;
		expect(limiter.tryConsume('shell').allowed).toBe(false);
	});
});

// ─── Configuration validation ────────────────────────────────────────────────────

describe('createRateLimiter configuration validation', () => {
	it('throws RangeError at construction on junk bucket config', () => {
		const junk: unknown[] = [
			{capacity: 0, refillIntervalMs: 100},
			{capacity: -3, refillIntervalMs: 100},
			{capacity: 1.5, refillIntervalMs: 100},
			{capacity: Number.NaN, refillIntervalMs: 100},
			{capacity: 1, refillIntervalMs: 0},
			{capacity: 1, refillIntervalMs: -100},
			{capacity: 1, refillIntervalMs: Number.POSITIVE_INFINITY},
			{capacity: 1, refillIntervalMs: Number.NaN},
		];
		for (const config of junk) {
			expect(() => createRateLimiter({config: {read: config as RateLimitBucketConfig}})).toThrow(RangeError);
		}
	});

	it('throws RangeError on an unknown tier instead of silently ignoring it', () => {
		// 'browser' is an ActionTier but deliberately NOT a rate-limit
		// tier; a config naming it is a typo and must fail loudly.
		const options = {config: {browser: {capacity: 1, refillIntervalMs: 100}}} as unknown as Parameters<typeof createRateLimiter>[0];
		expect(() => createRateLimiter(options)).toThrow(RangeError);
		expect(() => createRateLimiter(options)).toThrow(/'browser' is not a rate-limit tier/);
	});

	it('never throws mid-call for a known tier', () => {
		let now = 0;
		const limiter = createRateLimiter({config: {network: {capacity: 1, refillIntervalMs: 1_000}}, now: () => now});
		for (let i = 0; i < 50; i++) {
			now = i * 10; // mostly-denied cadence across refills
			const decision = limiter.tryConsume('network');
			if (decision.allowed) {
				expect(decision.retryAfterMs).toBeUndefined();
			} else {
				expect((decision.retryAfterMs ?? 0) >= 1).toBe(true);
			}
		}
	});
});

// ─── The suggested defaults ──────────────────────────────────────────────────────

describe('DEFAULT_RATE_LIMITS', () => {
	it('ships valid, installable suggestions for exactly the six tiers', () => {
		for (const [tier, config] of Object.entries(DEFAULT_RATE_LIMITS) as [RateLimitTier, RateLimitBucketConfig][]) {
			expect(RATE_LIMIT_TIERS).toContain(tier);
			expect(Number.isInteger(config.capacity) && config.capacity >= 1).toBe(true);
			expect(Number.isFinite(config.refillIntervalMs) && config.refillIntervalMs > 0).toBe(true);
		}

		const now = 0;
		const limiter = createRateLimiter({config: DEFAULT_RATE_LIMITS, now: () => now});
		for (let i = 0; i < DEFAULT_RATE_LIMITS.shell.capacity; i++) {
			expect(limiter.tryConsume('shell').allowed).toBe(true);
		}

		expect(limiter.tryConsume('shell').allowed).toBe(false);
	});
});
