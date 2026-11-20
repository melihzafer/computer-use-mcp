import {
	existsSync, readFileSync, rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {flushAuditLog} from '../audit/writer.js';
import {isToolError, type ToolError} from '../core/errors.js';
import {
	getAllowedApps, hasAppAllowlist, isAppAllowed, assertActiveAppAllowed, assertPointAppAllowed,
} from './guard.js';

// İzlenen env anahtarları
const ENV_KEYS = [
	'COMPUTER_USE_ALLOWED_APPS',
	'COMPUTER_USE_AUDIT_LOG',
	'COMPUTER_USE_AUDIT_MODE',
] as const;

type EnvSnapshot = Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

function snapshotEnv(): EnvSnapshot {
	const snap: EnvSnapshot = {};
	for (const key of ENV_KEYS) {
		snap[key] = process.env[key];
	}

	return snap;
}

function restoreEnv(snap: EnvSnapshot): void {
	for (const key of ENV_KEYS) {
		const val = snap[key];
		if (val === undefined) {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete process.env[key];
		} else {
			process.env[key] = val;
		}
	}
}

// Benzersiz geçici log dosyası yolu üretici
let tmpCounter = 0;
function tmpLogPath(): string {
	tmpCounter += 1;
	return join(tmpdir(), `guard-allowlist-test-${process.pid}-${tmpCounter}.jsonl`);
}

// ────────────────────────────────────────────────────────────────────────────
// getAllowedApps
// ────────────────────────────────────────────────────────────────────────────
describe('getAllowedApps', () => {
	let envSnap: EnvSnapshot;

	beforeEach(() => {
		envSnap = snapshotEnv();
		delete process.env.COMPUTER_USE_ALLOWED_APPS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	});

	afterEach(() => {
		restoreEnv(envSnap);
	});

	it('returns [] when env is unset (feature off)', () => {
		expect(getAllowedApps()).toEqual([]);
	});

	it('returns [] when env is empty string (feature off)', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = '';
		expect(getAllowedApps()).toEqual([]);
	});

	it('returns [] when env is whitespace-only (feature off)', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = '   ,  ,  ';
		expect(getAllowedApps()).toEqual([]);
	});

	it('parses a single entry to lowercase', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'Notepad';
		expect(getAllowedApps()).toEqual(['notepad']);
	});

	it('parses multiple entries, trims whitespace, lowercases', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad, Chrome , VSCODE';
		expect(getAllowedApps()).toEqual(['notepad', 'chrome', 'vscode']);
	});

	it('drops empty entries between commas', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad,,chrome,';
		expect(getAllowedApps()).toEqual(['notepad', 'chrome']);
	});

	it('parses \'notepad, chrome\' (with spaces) to [\'notepad\',\'chrome\']', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad, chrome';
		expect(getAllowedApps()).toEqual(['notepad', 'chrome']);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// isAppAllowed
// ────────────────────────────────────────────────────────────────────────────
describe('isAppAllowed', () => {
	let envSnap: EnvSnapshot;

	beforeEach(() => {
		envSnap = snapshotEnv();
		delete process.env.COMPUTER_USE_ALLOWED_APPS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	});

	afterEach(() => {
		restoreEnv(envSnap);
	});

	// Feature off (empty list)
	describe('feature off (env unset)', () => {
		it('returns true for any non-empty title', () => {
			expect(isAppAllowed('Google Chrome')).toBe(true);
			expect(isAppAllowed('Untitled - Notepad')).toBe(true);
			expect(isAppAllowed('Some Random App')).toBe(true);
		});

		it('returns true even for null title (feature off ⇒ always permitted)', () => {
			expect(isAppAllowed(null)).toBe(true);
		});

		it('returns true for empty string title (feature off)', () => {
			expect(isAppAllowed('')).toBe(true);
		});

		it('returns true for undefined title (feature off)', () => {
			expect(isAppAllowed(undefined)).toBe(true);
		});
	});

	describe('feature off (env empty string)', () => {
		beforeEach(() => {
			process.env.COMPUTER_USE_ALLOWED_APPS = '';
		});

		it('returns true for any title', () => {
			expect(isAppAllowed('Google Chrome')).toBe(true);
			expect(isAppAllowed(null)).toBe(true);
		});
	});

	describe('feature off (env whitespace-only)', () => {
		beforeEach(() => {
			process.env.COMPUTER_USE_ALLOWED_APPS = '   ';
		});

		it('returns true for any title (whitespace ⇒ empty ⇒ feature off)', () => {
			expect(isAppAllowed('Google Chrome')).toBe(true);
			expect(isAppAllowed(null)).toBe(true);
		});
	});

	// Feature on: single entry
	describe('single entry \'notepad\'', () => {
		beforeEach(() => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
		});

		it('matches \'Untitled - Notepad\' (case-insensitive substring)', () => {
			expect(isAppAllowed('Untitled - Notepad')).toBe(true);
		});

		it('matches \'notepad\' exact', () => {
			expect(isAppAllowed('notepad')).toBe(true);
		});

		it('matches \'NOTEPAD\' (case-insensitive)', () => {
			expect(isAppAllowed('NOTEPAD')).toBe(true);
		});

		it('does NOT match \'Google Chrome\'', () => {
			expect(isAppAllowed('Google Chrome')).toBe(false);
		});

		it('does NOT match \'Visual Studio Code\'', () => {
			expect(isAppAllowed('Visual Studio Code')).toBe(false);
		});

		it('returns false for null title (fail-closed)', () => {
			expect(isAppAllowed(null)).toBe(false);
		});

		it('returns false for empty string title (fail-closed)', () => {
			expect(isAppAllowed('')).toBe(false);
		});

		it('returns false for undefined title (fail-closed)', () => {
			expect(isAppAllowed(undefined)).toBe(false);
		});
	});

	// Feature on: multiple entries
	describe('multiple entries \'notepad, chrome\'', () => {
		beforeEach(() => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad, chrome';
		});

		it('matches Notepad title', () => {
			expect(isAppAllowed('Untitled - Notepad')).toBe(true);
		});

		it('matches Chrome title', () => {
			expect(isAppAllowed('Google Chrome')).toBe(true);
		});

		it('matches case-insensitively for chrome', () => {
			expect(isAppAllowed('GOOGLE CHROME')).toBe(true);
		});

		it('does NOT match unrelated app', () => {
			expect(isAppAllowed('Microsoft Excel')).toBe(false);
		});

		it('returns false for null (fail-closed)', () => {
			expect(isAppAllowed(null)).toBe(false);
		});
	});
});

