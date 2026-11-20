/**
 * Pure helpers for the wait_for tool.
 * Bu dosya @nut-tree-fork/nut-js veya node:child_process içermez.
 */

import {setTimeout as sleep} from 'node:timers/promises';
import {coerceUiaFoundOutput} from './uia.helpers.js';
import type {SidecarUiaWaitForResult} from '../platform/win/sidecarClient.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type WaitCondition =
	| 'window_exists'
	| 'window_focused'
	| 'element_exists'
	| 'text_present';

/**
 * Tek bir koşul yoklamasının saf sonucu: matched + isteğe bağlı detail
 * (eşleşen başlık/eleman adı) ve error (yalnızca arka uç hatasında).
 */
export type ConditionCheck = {
	matched: boolean;
	detail?: string | undefined;
	error?: string | undefined;
};

/**
 * Sonuç UIA aramasının üç durumunu birbirinden ayırır:
 * - bulundu: `found: true` (+ isteğe bağlı `matchName`)
 * - bulunamadı: `found: false`, `error` yok
 * - UIA/PowerShell hatası: `found: false`, `error` dolu
 *
 * `error` yalnızca gerçek bir hata varsa eklenir; "koşul sağlanmadı" ile
 * "UIA çalışmadı" birbirine karışmaz (F4).
 */
export type UiaSearchOutcome = {
	found: boolean;
	matchName?: string | undefined;
	error?: string | undefined;
};

export type ClampedWaitParams = {
	timeout_s: number;
	interval_ms: number;
};

/** Injectable time source for {@link pollUntilDeadline}. */
export type DeadlineClock = {
	/** Current time in milliseconds (monotonic enough for deadlines). */
	now(): number;
	/** Wait roughly `ms` milliseconds. */
	sleep(ms: number): Promise<void>;
};

/** Result of {@link pollUntilDeadline}. */
export type PollOutcome<T> =
	| {status: 'matched'; value: T; elapsedMs: number; attempts: number}
	| {
		status: 'deadline';
		elapsedMs: number;
		attempts: number;
		/** Son (eşleşmeyen) yoklamanın değeri; örn. `error` alanını taşır. */
		lastValue?: T | undefined;
	};

// ─── Clamping ─────────────────────────────────────────────────────────────────

/**
 * Timeout_s değerini [0, 30] aralığına sıkıştır.
 * Geçersiz değerlerde varsayılan (10s) döner.
 */
export function clampTimeout(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return 10;
	}

	return Math.min(30, Math.max(0, value));
}

/**
 * Interval_ms değerini [100, Infinity) aralığına sıkıştır (100ms minimum).
 * Geçersiz değerlerde varsayılan (500ms) döner.
 */
export function clampInterval(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return 500;
	}

	return Math.max(100, value);
}

/**
 * Timeout ve interval değerlerini birlikte sıkıştırır.
 */
export function clampWaitParams(timeout_s?: number, interval_ms?: number): ClampedWaitParams {
	return {
		timeout_s: clampTimeout(timeout_s),
		interval_ms: clampInterval(interval_ms),
	};
}

// ─── Title matching ───────────────────────────────────────────────────────────

/**
 * Büyük/küçük harf duyarsız substring eşleşmesi.
 * query boşsa her zaman false döner.
 */
export function titleMatchesPredicate(title: string, query: string): boolean {
	if (!query || !title) {
		return false;
	}

	return title.toLowerCase().includes(query.toLowerCase());
}

/**
 * Bir pencere listesinde query'ye uyan herhangi bir başlık var mı kontrol eder.
 */
export function anyTitleMatches(titles: string[], query: string): boolean {
	return titles.some((t) => titleMatchesPredicate(t, query));
}

// ─── UIA search payload ───────────────────────────────────────────────────────

/**
 * `coerceUiaFoundOutput` çıktısını saf bir {@link UiaSearchOutcome} değerine
 * çevirir. Hiçbir zaman fırlatmaz; bozuk payload "bulunamadı" olur.
 *
 * Öncelik sırası: açık `{Error}` alanı → hata; aksi halde `Found/MatchName`
 * çifti → bulundu; geri kalan her şey → bulunamadı.
 */
