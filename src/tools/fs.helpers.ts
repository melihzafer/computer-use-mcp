/**
 * Pure helpers for the file_system tool.
 * Bu dosya child_process/fs import ETMEZ — unit testlerde yan etki olmadan çalışır.
 */

import {isAbsolute, join, normalize} from 'node:path';

/**
 * COMPUTER_USE_ENABLE_FS=1 olup olmadığını kontrol eder.
 */
export function isFsEnabled(env: Record<string, string | undefined>): boolean {
	return env.COMPUTER_USE_ENABLE_FS === '1' || env.COMPUTER_USE_ENABLE_FS === 'true';
}

/**
 * UNC (`\\server\share`) ve Win32 device yolları (`\\?\C:\...`) reddedilir.
 * Bu yollar normalize edilince kök sınırlamasını atlayabilir.
 */
export function isUncOrDevicePath(p: string): boolean {
	return /^[\\/]{2}/.test(p);
}

/**
 * NTFS Alternate Data Stream (`file.txt:stream`) gösteren iki nokta var mı?
 * Sürücü harfinin iki noktası (C:\) meşrudur ve yok sayılır.
 */
export function hasAdsSegment(p: string): boolean {
	const rest = /^[a-zA-Z]:/.test(p) ? p.slice(2) : p;
	return rest.includes(':');
}

/**
 * Verilen yolu doğrular ve normalleştirir.
 * - Mutlak yol olmalı.
 * - Null byte, UNC/device yolu veya ADS içermemeli.
 * Başarılı olursa normalleştirilmiş yolu döndürür; aksi hâlde hata fırlatır.
 */
export function validateAbsolutePath(p: string): string {
	if (typeof p !== 'string' || p.length === 0) {
		throw new Error('Path must be a non-empty string.');
	}

	if (p.includes('\0')) {
		throw new Error('Path must not contain null bytes.');
	}

	if (isUncOrDevicePath(p)) {
		throw new Error('UNC and Win32 device paths (\\\\server\\share, \\\\?\\...) are not allowed.');
	}

	if (hasAdsSegment(p)) {
		throw new Error('Alternate Data Stream paths (file:stream) are not allowed.');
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

/**
 * Yazmanın yasak olduğu kökler: denetim kaydı, makro dizini, MCP istemci
 * yapılandırmaları ve işletim sistemi başlangıç klasörleri.
 * `file_system` write bu yollara (ve altındaki her şeye) izin vermemeli.
 */
export function getWriteDenylist(
	env: Record<string, string | undefined>,
	homeDir: string,
	platform: NodeJS.Platform = process.platform,
	cwd: string = process.cwd(),
): string[] {
	const denied: string[] = [];

	// Denetim kaydının kendisi yazılamaz (sahte kayıt üretmeyi engeller).
	if (env.COMPUTER_USE_AUDIT_LOG) {
		denied.push(env.COMPUTER_USE_AUDIT_LOG);
	}

	// Makro deposu kendi aracımıza ait; fs write ile üzerine yazılmamalı.
	denied.push(env.COMPUTER_USE_MACRO_DIR ?? join(homeDir, '.computer-use-mcp', 'macros'));

	// MCP istemci yapılandırmaları (ev + proje).
	denied.push(
		join(homeDir, '.claude'),
		join(homeDir, '.claude.json'),
		join(homeDir, '.config', 'claude'),
		join(homeDir, '.cursor'),
		join(homeDir, '.vscode'),
		join(homeDir, '.gemini'),
		join(homeDir, '.codex'),
		join(homeDir, '.mcp.json'),
		join(cwd, '.claude'),
		join(cwd, '.mcp.json'),
	);

	if (platform === 'win32') {
		const appData = env.APPDATA ?? join(homeDir, 'AppData', 'Roaming');
		const programData = env.PROGRAMDATA ?? 'C:\\ProgramData';
		denied.push(
			join(appData, 'Claude', 'claude_desktop_config.json'),
			join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
			join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
		);
	} else if (platform === 'darwin') {
		denied.push(
			join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
			join(homeDir, 'Library', 'LaunchAgents'),
			join('/Library', 'LaunchAgents'),
			join('/Library', 'LaunchDaemons'),
		);
	} else {
		denied.push(
			join(homeDir, '.config', 'autostart'),
			join(homeDir, '.config', 'systemd', 'user'),
			'/etc/systemd/system',
		);
	}

	return denied;
}

/** Hedef yol yasaklı köklerden birinin içinde mi? */
export function isWriteDenied(target: string, denylist: string[]): boolean {
	return denylist.some((denied) => isWithinRoot(target, denied));
}

/**
 * True when `target` is the audit log itself, anything under it (the
 * path may be configured as a directory), or one of the writer's rotated
 * siblings (`audit.log.1`, `audit.log.2`, …) — M6: the JSONL audit log
 * must stay unwritable through file_system so audit records cannot be
 * forged, and rotation-by-rename means the history in `.N` files is as
 * sensitive as the active log.
 *
 * `auditLogPath` is the EFFECTIVE path (guard.getAuditLogPath — env var
 * or policy file), not just the env var, and both sides are normalised
 * case-insensitively like every other path comparison here.
 */
export function isAuditPathDenied(target: string, auditLogPath: string | undefined): boolean {
	if (auditLogPath === undefined || auditLogPath === '' || typeof target !== 'string' || target === '') {
		return false;
	}

	const normalizedTarget = normalize(target).toLowerCase();
	const normalizedAudit = normalize(auditLogPath).toLowerCase();
	if (normalizedTarget === normalizedAudit || isWithinRoot(normalizedTarget, normalizedAudit)) {
		return true;
	}

	// Rotated sibling: exactly `${auditLogPath}.${digits}` (bounded to the
	// writer's MAX_ROTATED_AUDIT_FILES). 'audit.log.bak' is NOT denied.
	return normalizedTarget.startsWith(normalizedAudit)
		&& /^\.\d{1,4}$/.test(normalizedTarget.slice(normalizedAudit.length));
}
