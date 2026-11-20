import {describe, it, expect} from 'vitest';
import {
	clampTimeout,
	clampInterval,
	clampWaitParams,
	titleMatchesPredicate,
	anyTitleMatches,
	mapUiaSearchPayload,
	pollUntilDeadline,
	sidecarWaitToPollOutcome,
	type DeadlineClock,
} from './waitfor.helpers.js';
import type {SidecarUiaWaitForResult} from '../platform/win/sidecarClient.js';

describe('clampTimeout', () => {
	it('returns 10 for undefined', () => {
		expect(clampTimeout(undefined)).toBe(10);
	});

	it('returns 10 for NaN', () => {
		expect(clampTimeout(NaN)).toBe(10);
	});

	it('clamps to 0 for negative values', () => {
		expect(clampTimeout(-1)).toBe(0);
	});

	it('clamps to 30 for values above max', () => {
		expect(clampTimeout(31)).toBe(30);
		expect(clampTimeout(9999)).toBe(30);
	});

	it('passes through valid values', () => {
		expect(clampTimeout(0)).toBe(0);
		expect(clampTimeout(10)).toBe(10);
		expect(clampTimeout(30)).toBe(30);
	});

	it('accepts fractional seconds', () => {
		expect(clampTimeout(5.5)).toBe(5.5);
	});
});

describe('clampInterval', () => {
	it('returns 500 for undefined', () => {
		expect(clampInterval(undefined)).toBe(500);
	});

	it('returns 500 for NaN', () => {
		expect(clampInterval(NaN)).toBe(500);
	});

	it('clamps to 100 for values below minimum', () => {
		expect(clampInterval(0)).toBe(100);
		expect(clampInterval(50)).toBe(100);
		expect(clampInterval(99)).toBe(100);
	});

	it('passes through values at or above 100', () => {
		expect(clampInterval(100)).toBe(100);
		expect(clampInterval(500)).toBe(500);
		expect(clampInterval(2000)).toBe(2000);
	});
});

describe('clampWaitParams', () => {
	it('returns defaults when no arguments', () => {
		const result = clampWaitParams();
		expect(result.timeout_s).toBe(10);
		expect(result.interval_ms).toBe(500);
	});

	it('clamps both values together', () => {
		const result = clampWaitParams(100, 50);
		expect(result.timeout_s).toBe(30);
		expect(result.interval_ms).toBe(100);
	});
});

describe('titleMatchesPredicate', () => {
	it('matches an exact title', () => {
		expect(titleMatchesPredicate('Notepad', 'Notepad')).toBe(true);
	});

	it('matches a substring', () => {
		expect(titleMatchesPredicate('Untitled - Notepad', 'Notepad')).toBe(true);
	});

	it('is case-insensitive', () => {
		expect(titleMatchesPredicate('NOTEPAD', 'notepad')).toBe(true);
		expect(titleMatchesPredicate('notepad', 'NOTEPAD')).toBe(true);
		expect(titleMatchesPredicate('My App Window', 'my app')).toBe(true);
	});

	it('returns false when query is empty', () => {
		expect(titleMatchesPredicate('Notepad', '')).toBe(false);
	});

	it('returns false when title is empty', () => {
		expect(titleMatchesPredicate('', 'Notepad')).toBe(false);
	});

	it('returns false on no match', () => {
		expect(titleMatchesPredicate('Calculator', 'Notepad')).toBe(false);
	});
});

describe('anyTitleMatches', () => {
	it('returns true when at least one title matches', () => {
		expect(anyTitleMatches(['Calculator', 'Untitled - Notepad', 'Task Manager'], 'Notepad')).toBe(true);
	});

	it('returns false when no title matches', () => {
		expect(anyTitleMatches(['Calculator', 'Settings'], 'Notepad')).toBe(false);
	});

	it('returns false for empty list', () => {
		expect(anyTitleMatches([], 'Notepad')).toBe(false);
	});

	it('is case-insensitive', () => {
		expect(anyTitleMatches(['NOTEPAD'], 'notepad')).toBe(true);
	});
});

// ─── mapUiaSearchPayload ──────────────────────────────────────────────────────

