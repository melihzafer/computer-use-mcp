/**
 * Pure helpers for the run_powershell tool.
 * Bu dosya child_process/fs import ETMEZ — unit testlerde yan etki olmadan çalışır.
 */

/** COMPUTER_USE_ENABLE_SHELL=1 olup olmadığını kontrol eder. */
export function isShellEnabled(env: Record<string, string | undefined>): boolean {
	return env.COMPUTER_USE_ENABLE_SHELL === '1' || env.COMPUTER_USE_ENABLE_SHELL === 'true';
}

/** timeout_s değerini 1–120 aralığına sıkıştırır. */
export function clampShellTimeout(timeoutS: number | undefined): number {
	const val = typeof timeoutS === 'number' ? timeoutS : 30;
	return Math.max(1, Math.min(120, val));
}

/**
 * Çıktıyı maxChars karakteriyle sınırlar.
 * Eğer kesilmişse {text, truncated: true}, değilse {text, truncated: false} döner.
 */
export function truncateOutput(raw: string, maxChars = 50_000): {text: string; truncated: boolean} {
	if (raw.length <= maxChars) {
		return {text: raw, truncated: false};
	}

	return {text: raw.slice(0, maxChars), truncated: true};
}