// ────────────────────────────────────────────────────────────────────────────
// assertActiveAppAllowed
// ────────────────────────────────────────────────────────────────────────────
describe('assertActiveAppAllowed', () => {
	let envSnap: EnvSnapshot;
	const tempFiles: string[] = [];

	beforeEach(() => {
		envSnap = snapshotEnv();
		delete process.env.COMPUTER_USE_ALLOWED_APPS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	});

	afterEach(async () => {
		await flushAuditLog();
		restoreEnv(envSnap);
		for (const f of tempFiles) {
			try {
				if (existsSync(f)) {
					rmSync(f);
				}
			} catch {
				// Temizleme hatalarını yoksay
			}
		}

		tempFiles.length = 0;
	});

	// Feature off
	describe('feature off (env unset)', () => {
		it('does NOT throw for a random title', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');
			}).not.toThrow();
		});

		it('does NOT throw for null title', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', null);
			}).not.toThrow();
		});

		it('does NOT throw for empty string title', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', '');
			}).not.toThrow();
		});

		it('does NOT throw for undefined title', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', undefined);
			}).not.toThrow();
		});
	});

	// Feature on — allowed title
	describe('feature on, allowed title', () => {
		beforeEach(() => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
		});

		it('does NOT throw when title matches allowlist', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', 'Untitled - Notepad');
			}).not.toThrow();
		});

		it('does NOT throw for case-insensitive match', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'type', 'NOTEPAD');
			}).not.toThrow();
		});
	});

	// Feature on — blocked title
	describe('feature on, blocked title', () => {
		beforeEach(() => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
		});

		it('throws when title does not match allowlist', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');
			}).toThrow();
		});

		it('throws when title is null (fail-closed)', () => {
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', null);
			}).toThrow();
		});

		it('error message mentions COMPUTER_USE_ALLOWED_APPS env var name', () => {
			try {
				assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');
				expect.fail('should have thrown');
			} catch (e) {
				expect((e as Error).message).toContain('COMPUTER_USE_ALLOWED_APPS');
			}
		});

		it('error message tells model to focus an allowed app via manage_window', () => {
			try {
				assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');
				expect.fail('should have thrown');
			} catch (e) {
				const msg = (e as Error).message;
				// Mesaj, modele nasıl düzelteceğini söylemeli
				expect(msg.toLowerCase()).toMatch(/manage_window|focus/i);
			}
		});

		it('error message includes the focused window title', () => {
			try {
				assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');
				expect.fail('should have thrown');
			} catch (e) {
				expect((e as Error).message).toContain('Google Chrome');
			}
		});

		it('error message is actionable (mentions list_windows or how to fix)', () => {
			try {
				assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');
				expect.fail('should have thrown');
			} catch (e) {
				const msg = (e as Error).message.toLowerCase();
				// Düzeltme yolunu içermeli: list_windows veya focus veya allowed
				expect(msg).toMatch(/list_windows|focus|allowed/);
			}
		});
	});

	// Audit log — blocked event written
	describe('audit log — blocked', () => {
		it('appends a JSONL record with outcome \'blocked\' when app is not allowed', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			try {
				assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');
			} catch {
				// beklenen hata
			}

			await flushAuditLog();

			expect(existsSync(logPath)).toBe(true);
			const content = readFileSync(logPath, 'utf8').trim();
			const record = JSON.parse(content) as Record<string, unknown>;
			expect(record.outcome).toBe('blocked');
			expect(record.tool).toBe('computer');
			// detail alanı uygulamanın adını içermeli
			expect(typeof record.detail).toBe('string');
			expect((record.detail as string).toLowerCase()).toContain('google chrome');
		});

		it('appends a JSONL record when title is null (fail-closed block)', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			try {
				assertActiveAppAllowed('computer', 'type', null);
			} catch {
				// beklenen hata
			}

			await flushAuditLog();

			expect(existsSync(logPath)).toBe(true);
			const record = JSON.parse(readFileSync(logPath, 'utf8').trim()) as Record<string, unknown>;
			expect(record.outcome).toBe('blocked');
		});

		it('audit record is valid JSON with a ts field', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			try {
				assertActiveAppAllowed('computer', 'left_click', 'Some Other App');
			} catch {
				// beklenen hata
			}

			await flushAuditLog();

			const record = JSON.parse(readFileSync(logPath, 'utf8').trim()) as Record<string, unknown>;
			expect(record).toHaveProperty('ts');
			expect(() => new Date(record.ts as string)).not.toThrow();
		});
	});

	// Audit log — no blocked record when allowed or feature off
	describe('audit log — no blocked record when allowed', () => {
		it('does NOT write a blocked record when title is on the allowlist', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			assertActiveAppAllowed('computer', 'left_click', 'Untitled - Notepad');

			await flushAuditLog();

			// Dosya oluşmamalı (blocked kaydı yok)
			if (existsSync(logPath)) {
				const content = readFileSync(logPath, 'utf8').trim();
				// Eğer bir şey yazıldıysa 'blocked' olmamalı
				if (content.length > 0) {
					const record = JSON.parse(content) as Record<string, unknown>;
					expect(record.outcome).not.toBe('blocked');
				}
			}

			// Herhangi bir throw da olmamış olmalı
		});

		it('does NOT write a blocked record when feature is off', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			// Allowlist ayarlı değil
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			assertActiveAppAllowed('computer', 'left_click', 'Google Chrome');

			await flushAuditLog();

			// Dosya oluşmamalı
			if (existsSync(logPath)) {
				const content = readFileSync(logPath, 'utf8').trim();
				if (content.length > 0) {
					const record = JSON.parse(content) as Record<string, unknown>;
					expect(record.outcome).not.toBe('blocked');
				}
			}
		});
	});
});