describe('mapUiaSearchPayload', () => {
	it('maps a found payload with MatchName to found:true', () => {
		expect(mapUiaSearchPayload({Found: true, MatchName: 'Save', Hwnd: 42}))
			.toEqual({found: true, matchName: 'Save'});
	});

	it('maps a found payload without MatchName to found:true and no detail', () => {
		expect(mapUiaSearchPayload({Found: true, MatchName: null, Hwnd: 42}))
			.toEqual({found: true});
	});

	it('maps a clean not-found payload without an error field', () => {
		const result = mapUiaSearchPayload({Found: false, MatchName: null, Hwnd: 0});
		expect(result).toEqual({found: false});
		expect('error' in result).toBe(false);
	});

	it('maps a malformed payload to not-found without an error field', () => {
		expect(mapUiaSearchPayload(null)).toEqual({found: false});
		expect(mapUiaSearchPayload('garbage')).toEqual({found: false});
	});

	it('maps an explicit Error payload to a failed search carrying error', () => {
		expect(mapUiaSearchPayload({
			Found: false, MatchName: null, Hwnd: 0, Error: 'UIA backend unavailable',
		})).toEqual({found: false, error: 'UIA backend unavailable'});
	});

	it('prioritizes an explicit Error even when Found is true', () => {
		expect(mapUiaSearchPayload({
			Found: true, MatchName: 'Save', Hwnd: 42, Error: 'coerce failed',
		})).toEqual({found: false, error: 'coerce failed'});
	});
});

// ─── sidecarWaitToPollOutcome (M5a) ────────────────────────────────────────────

describe('sidecarWaitToPollOutcome', () => {
	it('maps a found result with matchName onto the matched poll outcome', () => {
		const result: SidecarUiaWaitForResult = {found: true, matchName: 'Save', hwnd: 4242};
		expect(sidecarWaitToPollOutcome(result, 1_250)).toEqual({
			status: 'matched',
			value: {matched: true, detail: 'Save'},
			elapsedMs: 1_250,
			attempts: 1,
		});
	});

	it('maps a found result without matchName without inventing a detail', () => {
		const result: SidecarUiaWaitForResult = {found: true, matchName: null, hwnd: null};
		const outcome = sidecarWaitToPollOutcome(result, 0);
		expect(outcome.status).toBe('matched');
		if (outcome.status === 'matched') {
			expect(outcome.value).toEqual({matched: true});
			expect('detail' in outcome.value).toBe(false);
		}
	});

	it('maps a not-found result onto a clean deadline outcome (no error)', () => {
		const result: SidecarUiaWaitForResult = {found: false, matchName: null, hwnd: null};
		const outcome = sidecarWaitToPollOutcome(result, 10_000);
		expect(outcome).toEqual({
			status: 'deadline',
			elapsedMs: 10_000,
			attempts: 1,
			lastValue: {matched: false},
		});
		if (outcome.status === 'deadline') {
			expect('error' in (outcome.lastValue ?? {})).toBe(false);
		}
	});
});

// ─── pollUntilDeadline ────────────────────────────────────────────────────────

/** Deterministic clock: sleep(ms) advances the virtual time by ms. */
function fakeClock(initialMs = 0): DeadlineClock {
	let t = initialMs;
	return {
		now: () => t,
		async sleep(ms: number) {
			t += ms;
		},
	};
}

