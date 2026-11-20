/**
 * Pure helpers for the registry_read tool.
 * Bu dosya child_process/fs import ETMEZ — unit testlerde yan etki olmadan çalışır.
 */

/**
 * Tam PSDrive ön eki eşlemeleri (her biri 'HKEY_*' uzun formunu normalize eder).
 */
const HIVE_MAP: [RegExp, string][] = [
	[/^HKEY_LOCAL_MACHINE[\\:]/i, 'HKLM:'],
	[/^HKEY_CURRENT_USER[\\:]/i, 'HKCU:'],
	[/^HKEY_CLASSES_ROOT[\\:]/i, 'HKCR:'],
	[/^HKEY_USERS[\\:]/i, 'HKU:'],
	[/^HKEY_CURRENT_CONFIG[\\:]/i, 'HKCC:'],
];

/** Kabul edilen kısa PSDrive ön ekleri. */
const PSDRIVE_PREFIXES = ['HKLM:', 'HKCU:', 'HKCR:', 'HKU:', 'HKCC:'];

/**
 * Registry yolunu doğrular ve normalleştirir.
 * - Null byte, newline veya wildcard içeriyorsa hata fırlatır.
 * - HKEY_* uzun formlarını PSDrive formuna dönüştürür.
 * - Geçerli bir hive önekiyle başlamıyorsa hata fırlatır.
 * Başarı durumunda normalleştirilmiş yolu döndürür.
 */
export function validateRegistryPath(path: string): string {
	if (typeof path !== 'string' || path.length === 0) {
		throw new Error('Registry path must be a non-empty string.');
	}

	// Tehlikeli karakterleri reddet
	// eslint-disable-next-line no-control-regex
	if (/[\x00\n\r]/u.test(path)) {
		throw new Error('Registry path must not contain null bytes or newlines.');
	}

	if (/[*?]/.test(path)) {
		throw new Error('Registry path must not contain wildcard characters (* or ?).');
	}

	// Uzun HKEY_* formlarını normalize et
	let normalized = path;
	for (const [pattern, replacement] of HIVE_MAP) {
		if (pattern.test(normalized)) {
			// 'HKEY_LOCAL_MACHINE\SOFTWARE' → 'HKLM:\SOFTWARE'
			normalized = normalized.replace(pattern, (match) => {
				// Eğer ayraç '\' ise ön ek zaten '\' ile biter; ':' formunu ekle
				const sep = match.endsWith(':') ? '' : '\\';
				return `${replacement}${sep}`;
			});
			break;
		}
	}

	// PSDrive önekiyle başlamalı (büyük/küçük harf duyarsız)
	const upperNorm = normalized.toUpperCase();
	const hasValidPrefix = PSDRIVE_PREFIXES.some((prefix) => upperNorm.startsWith(prefix.toUpperCase()));

	if (!hasValidPrefix) {
		throw new Error(`Registry path must start with a recognized hive prefix: ${PSDRIVE_PREFIXES.join(', ')} `
			+ `(or the long HKEY_* equivalent). Got: "${path}"`);
	}

	return normalized;
}
