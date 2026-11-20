/**
 * Pure helpers for the file_system tool.
 * Bu dosya child_process/fs import ETMEZ — unit testlerde yan etki olmadan çalışır.
 */

import {isAbsolute, normalize} from 'node:path';

/**
 * COMPUTER_USE_ENABLE_FS=1 olup olmadığını kontrol eder.
 */
export function isFsEnabled(env: Record<string, string | undefined>): boolean {
	return env.COMPUTER_USE_ENABLE_FS === '1';
}

/**
 * Verilen yolu doğrular ve normalleştirir.
 * - Mutlak yol olmalı.
 * - Null byte içermemeli.
 * Başarılı olursa normalleştirilmiş yolu döndürür; aksi hâlde hata fırlatır.
 */
export function validateAbsolutePath(p: string): string {
	if (typeof p !== 'string' || p.length === 0) {
		throw new Error('Path must be a non-empty string.');
	}

	if (p.includes('\0')) {
		throw new Error('Path must not contain null bytes.');
	}

	if (!isAbsolute(p)) {
		throw new Error(`Path must be absolute. Got: "${p}"`);
	}

	return normalize(p);
}

/**
 * max_bytes değerini 1–1_000_000 aralığına sıkıştırır; varsayılan 100_000.
 */
export function clampMaxBytes(maxBytes: number | undefined): number {
	const val = typeof maxBytes === 'number' ? maxBytes : 100_000;
	return Math.max(1, Math.min(1_000_000, val));
}

/**
 * candidate yolu root'un içinde mi? (root'un kendisi de dahil)
 * Windows dosya sistemi büyük/küçük harf duyarsız olduğundan karşılaştırma
 * lowercase yapılır. Her iki yol da önceden normalize edilmiş mutlak yol olmalı.
 */
export function isWithinRoot(candidate: string, root: string): boolean {
	const clean = (p: string): string => normalize(p).replace(/[\\/]+$/, '').toLowerCase();
	const c = clean(candidate);
	const r = clean(root);
	if (r.length === 0) {
		return false;
	}

	return c === r || c.startsWith(`${r}\\`) || c.startsWith(`${r}/`);
}
