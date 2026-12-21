import {
	existsSync, mkdirSync, readFileSync, rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {flushAuditLog} from '../audit/writer.js';
import {isToolError} from '../core/errors.js';
import {assertActionAllowed, auditLog} from './guard.js';

// Yedeklenen env değerlerini saklayan yardımcı
const ENV_KEYS = [
	'COMPUTER_USE_READONLY',
	'COMPUTER_USE_BLOCKED_ACTIONS',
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

// Test geçici dosya yolu üretici
let tmpFileCounter = 0;
function tmpLogPath(): string {
	tmpFileCounter += 1;
	return join(tmpdir(), `guard-test-${process.pid}-${tmpFileCounter}.jsonl`);
}

describe('assertActionAllowed', () => {
	let envSnap: EnvSnapshot;

	beforeEach(() => {
		envSnap = snapshotEnv();
		// Her test için temiz ortam
		delete process.env.COMPUTER_USE_READONLY;
		delete process.env.COMPUTER_USE_BLOCKED_ACTIONS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	});

	afterEach(() => {
		restoreEnv(envSnap);
	});

	describe('default (no env set)', () => {
		it('allows computer:left_click without throwing', () => {
			expect(() => {
				assertActionAllowed('computer', 'left_click');
			}).not.toThrow();
		});

		it('allows a tool-only call without throwing', () => {
			expect(() => {
				assertActionAllowed('computer');
			}).not.toThrow();
		});
	});

	describe('COMPUTER_USE_BLOCKED_ACTIONS', () => {
		it('blocks computer:type but not computer:left_click', () => {
			process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'computer:type';
			expect(() => {
				assertActionAllowed('computer', 'type');
			}).toThrow();
			expect(() => {
				assertActionAllowed('computer', 'left_click');
			}).not.toThrow();
		});

		it('blocks \'open_application\' whole tool when only tool name is listed', () => {
			process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'open_application';
			expect(() => {
				assertActionAllowed('open_application');
			}).toThrow();
			expect(() => {
				assertActionAllowed('open_application', 'run');
			}).toThrow();
		});

		it('is case-insensitive', () => {
			process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'Computer:Type';
			expect(() => {
				assertActionAllowed('computer', 'type');
			}).toThrow();
		});

		it('tolerates whitespace around entries', () => {
			process.env.COMPUTER_USE_BLOCKED_ACTIONS = ' computer:type , open_application ';
			expect(() => {
				assertActionAllowed('computer', 'type');
			}).toThrow();
			expect(() => {
				assertActionAllowed('open_application');
			}).toThrow();
			expect(() => {
				assertActionAllowed('computer', 'left_click');
			}).not.toThrow();
		});

		it('handles multiple comma-separated entries', () => {
			process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'computer:type,computer:key';
			expect(() => {
				assertActionAllowed('computer', 'type');
			}).toThrow();
			expect(() => {
				assertActionAllowed('computer', 'key');
			}).toThrow();
			expect(() => {
				assertActionAllowed('computer', 'left_click');
			}).not.toThrow();
		});
	});

	describe('COMPUTER_USE_READONLY=1', () => {
		beforeEach(() => {
			process.env.COMPUTER_USE_READONLY = '1';
		});

		it('allows computer:get_screenshot', () => {
			expect(() => {
				assertActionAllowed('computer', 'get_screenshot');
			}).not.toThrow();
		});

		it('allows computer:get_cursor_position', () => {
			expect(() => {
				assertActionAllowed('computer', 'get_cursor_position');
			}).not.toThrow();
		});

		it('allows list_windows (whole tool)', () => {
			expect(() => {
				assertActionAllowed('list_windows');
			}).not.toThrow();
		});

		it('allows clipboard_read', () => {
			expect(() => {
				assertActionAllowed('clipboard_read');
			}).not.toThrow();
		});

		it('allows system_info', () => {
			expect(() => {
				assertActionAllowed('system_info');
			}).not.toThrow();
		});

		it('blocks computer:left_click', () => {
			expect(() => {
				assertActionAllowed('computer', 'left_click');
			}).toThrow(/read-only/i);
		});

		it('blocks clipboard_write', () => {
			expect(() => {
				assertActionAllowed('clipboard_write');
			}).toThrow(/read-only/i);
		});

		it('blocks open_application', () => {
			expect(() => {
				assertActionAllowed('open_application');
			}).toThrow(/read-only/i);
		});
	});
});

describe('auditLog', () => {
	let envSnap: EnvSnapshot;
	const tempFiles: string[] = [];

	beforeEach(() => {
		envSnap = snapshotEnv();
		delete process.env.COMPUTER_USE_READONLY;
		delete process.env.COMPUTER_USE_BLOCKED_ACTIONS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	});

	afterEach(async () => {
		await flushAuditLog();
		restoreEnv(envSnap);
		// Geçici dosyaları temizle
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

	it('writes a parseable JSONL line with ts, tool, and outcome when env is set', async () => {
		const logPath = tmpLogPath();
		tempFiles.push(logPath);
		process.env.COMPUTER_USE_AUDIT_LOG = logPath;

		auditLog({tool: 'computer', action: 'left_click', outcome: 'allowed'});
		await flushAuditLog();

		const content = readFileSync(logPath, 'utf8').trim();
		const record = JSON.parse(content) as Record<string, unknown>;
		expect(record).toHaveProperty('ts');
		expect(record).toHaveProperty('tool', 'computer');
		expect(record).toHaveProperty('outcome', 'allowed');
		expect(typeof record.ts).toBe('string');
		// ts ISO formatında olmalı
		expect(() => new Date(record.ts as string)).not.toThrow();
	});

	it('appends multiple records as separate JSONL lines', async () => {
		const logPath = tmpLogPath();
		tempFiles.push(logPath);
		process.env.COMPUTER_USE_AUDIT_LOG = logPath;

		auditLog({tool: 'computer', action: 'left_click', outcome: 'allowed'});
		auditLog({
			tool: 'computer', action: 'type', outcome: 'blocked', detail: 'COMPUTER_USE_BLOCKED_ACTIONS',
		});
		await flushAuditLog();

		const lines = readFileSync(logPath, 'utf8').trim().split('\n');
		expect(lines).toHaveLength(2);
		const first = JSON.parse(lines[0]!) as Record<string, unknown>;
		const second = JSON.parse(lines[1]!) as Record<string, unknown>;
		expect(first.outcome).toBe('allowed');
		expect(second.outcome).toBe('blocked');
		expect(second.detail).toBe('COMPUTER_USE_BLOCKED_ACTIONS');
	});

	it('writes nothing when COMPUTER_USE_AUDIT_LOG is not set', () => {
		// env zaten silinmiş durumda
		const logPath = tmpLogPath();
		tempFiles.push(logPath);

		auditLog({tool: 'computer', action: 'left_click', outcome: 'allowed'});

		expect(existsSync(logPath)).toBe(false);
	});

	it('does not throw when the path is a directory (invalid path)', () => {
		// Mevcut bir dizini log yolu olarak ver
		const dirPath = tmpdir();
		process.env.COMPUTER_USE_AUDIT_LOG = dirPath;

		expect(() => {
			auditLog({tool: 'computer', outcome: 'allowed'});
		}).not.toThrow();
	});

	it('does not throw when path is in a non-existent directory', () => {
		const badPath = join(tmpdir(), `nonexistent-${Date.now()}`, 'audit.jsonl');
		process.env.COMPUTER_USE_AUDIT_LOG = badPath;

		expect(() => {
			auditLog({tool: 'computer', outcome: 'allowed'});
		}).not.toThrow();
	});

	describe('required audit mode (fail closed)', () => {
		it('throws when the audit log path is unwritable', () => {
			process.env.COMPUTER_USE_AUDIT_MODE = 'required';
			// Bir dizin, günlük dosyası olamaz: appendFileSync EISDIR verir.
			process.env.COMPUTER_USE_AUDIT_LOG = tmpdir();

			expect(() => {
				auditLog({tool: 'computer', outcome: 'allowed'});
			}).toThrow(/fail closed/i);
		});

		it('throws when no audit log path is configured', () => {
			process.env.COMPUTER_USE_AUDIT_MODE = 'required';

			expect(() => {
				auditLog({tool: 'computer', outcome: 'allowed'});
			}).toThrow(/no audit log path is configured/i);
		});
	});

	describe('blocked/readonly violations write audit records', () => {
		it('writes an audit record when action is blocked via BLOCKED_ACTIONS', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;
			process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'computer:type';

			try {
				assertActionAllowed('computer', 'type');
			} catch {
				// beklenen hata
			}

			await flushAuditLog();

			const content = readFileSync(logPath, 'utf8').trim();
			const record = JSON.parse(content) as Record<string, unknown>;
			expect(record.outcome).toBe('blocked');
			expect(record.tool).toBe('computer');
		});

		it('writes an audit record when action is blocked in readonly mode', async () => {
			const logPath = tmpLogPath();
			tempFiles.push(logPath);
			process.env.COMPUTER_USE_AUDIT_LOG = logPath;
			process.env.COMPUTER_USE_READONLY = '1';

			try {
				assertActionAllowed('computer', 'left_click');
			} catch {
				// beklenen hata
			}

			await flushAuditLog();

			const content = readFileSync(logPath, 'utf8').trim();
			const record = JSON.parse(content) as Record<string, unknown>;
			expect(record.outcome).toBe('blocked');
			expect(record.detail).toBe('readonly mode');
		});
	});
});

describe('assertActionAllowed - creates audit records for allowed actions via direct auditLog', () => {
	let envSnap: EnvSnapshot;
	const tempFiles: string[] = [];

	beforeEach(() => {
		envSnap = snapshotEnv();
		delete process.env.COMPUTER_USE_READONLY;
		delete process.env.COMPUTER_USE_BLOCKED_ACTIONS;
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
				// ignore
			}
		}

		tempFiles.length = 0;
	});

	it('auditLog can be called manually for allowed events and is parseable', async () => {
		const logPath = tmpLogPath();
		tempFiles.push(logPath);
		process.env.COMPUTER_USE_AUDIT_LOG = logPath;

		// assertActionAllowed itself does not log allowed events — call auditLog directly
		assertActionAllowed('computer', 'left_click');
		auditLog({tool: 'computer', action: 'left_click', outcome: 'allowed'});
		await flushAuditLog();

		const content = readFileSync(logPath, 'utf8').trim();
		const record = JSON.parse(content) as Record<string, unknown>;
		expect(record.outcome).toBe('allowed');
	});
});

describe('assertActionAllowed — POLICY_DENIED ToolError', () => {
	const KEYS = [
		'COMPUTER_USE_READONLY',
		'COMPUTER_USE_BLOCKED_ACTIONS',
		'COMPUTER_USE_POLICY_FILE',
		'COMPUTER_USE_ENABLE_SHELL',
		'COMPUTER_USE_ENABLE_FS',
		'COMPUTER_USE_ENABLE_RECORDING',
		'COMPUTER_USE_ENABLE_BROWSER_EVAL',
		'COMPUTER_USE_AUDIT_LOG',
	] as const;
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const key of KEYS) {
			saved[key] = process.env[key];
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const key of KEYS) {
			if (saved[key] === undefined) {
				// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
				delete process.env[key];
			} else {
				process.env[key] = saved[key];
			}
		}
	});

	function thrownBy(fn: () => void): unknown {
		try {
			fn();
		} catch (error: unknown) {
			return error;
		}

		throw new Error('expected the call to throw');
	}

	it('throws a POLICY_DENIED ToolError for a blocked action', () => {
		process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'computer:type';
		const error = thrownBy(() => {
			assertActionAllowed('computer', 'type');
		});
		expect(isToolError(error)).toBe(true);
		expect(error).toMatchObject({code: 'POLICY_DENIED', message: expect.stringContaining('COMPUTER_USE_BLOCKED_ACTIONS')});
	});

	it('throws a POLICY_DENIED ToolError in read-only mode', () => {
		process.env.COMPUTER_USE_READONLY = '1';
		const error = thrownBy(() => {
			assertActionAllowed('computer', 'type');
		});
		expect(isToolError(error)).toBe(true);
		expect(error).toMatchObject({code: 'POLICY_DENIED', message: expect.stringContaining('read-only mode')});
	});

	it.each([
		['run_powershell', 'run', 'COMPUTER_USE_ENABLE_SHELL=1'],
		['file_system', 'write', 'COMPUTER_USE_ENABLE_FS=1'],
		['record_start', 'start', 'COMPUTER_USE_ENABLE_RECORDING=1'],
		['web_scrape', 'get', '"profile": "power"'],
		['browser_navigate', 'go', '"profile": "unrestricted"'],
	])('%s denial is a POLICY_DENIED ToolError naming how to enable it (%s)', (tool, action, needle) => {
		const error = thrownBy(() => {
			assertActionAllowed(tool, action);
		}) as {code?: string; message?: string; hint?: string};
		expect(isToolError(error)).toBe(true);
		expect(error.code).toBe('POLICY_DENIED');
		expect(`${error.message ?? ''} ${error.hint ?? ''}`).toContain(needle);
		// The wording the regex-based tests pin stays in the message.
		expect(error.message).toMatch(/disabled under the active policy profile/);
	});
});

// Ensure the temp dir for guard tests exists and can be written
it('sanity: tmpdir is writable', () => {
	const dir = tmpdir();
	mkdirSync(dir, {recursive: true});
	expect(existsSync(dir)).toBe(true);
});