// ────────────────────────────────────────────────────────────────────────────
// M1 F1 — process-executable matching (exe: entries, bare entries with exe)
// ────────────────────────────────────────────────────────────────────────────
describe('executable identity matching (M1 F1)', () => {
	let envSnap: EnvSnapshot;

	beforeEach(() => {
		envSnap = snapshotEnv();
		delete process.env.COMPUTER_USE_ALLOWED_APPS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	});

	afterEach(() => {
		restoreEnv(envSnap);
	});

	// exe: girdileri — süreç kimliğiyle eşleşir, başlıkla asla
	describe('exe: entries', () => {
		it('exe:notepad matches a notepad.exe foreground executable', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			expect(isAppAllowed('Unrelated title', 'notepad.exe')).toBe(true);
			expect(isAppAllowed('Unrelated title', 'C:\\Windows\\System32\\notepad.exe')).toBe(true);
		});

		it('exe:notepad.exe matches a bare notepad process name', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad.exe';
			expect(isAppAllowed('Unrelated title', 'notepad')).toBe(true);
		});

		it('exe:notepad does NOT match notepadish', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			expect(isAppAllowed('Untitled - Notepad', 'notepadish.exe')).toBe(false);
		});

		it('exe:notepad does NOT match notepad.dll', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			expect(isAppAllowed('Untitled - Notepad', 'notepad.dll')).toBe(false);
		});

		it('exe: entries fail closed when the executable is unknown', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			// exe bilinmiyorsa başlık (hatta spoof edilmiş olsa bile) asla yetki vermez
			expect(isAppAllowed('Untitled - Notepad', undefined)).toBe(false);
			expect(isAppAllowed('Untitled - Notepad', null)).toBe(false);
			expect(isAppAllowed('Untitled - Notepad', '')).toBe(false);
			expect(isAppAllowed('Untitled - Notepad', '   ')).toBe(false);
			expect(isAppAllowed(null, null)).toBe(false);
		});

		it('exe: entries never fall back to title matching', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:chrome';
			expect(isAppAllowed('Google Chrome', 'notepad.exe')).toBe(false);
		});
	});

	// Bare girdiler — exe biliniyorsa yalnızca süreç kimliğiyle eşleşir
	describe('bare entries with a known exe', () => {
		it('bare notepad matches a notepad.exe exe regardless of the title', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			expect(isAppAllowed('Unrelated title', 'notepad.exe')).toBe(true);
		});

		it('bare notepad with a chrome exe rejects a spoofed "Notepad - Fake" title', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			expect(isAppAllowed('Notepad - Fake', 'chrome')).toBe(false);
		});

		it('assertActiveAppAllowed throws for the spoofed-title case', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			expect(() => {
				assertActiveAppAllowed('computer', 'left_click', 'Notepad - Fake', 'chrome');
			}).toThrow(/COMPUTER_USE_ALLOWED_APPS/);
		});
	});

	// hasAppAllowlist — call sites lookup'u atlamak için bunu kullanır
	describe('hasAppAllowlist', () => {
		it('is false when the env var is unset (feature off)', () => {
			delete process.env.COMPUTER_USE_ALLOWED_APPS;
			expect(hasAppAllowlist()).toBe(false);
		});

		it('is false for an empty or whitespace-only value', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = '';
			expect(hasAppAllowlist()).toBe(false);
			process.env.COMPUTER_USE_ALLOWED_APPS = '   ,  ,  ';
			expect(hasAppAllowlist()).toBe(false);
		});

		it('is true when at least one entry is configured', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			expect(hasAppAllowlist()).toBe(true);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:chrome, title:untitled';
			expect(hasAppAllowlist()).toBe(true);
		});
	});
});

