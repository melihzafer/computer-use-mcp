/**
 * Pure helpers for the wait_for tool.
 * Bu dosya @nut-tree-fork/nut-js veya node:child_process içermez.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export type WaitCondition =
	| 'window_exists'
	| 'window_focused'
	| 'element_exists'
	| 'text_present';

export type ClampedWaitParams = {
	timeout_s: number;
	interval_ms: number;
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
