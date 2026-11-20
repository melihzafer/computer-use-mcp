import {describe, expect, it} from 'vitest';
import {
	clampDelay,
	DEFAULT_FIXED_DELAY_MS,
	DEFAULT_FRAME_INTERVAL_MS,
	DEFAULT_FRAME_TIMEOUT_MS,
	MAX_DELAY_MS,
	MIN_DELAY_MS,
	settle,
} from './settle.js';

type FakeClock = {
	clock: () => number;
	advance: (ms: number) => void;
	now: () => number;
};

function fakeClock(): FakeClock {
	let time = 0;
	return {
		clock: () => time,
		advance(ms: number) {
			time += ms;
		},
		now: () => time,
	};
}

/** A sleep that records the requested delay and advances the fake clock. */
function recordingSleep(sleeps: number[], timer: FakeClock): (ms: number) => Promise<void> {
	return async (ms: number) => {
		sleeps.push(ms);
		timer.advance(ms);
	};
}

/** A sleep that only records the requested delay. */
function recordSleep(sleeps: number[]): (ms: number) => Promise<void> {
	return async (ms: number) => {
		sleeps.push(ms);
	};
}

describe('clampDelay', () => {
	it('clamps negative values to the minimum and huge values to the maximum', () => {
		expect(clampDelay(-10)).toBe(MIN_DELAY_MS);
		expect(clampDelay(0)).toBe(0);
		expect(clampDelay(42.6)).toBe(43);
		expect(clampDelay(1_000_000)).toBe(MAX_DELAY_MS);
	});

	it('maps NaN to the minimum and lets Infinity clamp to the maximum', () => {
		expect(clampDelay(Number.NaN)).toBe(MIN_DELAY_MS);
		expect(clampDelay(Number.POSITIVE_INFINITY)).toBe(MAX_DELAY_MS);
	});
});

describe('settle', () => {
	it('none resolves without waiting', async () => {
		const sleeps: number[] = [];
		await settle('none', {sleep: recordSleep(sleeps)});
		await settle({kind: 'none'}, {sleep: recordSleep(sleeps)});
		expect(sleeps).toEqual([]);
	});

	it('fixed sleeps the default delay when no value is given', async () => {
		const sleeps: number[] = [];
		await settle('fixed', {sleep: recordSleep(sleeps)});
		await settle({kind: 'fixed'}, {sleep: recordSleep(sleeps)});
		expect(sleeps).toEqual([DEFAULT_FIXED_DELAY_MS, DEFAULT_FIXED_DELAY_MS]);
	});

	it('fixed clamps the requested delay and honours the injected clock/sleep', async () => {
		const timer = fakeClock();
		const sleeps: number[] = [];
		const sleep = recordingSleep(sleeps, timer);

		await settle({kind: 'fixed', delayMs: 40}, {clock: timer.clock, sleep});
		expect(sleeps).toEqual([40]);
		expect(timer.now()).toBe(40);

		await settle({kind: 'fixed', delayMs: -5}, {clock: timer.clock, sleep});
		await settle({kind: 'fixed', delayMs: 50_000}, {clock: timer.clock, sleep});
		expect(sleeps).toEqual([40, MIN_DELAY_MS, MAX_DELAY_MS]);
	});

	it('uses the default frame timeout and interval when they are omitted', async () => {
		const timer = fakeClock();
		const sleeps: number[] = [];

		await settle({
			kind: 'frame',
			predicate: () => false,
		}, {clock: timer.clock, sleep: recordingSleep(sleeps, timer)});

		expect(sleeps[0]).toBe(DEFAULT_FRAME_INTERVAL_MS);
		expect(sleeps).toHaveLength(Math.ceil(DEFAULT_FRAME_TIMEOUT_MS / DEFAULT_FRAME_INTERVAL_MS));
		expect(DEFAULT_FRAME_TIMEOUT_MS).toBeGreaterThan(DEFAULT_FRAME_INTERVAL_MS);
	});

	it('frame stops as soon as the predicate succeeds', async () => {
		const timer = fakeClock();
		const sleeps: number[] = [];
		let calls = 0;

		await settle({
			kind: 'frame',
			predicate() {
				calls += 1;
				return calls >= 3;
			},
			timeoutMs: 100,
			intervalMs: 20,
		}, {clock: timer.clock, sleep: recordingSleep(sleeps, timer)});

		expect(calls).toBe(3);
		expect(sleeps).toEqual([20, 20]);
		expect(timer.now()).toBe(40);
	});

	it('frame stops when the deadline expires even if the predicate stays false', async () => {
		const timer = fakeClock();
		const sleeps: number[] = [];
		let calls = 0;

		await settle({
			kind: 'frame',
			predicate() {
				calls += 1;
				return false;
			},
			timeoutMs: 50,
			intervalMs: 20,
		}, {clock: timer.clock, sleep: recordingSleep(sleeps, timer)});

		expect(calls).toBe(3);
		expect(sleeps).toEqual([20, 20, 20]);
		expect(timer.now()).toBe(60);
	});

	it('frame supports an async predicate', async () => {
		const timer = fakeClock();
		const sleeps: number[] = [];
		let calls = 0;

		await settle({
			kind: 'frame',
			async predicate() {
				calls += 1;
				await Promise.resolve();
				return calls === 2;
			},
			timeoutMs: 100,
			intervalMs: 10,
		}, {clock: timer.clock, sleep: recordingSleep(sleeps, timer)});

		expect(calls).toBe(2);
		expect(sleeps).toEqual([10]);
	});

	it('frame uses waitForFrame instead of sleep when provided', async () => {
		const timer = fakeClock();
		const sleeps: number[] = [];
		const frames: number[] = [];

		await settle({
			kind: 'frame',
			predicate: () => false,
			timeoutMs: 30,
			intervalMs: 10,
		}, {
			clock: timer.clock,
			sleep: recordingSleep(sleeps, timer),
			async waitForFrame() {
				frames.push(timer.now());
				timer.advance(10);
			},
		});

		expect(frames).toEqual([0, 10, 20]);
		expect(sleeps).toEqual([]);
	});

	it('frame does not poll when the clamped timeout is zero', async () => {
		const timer = fakeClock();
		const sleeps: number[] = [];
		let calls = 0;

		await settle({
			kind: 'frame',
			predicate() {
				calls += 1;
				return true;
			},
			timeoutMs: -1,
		}, {clock: timer.clock, sleep: recordingSleep(sleeps, timer)});

		expect(calls).toBe(0);
		expect(sleeps).toEqual([]);
	});
});
