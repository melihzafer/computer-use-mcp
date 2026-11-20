/**
 * Pure helpers for the manage_process tool.
 * Bu dosya child_process/fs import ETMEZ — unit testlerde yan etki olmadan çalışır.
 */

/**
 * Korunan proses adları (küçük harfe normalize edilmiş).
 * Bu prosesleri kill etmek reddedilir. `explorer` de dahildir: kullanıcı
 * kabuğunu öldürmek masaüstünü kullanılamaz hale getirir.
 */
const PROTECTED_NAME_LIST = [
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
	'explorer',
] as const;

const PROTECTED_NAMES: ReadonlySet<string> = new Set(PROTECTED_NAME_LIST);

/** En fazla bu kadar PID tek bir kill çağrısında hedeflenebilir. */
export const MAX_KILLS_PER_CALL = 10;

/**
 * PS tarafına (CU_ARGS üzerinden) gönderilecek korumalı isim listesinin kopyası.
 */
export function getProtectedNames(): string[] {
	return [...PROTECTED_NAME_LIST];
}

/**
 * PowerShell `-Name` parametresinin wildcard/glob genişletmesini engeller.
 * `Get-Process -Name '*'` tüm süreçleri döndürebileceği için bu karakterler
 * kabul edilmez; yalnızca tam isimle eşleştirme yapılır.
 */
export function hasWildcardChars(value: string): boolean {
	return value.includes('*') || value.includes('?') || value.includes('[') || value.includes(']');
}

/**
 * Kill için verilen proses adını doğrular ve normalize eder.
 * - Boş/control karakterli isimler reddedilir.
 * - Path separator ve `..` reddedilir (isim, yol değildir).
 * - Wildcard/glob karakterleri reddedilir; `-Name` glob expansion kullanılmaz.
 */
export function validateKillName(name: string): string {
	if (typeof name !== 'string' || name.trim() === '') {
		throw new Error('manage_process kill: a non-empty process name is required.');
	}

	const trimmed = name.trim();

	// eslint-disable-next-line no-control-regex
	if (/[\x00-\x1F\x7F]/.test(trimmed)) {
		throw new Error('manage_process kill: process name must not contain control characters.');
	}

	if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
		throw new Error(`manage_process kill: process name must be a plain name, not a path. Got: "${trimmed}".`);
	}

	if (hasWildcardChars(trimmed)) {
		throw new Error(`Refusing to kill by name "${trimmed}": wildcards/globs (* ? [ ]) are not allowed. `
			+ 'Provide an exact process name (e.g. "notepad"); use manage_process list to find it.');
	}

	return trimmed;
}

/**
 * Hedef PID listesini en fazla MAX_KILLS_PER_CALL kadar ile sınırlar.
 * Tekrarlanan ve geçersiz PID'ler ayıklanır; kalanlar raporlanır.
 */
export function capKillTargets(pids: number[]): {pids: number[]; capped: boolean; skipped: number[]} {
	const unique = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);
	if (unique.length <= MAX_KILLS_PER_CALL) {
		return {pids: unique, capped: false, skipped: []};
	}

	return {
		pids: unique.slice(0, MAX_KILLS_PER_CALL),
		capped: true,
		skipped: unique.slice(MAX_KILLS_PER_CALL),
	};
}

/**
 * Verilen prosesin korumalı olup olmadığını belirler.
 * - pid veya name (her ikisi de opsiyonel) sağlanabilir.
 * - Kendi proses PID'imiz her zaman korumalıdır.
 * - PID <= 4 her zaman korumalıdır (System, Idle, Registry, smss).
 * - Atalarımız (process tree'de bizden önce gelenler) korumalıdır; bunları
 *   öldürmek MCP sunucusunu/terminali de kapatır.
 * - `explorer` ve diğer kritik OS prosesleri isimle korumalıdır.
 * - İsim büyük/küçük harf duyarsız olarak korumalı listesiyle karşılaştırılır.
 */
export function isProtectedProcess(
	ownPid: number,
	pid?: number,
	name?: string,
	ancestors?: readonly number[],
): boolean {
	// Kendi prosesimiz
	if (typeof pid === 'number' && pid === ownPid) {
		return true;
	}

	// Düşük PID'ler: 0=Idle, 4=System, ve bazı çekirdek prosesleri
	if (typeof pid === 'number' && pid >= 0 && pid <= 4) {
		return true;
	}

	// Atalarımız (parent, grandparent, ...) — bunları öldürmek bizi de öldürür
	if (typeof pid === 'number' && ancestors?.includes(pid)) {
		return true;
	}

	// Korumalı isim listesi (explorer ve kritik sistem prosesleri dahil)
	// Windows processed adları genelde `.exe` ile gelir; her iki biçimi de kontrol et.
	if (typeof name === 'string') {
		const normalized = name.toLowerCase();
		if (PROTECTED_NAMES.has(normalized) || PROTECTED_NAMES.has(normalized.replace(/\.exe$/, ''))) {
			return true;
		}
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
