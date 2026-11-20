/**
 * Pure helpers for the manage_process tool.
 * Bu dosya child_process/fs import ETMEZ — unit testlerde yan etki olmadan çalışır.
 */

/**
 * Korunan proses adları (küçük harfe normalize edilmiş).
 * Bu prosesleri kill etmek reddedilir.
 */
const PROTECTED_NAMES = new Set([
	'system',
	'idle',
	'registry',
	'memory compression',
	'csrss',
	'wininit',
	'winlogon',
	'services',
	'lsass',
	'smss',
	'svchost',
	'dwm',
	'fontdrvhost',
]);

/**
 * Verilen prosesin korumalı olup olmadığını belirler.
 * - pid veya name (her ikisi de opsiyonel) sağlanabilir.
 * - Kendi proses PID'imiz her zaman korumalıdır.
 * - PID <= 4 her zaman korumalıdır (System, Idle, Registry, smss).
 * - İsim büyük/küçük harf duyarsız olarak korumalı listesiyle karşılaştırılır.
 */
export function isProtectedProcess(ownPid: number, pid?: number, name?: string): boolean {
	// Kendi prosesimiz
	if (typeof pid === 'number' && pid === ownPid) {
		return true;
	}

	// Düşük PID'ler: 0=Idle, 4=System, ve bazı çekirdek prosesleri
	if (typeof pid === 'number' && pid >= 0 && pid <= 4) {
		return true;
	}

	// Korumalı isim listesi
	if (typeof name === 'string' && PROTECTED_NAMES.has(name.toLowerCase())) {
		return true;
	}

	return false;
}

/**
 * limit değerini 1–100 aralığına sıkıştırır; varsayılan 30.
 */
export function clampProcessLimit(limit: number | undefined): number {
	const val = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 30;
	return Math.max(1, Math.min(100, val));
}