describe('pollUntilDeadline', () => {
	it('matches on the first check without sleeping', async () => {
		const clock = fakeClock(1000);
		let calls = 0;

		const outcome = await pollUntilDeadline(
			async () => {
				calls += 1;
				return calls >= 1;
			},
			(v) => v,
			{timeoutMs: 5000, intervalMs: 100, clock},
		);

		expect(outcome.status).toBe('matched');
		if (outcome.status === 'matched') {
			expect(outcome.value).toBe(true);
			expect(outcome.attempts).toBe(1);
			// İlk yoklama eşleşti: uyuma olmadan, geçen süre 0 (göreli ölçüm)
			expect(outcome.elapsedMs).toBe(0);
		}
	});

	it('checks the deadline BEFORE the first poll when the budget is exhausted', async () => {
		const clock = fakeClock(10_000);
		let calls = 0;

		const outcome = await pollUntilDeadline(
			async () => {
				calls += 1;
				return false;
			},
			() => false,
			{timeoutMs: 0, intervalMs: 100, clock},
		);

		expect(outcome.status).toBe('deadline');
		if (outcome.status === 'deadline') {
			expect(outcome.attempts).toBe(0);
			expect(outcome.elapsedMs).toBe(0);
		}

		expect(calls).toBe(0);
	});

	it('never starts a new poll after the deadline passes', async () => {
		const clock = fakeClock(0);
		let calls = 0;

		const outcome = await pollUntilDeadline(
			async () => {
				calls += 1;
				return false;
			},
			() => false,
			{timeoutMs: 1000, intervalMs: 400, clock},
		);

		// Yoklamalar t=0, 400, 800'de başlar; t=1000'de deadline gelmiş olur
		// ve dördüncü yoklama BAŞLAMAZ.
		expect(outcome.status).toBe('deadline');
		expect(outcome.attempts).toBe(3);
		expect(calls).toBe(3);
		if (outcome.status === 'deadline') {
			expect(outcome.elapsedMs).toBe(1000);
		}
	});

	it('a poll started within budget still matches even if the clock moves past the deadline during it', async () => {
		let t = 0;
		const clock: DeadlineClock = {
			now: () => t,
			async sleep(ms) {
				t += ms;
			},
		};
		let calls = 0;

		const outcome = await pollUntilDeadline(
			async () => {
				calls += 1;
				if (calls === 2) {
					// Yavaş yoklama: kontrol sırasında deadline aşılır
					t = 99_999;
					return true;
				}

				return false;
			},
			(v) => v,
			{timeoutMs: 1000, intervalMs: 100, clock},
		);

		expect(outcome.status).toBe('matched');
		expect(calls).toBe(2);
		if (outcome.status === 'matched') {
			expect(outcome.attempts).toBe(2);
		}
	});

	it('clamps each sleep to the remaining budget', async () => {
		const sleeps: number[] = [];
		let t = 0;
		const clock: DeadlineClock = {
			now: () => t,
			async sleep(ms) {
				sleeps.push(ms);
				t += ms;
			},
		};

		const outcome = await pollUntilDeadline(
			async () => false,
			() => false,
			{timeoutMs: 1000, intervalMs: 700, clock},
		);

		expect(outcome.status).toBe('deadline');
		// 700ms uyu → t=700; kalan 300 → 300ms uyu → t=1000 → deadline
		expect(sleeps).toEqual([700, 300]);
	});

	it('reports the matched value and attempt count across polls', async () => {
		const clock = fakeClock(0);
		const values = ['miss', 'miss', 'hit'];
		let calls = 0;

		const outcome = await pollUntilDeadline(
			async () => {
				const v = values[calls] ?? 'hit';
				calls += 1;
				return v;
			},
			(v) => v === 'hit',
			{timeoutMs: 10_000, intervalMs: 250, clock},
		);

		expect(outcome.status).toBe('matched');
		if (outcome.status === 'matched') {
			expect(outcome.value).toBe('hit');
			expect(outcome.attempts).toBe(3);
			expect(outcome.elapsedMs).toBe(500);
		}
	});

	it('carries the last non-matching value (with error) when the deadline is exceeded', async () => {
		const clock = fakeClock(0);
		let calls = 0;

		const outcome = await pollUntilDeadline(
			async () => {
				calls += 1;
				return calls === 1
					? {matched: false}
					: {matched: false, error: 'UIA backend unavailable'};
			},
			(v) => v.matched,
			{timeoutMs: 1000, intervalMs: 500, clock},
		);

		// Yoklamalar t=0 ve t=500'de başlar; t=1000'de deadline.
		expect(outcome.status).toBe('deadline');
		expect(calls).toBe(2);
		if (outcome.status === 'deadline') {
			expect(outcome.lastValue).toEqual({matched: false, error: 'UIA backend unavailable'});
			expect(outcome.lastValue?.error).toBe('UIA backend unavailable');
		}
	});

	it('has no lastValue when the deadline is already exhausted before the first poll', async () => {
		const outcome = await pollUntilDeadline(
			async () => ({matched: false, error: 'never polled'}),
			(v) => v.matched,
			{timeoutMs: 0, intervalMs: 100, clock: fakeClock(0)},
		);

		expect(outcome.status).toBe('deadline');
		if (outcome.status === 'deadline') {
			expect(outcome.lastValue).toBeUndefined();
		}
	});

	it('uses the default clock when none is injected (smoke test with real time)', async () => {
		const start = Date.now();
		const outcome = await pollUntilDeadline(
			async () => true,
			(v) => v,
			{timeoutMs: 5000, intervalMs: 100},
		);

		expect(outcome.status).toBe('matched');
		expect(Date.now() - start).toBeLessThan(2000);
	});
});