// ────────────────────────────────────────────────────────────────────────────
// M4.4 — assertPointAppAllowed (input POINT hedefindeki pencere)
// ────────────────────────────────────────────────────────────────────────────
describe('assertPointAppAllowed (M4.4 point allowlist)', () => {
	let envSnap: EnvSnapshot;
	const tempFiles: string[] = [];

	beforeEach(() => {
		envSnap = snapshotEnv();
		delete process.env.COMPUTER_USE_ALLOWED_APPS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	});

	afterEach(async () => {
		await flushAuditLog();
		restoreEnv(envSnap);
		for (const file of tempFiles) {
			try {
				if (existsSync(file)) {
					rmSync(file);
				}
			} catch {
				// Temizleme hatalarını yoksay
			}
		}

		tempFiles.length = 0;
	});

	/** Çağrının POLICY_DENIED ToolError fırlattığını doğrula ve hatayı döndür. */
	function expectPointDenied(call: () => void): ToolError {
		let thrown: unknown;
		try {
			call();
			expect.fail('assertPointAppAllowed should have thrown');
		} catch (error) {
			thrown = error;
		}

		expect(isToolError(thrown)).toBe(true);
		return thrown as ToolError;
	}

	// Özellik kapalı — no-op
	describe('feature off (env unset)', () => {
		it('is a no-op: never throws for any title/exe pair', () => {
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Google Chrome', 'chrome.exe');
			}).not.toThrow();
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', undefined, undefined);
			}).not.toThrow();
			expect(() => {
				assertPointAppAllowed('computer', 'scroll', '', '');
			}).not.toThrow();
			expect(() => {
				assertPointAppAllowed('computer', 'type', null as unknown as string, undefined);
			}).not.toThrow();
		});
	});

	// İzinli kimlik — throw yok
	describe('feature on, allowed point app', () => {
		it('does NOT throw when the point exe matches an exe: entry', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', 'notepad.exe');
			}).not.toThrow();
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Whatever Title', 'C:\\Windows\\System32\\notepad.exe');
			}).not.toThrow();
		});

		it('does NOT throw when the point exe matches a bare entry', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Some Title', 'notepad.exe');
			}).not.toThrow();
		});

		it('does NOT throw when a title: entry matches the point title', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'title:untitled';
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', 'notepad.exe');
			}).not.toThrow();
		});
	});

	// Reddedilen kimlik
	describe('feature on, denied point app', () => {
		it('throws POLICY_DENIED when neither title nor exe is on the allowlist', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			const error = expectPointDenied(() => {
				assertPointAppAllowed('computer', 'left_click', 'Google Chrome', 'chrome.exe');
			});
			expect(error.code).toBe('POLICY_DENIED');
		});

		it('error copy names the point window\'s title AND exe', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			const error = expectPointDenied(() => {
				assertPointAppAllowed('computer', 'left_click', 'Google Chrome', 'chrome.exe');
			});
			expect(error.message).toContain('Google Chrome');
			expect(error.message).toContain('chrome.exe');
		});

		it('error copy mentions COMPUTER_USE_ALLOWED_APPS and stays actionable', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			const error = expectPointDenied(() => {
				assertPointAppAllowed('computer', 'scroll', 'Denied Viewer', 'denied.exe');
			});
			expect(error.message).toContain('COMPUTER_USE_ALLOWED_APPS=exe:notepad');
			expect(error.message.toLowerCase()).toMatch(/pick|allowed|ask the user/);
		});

		it('a spoofed title cannot grant a non-matching exe', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			const error = expectPointDenied(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', 'chrome.exe');
			});
			expect(error.code).toBe('POLICY_DENIED');
		});
	});

	// Bilinmeyen süreç kimliği — fail closed
	describe('feature on, unknown exe fails closed', () => {
		it('throws even though the TITLE would match a bare entry', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			const error = expectPointDenied(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', undefined);
			});
			expect(error.code).toBe('POLICY_DENIED');
		});

		it('throws for undefined, empty and whitespace exe even with a title: allowlist', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'title:untitled';
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', undefined);
			}).toThrow();
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', '');
			}).toThrow();
			expect(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', '   ');
			}).toThrow();
		});

		it('names the window title in the unknown-identity denial', () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
			const error = expectPointDenied(() => {
				assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', undefined);
			});
			expect(error.code).toBe('POLICY_DENIED');
			expect(error.message).toContain('Untitled - Notepad');
		});
	});

	// Audit — reddedilen nokta kaydı
	describe('audit log — blocked point', () => {
		it('appends a JSONL record naming the denied point window', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			expectPointDenied(() => {
				assertPointAppAllowed('computer', 'left_click', 'Google Chrome', 'chrome.exe');
			});

			await flushAuditLog();

			expect(existsSync(logPath)).toBe(true);
			const record = JSON.parse(readFileSync(logPath, 'utf8').trim()) as Record<string, unknown>;
			expect(record.outcome).toBe('blocked');
			expect(record.tool).toBe('computer');
			expect(record.action).toBe('left_click');
			const detail = record.detail as string;
			expect(detail).toContain('Google Chrome');
			expect(detail).toContain('chrome.exe');
		});

		it('appends a blocked record for the unknown-identity denial too', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			expectPointDenied(() => {
				assertPointAppAllowed('computer', 'type', 'Some Window', undefined);
			});

			await flushAuditLog();

			const record = JSON.parse(readFileSync(logPath, 'utf8').trim()) as Record<string, unknown>;
			expect(record.outcome).toBe('blocked');
			expect(record.action).toBe('type');
		});

		it('writes NO blocked record when the point app is allowed', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;

			assertPointAppAllowed('computer', 'left_click', 'Untitled - Notepad', 'notepad.exe');

			await flushAuditLog();

			expect(existsSync(logPath)).toBe(false);
		});
	});
});