export function mapUiaSearchPayload(payload: unknown): UiaSearchOutcome {
	const coerced = coerceUiaFoundOutput(payload);

	if (coerced.Error !== undefined && coerced.Error !== '') {
		return {found: false, error: coerced.Error};
	}

	if (coerced.Found) {
		return coerced.MatchName !== null
			? {found: true, matchName: coerced.MatchName}
			: {found: true};
	}

	return {found: false};
}

/**
 * Doğrulanmış bir sidecar `uia.waitFor` sonucunu poller'ın PollOutcome
 * şekline çevirir (M5a): found → matched (detail = MatchName); bulunamadı →
 * error'suz deadline. Böylece paylaşılan renderer, PS poller'ın çıktısıyla
 * birebir aynı {matched, waited_s, detail/hint} satırını üretir.
 */
export function sidecarWaitToPollOutcome(
	result: SidecarUiaWaitForResult,
	elapsedMs: number,
): PollOutcome<ConditionCheck> {
	if (result.found) {
		return {
			status: 'matched',
			value: result.matchName !== null ? {matched: true, detail: result.matchName} : {matched: true},
			elapsedMs,
			attempts: 1,
		};
	}

	return {
		status: 'deadline', elapsedMs, attempts: 1, lastValue: {matched: false},
	};
}

// ─── Deadline-aware polling ───────────────────────────────────────────────────

const DEFAULT_DEADLINE_CLOCK: DeadlineClock = {
	now: () => Date.now(),
	sleep: async (ms) => sleep(ms),
};

export type PollUntilDeadlineOptions = {
	/** Total budget in milliseconds; the deadline is start + timeoutMs. */
	timeoutMs: number;
	/** Poll interval in milliseconds (never sleeps past the deadline). */
	intervalMs: number;
	/** Injectable clock — defaults to Date.now + timers/promises sleep. */
	clock?: DeadlineClock | undefined;
};

/**
 * Poll `check` until it matches or the deadline passes.
 *
 * Contract:
 *   - The deadline is checked BEFORE each poll: a poll never STARTS once the
 *     budget is exhausted (the previous implementation could start a slow poll
 *     after the deadline had already passed).
 *   - A poll that started within budget is always allowed to finish; if it
 *     matches, the result is 'matched' even if the clock moved past the
 *     deadline while the check was running.
 *   - Sleeps are clamped to the remaining budget.
 *   - A 'deadline' outcome carries `lastValue` (the final non-matching poll)
 *     so callers can surface details such as an UIA `error`.
 *
 * Never resolves with 'deadline' after a poll that already matched.
 */
export async function pollUntilDeadline<T>(
	check: () => Promise<T>,
	matches: (value: T) => boolean,
	options: PollUntilDeadlineOptions,
): Promise<PollOutcome<T>> {
	const clock = options.clock ?? DEFAULT_DEADLINE_CLOCK;
	const timeoutMs = Math.max(0, options.timeoutMs);
	const intervalMs = Math.max(0, options.intervalMs);

	const startMs = clock.now();
	const deadlineMs = startMs + timeoutMs;

	let attempts = 0;
	let lastValue: T | undefined;
	while (true) {
		const nowBeforePoll = clock.now();
		if (nowBeforePoll >= deadlineMs) {
			return {
				status: 'deadline', elapsedMs: nowBeforePoll - startMs, attempts, lastValue,
			};
		}

		attempts += 1;
		// eslint-disable-next-line no-await-in-loop
		const value = await check();
		lastValue = value;

		if (matches(value)) {
			return {
				status: 'matched', value, elapsedMs: clock.now() - startMs, attempts,
			};
		}

		const remaining = deadlineMs - clock.now();
		if (remaining <= 0) {
			continue;
		}

		// eslint-disable-next-line no-await-in-loop
		await clock.sleep(Math.min(intervalMs, remaining));
	}
}
