import {
	existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {
	appendAuditRecord, AUDIT_MAX_BYTES_ENV, AUDIT_MODE_ENV,
	DEFAULT_AUDIT_MAX_BYTES, flushAuditLog, MAX_AUDIT_MAX_BYTES,
	MAX_ROTATED_AUDIT_FILES, MIN_AUDIT_MAX_BYTES, parseAuditMaxBytes,
	parseAuditMode, rotatedAuditName,
} from './writer.js';

/** Approved scratch root for this session (never the system temp dir). */
const SCRATCH_ROOT = 'D:\\dev\\Temp\\opencode';

type EnvSnapshot = {
	mode: string | undefined;
	maxBytes: string | undefined;
};

let scratch: string;
let envSnap: EnvSnapshot;

function snapshotEnv(): EnvSnapshot {
	return {
		mode: process.env[AUDIT_MODE_ENV],
		maxBytes: process.env[AUDIT_MAX_BYTES_ENV],
	};
}

function restoreEnv(snap: EnvSnapshot): void {
	if (snap.mode === undefined) {
		delete process.env.COMPUTER_USE_AUDIT_MODE;
	} else {
		process.env[AUDIT_MODE_ENV] = snap.mode;
	}

	if (snap.maxBytes === undefined) {
		delete process.env.COMPUTER_USE_AUDIT_MAX_BYTES;
	} else {
		process.env[AUDIT_MAX_BYTES_ENV] = snap.maxBytes;
	}
}

/** Append one record through the real entry point and drain the async queue. */
async function appendAndFlush(path: string | undefined, record: {
	tool: string;
	action?: string;
	outcome: 'allowed' | 'blocked' | 'error';
	detail?: string;
}): Promise<void> {
	appendAuditRecord(path, record);
	await flushAuditLog();
}

/** Read all JSONL lines as objects (call only when at least one line exists). */
function readRecords(path: string): Record<string, unknown>[] {
	return readFileSync(path, 'utf8')
		.trimEnd()
		.split('\n')
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
	envSnap = snapshotEnv();
	delete process.env.COMPUTER_USE_AUDIT_MODE;
	delete process.env.COMPUTER_USE_AUDIT_MAX_BYTES;
	mkdirSync(SCRATCH_ROOT, {recursive: true});
	scratch = mkdtempSync(join(SCRATCH_ROOT, 'audit-writer-'));
	await flushAuditLog();
});

afterEach(async () => {
	await flushAuditLog();
	rmSync(scratch, {recursive: true, force: true});
	restoreEnv(envSnap);
});

describe('appendAuditRecord — JSONL shape and append', () => {
	it('writes one parseable line with ts first and no absent optional keys', async () => {
		const log = join(scratch, 'audit.log');
		await appendAndFlush(log, {tool: 'computer', action: 'left_click', outcome: 'allowed'});

		const raw = readFileSync(log, 'utf8');
		expect(raw.endsWith('\n')).toBe(true);
		const lines = raw.trimEnd().split('\n');
		expect(lines).toHaveLength(1);
		const record = JSON.parse(lines[0]!) as Record<string, unknown>;
		expect(Object.keys(record)).toEqual(['ts', 'tool', 'action', 'outcome']);
		expect(typeof record.ts).toBe('string');
		expect(new Date(record.ts as string).toISOString()).toBe(record.ts);
		expect(record.tool).toBe('computer');
		expect(record.action).toBe('left_click');
		expect(record.outcome).toBe('allowed');
	});

	it('omits action and detail when not supplied and supports the error outcome', async () => {
		const log = join(scratch, 'audit.log');
		await appendAndFlush(log, {tool: 'ocr', outcome: 'error'});

		const record = readRecords(log)[0]!;
		expect(Object.keys(record)).toEqual(['ts', 'tool', 'outcome']);
		expect(record.outcome).toBe('error');
		expect(record).not.toHaveProperty('action');
		expect(record).not.toHaveProperty('detail');
	});

	it('appends successive records as ordered, separate lines', async () => {
		const log = join(scratch, 'audit.log');
		await appendAndFlush(log, {tool: 'one', outcome: 'allowed'});
		await appendAndFlush(log, {tool: 'two', outcome: 'blocked'});
		await appendAndFlush(log, {tool: 'three', outcome: 'error'});

		const records = readRecords(log);
		expect(records).toHaveLength(3);
		expect(records.map((record) => record.tool)).toEqual(['one', 'two', 'three']);
		expect(records.map((record) => record.outcome)).toEqual(['allowed', 'blocked', 'error']);
	});
});

describe('rotation by rename (never prune)', () => {
	it('shifts the .N chain up and never deletes a rotated file', async () => {
		const log = join(scratch, 'audit.log');
		writeFileSync(log, 'ACTIVE-'.repeat(200), 'utf8');
		writeFileSync(rotatedAuditName(log, 1), 'ONE\n', 'utf8');
		writeFileSync(rotatedAuditName(log, 2), 'TWO\n', 'utf8');
		process.env[AUDIT_MAX_BYTES_ENV] = '1024';

		await appendAndFlush(log, {tool: 'computer', outcome: 'allowed'});

		expect(existsSync(rotatedAuditName(log, 3))).toBe(true);
		expect(readFileSync(rotatedAuditName(log, 3), 'utf8')).toBe('TWO\n');
		expect(readFileSync(rotatedAuditName(log, 2), 'utf8')).toBe('ONE\n');
		expect(readFileSync(rotatedAuditName(log, 1), 'utf8')).toBe('ACTIVE-'.repeat(200));
		const current = readFileSync(log, 'utf8');
		expect(current).not.toContain('ACTIVE-');
		expect(readRecords(log)[0]!.tool).toBe('computer');
	});

	it('does not rotate when the active file plus the line still fits', async () => {
		const log = join(scratch, 'audit.log');
		writeFileSync(log, `${JSON.stringify({ts: 'seed', tool: 'seed', outcome: 'allowed'})}\n`, 'utf8');
		process.env[AUDIT_MAX_BYTES_ENV] = '1024';

		await appendAndFlush(log, {tool: 'computer', outcome: 'allowed'});

		expect(existsSync(rotatedAuditName(log, 1))).toBe(false);
		const records = readRecords(log);
		expect(records).toHaveLength(2);
		expect(records.at(-1)!.tool).toBe('computer');
	});

	it('keeps appending instead of pruning when the rotated chain is full', async () => {
		const log = join(scratch, 'audit.log');
		writeFileSync(log, `${'ACTIVE'.repeat(200)}\n`, 'utf8');
		for (let index = 1; index <= MAX_ROTATED_AUDIT_FILES; index += 1) {
			writeFileSync(rotatedAuditName(log, index), `SLOT${index}`, 'utf8');
		}

		process.env[AUDIT_MAX_BYTES_ENV] = '1024';
		await appendAndFlush(log, {tool: 'computer', outcome: 'allowed'});

		expect(existsSync(rotatedAuditName(log, MAX_ROTATED_AUDIT_FILES))).toBe(true);
		expect(readFileSync(rotatedAuditName(log, 1), 'utf8')).toBe('SLOT1');
		const current = readFileSync(log, 'utf8');
		expect(current).toContain('ACTIVE');
		const lastLine = current.trimEnd().split('\n').at(-1)!;
		expect((JSON.parse(lastLine) as Record<string, unknown>).tool).toBe('computer');
	});
});

describe('required mode — fail closed', () => {
	it('writes synchronously when the path is writable (no flush needed)', () => {
		process.env[AUDIT_MODE_ENV] = 'required';
		const log = join(scratch, 'audit.log');

		appendAuditRecord(log, {tool: 'computer', outcome: 'allowed'});

		expect(readRecords(log)[0]!.tool).toBe('computer');
	});

	it('throws and writes nothing when the path is in a missing directory', () => {
		process.env[AUDIT_MODE_ENV] = 'required';
		const badPath = join(scratch, 'no-such-dir', 'audit.log');

		expect(() => {
			appendAuditRecord(badPath, {tool: 'computer', outcome: 'allowed'});
		}).toThrow(/fail closed/i);
		expect(existsSync(badPath)).toBe(false);
	});

	it('throws when the path is a directory', () => {
		process.env[AUDIT_MODE_ENV] = 'required';

		expect(() => {
			appendAuditRecord(scratch, {tool: 'computer', outcome: 'allowed'});
		}).toThrow(/audit mode is 'required'/);
	});

	it('throws when no path is configured', () => {
		process.env[AUDIT_MODE_ENV] = 'required';

		expect(() => {
			appendAuditRecord(undefined, {tool: 'computer', outcome: 'allowed'});
		}).toThrow(/no audit log path is configured/i);
	});

	it('uses the policy mode when env is unset and lets env override it', async () => {
		const log = join(scratch, 'audit.log');
		expect(() => {
			appendAuditRecord(undefined, {tool: 'computer', outcome: 'allowed'}, 'required');
		}).toThrow(/no audit log path is configured/i);

		process.env[AUDIT_MODE_ENV] = 'best-effort';
		appendAuditRecord(log, {tool: 'computer', outcome: 'allowed'}, 'required');
		await flushAuditLog();
		expect(existsSync(log)).toBe(true);
	});

	it('fails closed for an unrecognised mode value', () => {
		process.env[AUDIT_MODE_ENV] = 'best_effort';

		expect(() => {
			appendAuditRecord(undefined, {tool: 'computer', outcome: 'allowed'});
		}).toThrow(/no audit log path is configured/i);
	});
});

describe('best-effort async queue and flushAuditLog', () => {
	it('queues the write and lands it on flushAuditLog', async () => {
		const log = join(scratch, 'audit.log');

		appendAuditRecord(log, {tool: 'computer', outcome: 'allowed'});
		expect(existsSync(log)).toBe(false);

		await flushAuditLog();
		expect(existsSync(log)).toBe(true);
		expect(readRecords(log)[0]!.tool).toBe('computer');
	});

	it('flushes an empty queue without throwing', async () => {
		await expect(flushAuditLog()).resolves.toBeUndefined();
	});

	it('preserves enqueue order across a single drain', async () => {
		const log = join(scratch, 'audit.log');
		appendAuditRecord(log, {tool: 'one', outcome: 'allowed'});
		appendAuditRecord(log, {tool: 'two', outcome: 'blocked'});
		appendAuditRecord(log, {tool: 'three', outcome: 'error'});

		await flushAuditLog();
		expect(readRecords(log).map((record) => record.tool)).toEqual(['one', 'two', 'three']);
	});

	it('swallows a failed line and still drains later records', async () => {
		const badPath = join(scratch, 'missing-dir', 'audit.log');
		const goodPath = join(scratch, 'good.log');
		appendAuditRecord(badPath, {tool: 'bad', outcome: 'allowed'});
		appendAuditRecord(goodPath, {tool: 'good', outcome: 'allowed'});

		await expect(flushAuditLog()).resolves.toBeUndefined();
		expect(existsSync(goodPath)).toBe(true);
		expect(readRecords(goodPath)[0]!.tool).toBe('good');
	});

	it('treats an unconfigured path as a no-op', async () => {
		appendAuditRecord(undefined, {tool: 'computer', outcome: 'allowed'});
		await expect(flushAuditLog()).resolves.toBeUndefined();
	});
});

describe('env parsing helpers', () => {
	it('parseAuditMode: unset and blank values defer to the policy file', () => {
		expect(parseAuditMode(undefined)).toBeUndefined();
		expect(parseAuditMode('')).toBeUndefined();
		expect(parseAuditMode('   ')).toBeUndefined();
	});

	it('parseAuditMode: canonical values are case/whitespace insensitive', () => {
		expect(parseAuditMode('best-effort')).toBe('best-effort');
		expect(parseAuditMode(' BEST-EFFORT ')).toBe('best-effort');
		expect(parseAuditMode('required')).toBe('required');
		expect(parseAuditMode(' ReQuIrEd ')).toBe('required');
	});

	it('parseAuditMode: any unrecognised value fails closed to required', () => {
		expect(parseAuditMode('nonsense')).toBe('required');
		expect(parseAuditMode('0')).toBe('required');
		expect(parseAuditMode('best_effort')).toBe('required');
	});

	it('parseAuditMaxBytes: default constants and invalid-value fallback', () => {
		expect(DEFAULT_AUDIT_MAX_BYTES).toBe(5 * 1024 * 1024);
		expect(MIN_AUDIT_MAX_BYTES).toBe(1024);
		expect(MAX_AUDIT_MAX_BYTES).toBe(1024 * 1024 * 1024);
		expect(parseAuditMaxBytes(undefined)).toBe(DEFAULT_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('')).toBe(DEFAULT_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('   ')).toBe(DEFAULT_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('garbage')).toBe(DEFAULT_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('0')).toBe(DEFAULT_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('-5')).toBe(DEFAULT_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('Infinity')).toBe(DEFAULT_AUDIT_MAX_BYTES);
	});

	it('parseAuditMaxBytes: floors and clamps to [1 KiB, 1 GiB]', () => {
		expect(parseAuditMaxBytes('1024')).toBe(MIN_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('500')).toBe(MIN_AUDIT_MAX_BYTES);
		expect(parseAuditMaxBytes('1500.9')).toBe(1500);
		expect(parseAuditMaxBytes(String(MAX_AUDIT_MAX_BYTES * 2))).toBe(MAX_AUDIT_MAX_BYTES);
	});

	it('rotatedAuditName appends the slot index', () => {
		expect(rotatedAuditName(join(scratch, 'audit.log'), 3)).toBe(join(scratch, 'audit.log.3'));
	});
});

describe('detail redaction and cap', () => {
	it('redacts secrets and strips invisible characters from detail', async () => {
		const log = join(scratch, 'audit.log');
		await appendAndFlush(log, {
			tool: 'computer', outcome: 'blocked', detail: 'password: hunter2secret\u202E\u200B',
		});

		const raw = readFileSync(log, 'utf8');
		expect(raw).not.toContain('hunter2secret');
		expect(raw).not.toContain('\u202E');
		const detail = readRecords(log)[0]!.detail as string;
		expect(detail).toBe('password: [redacted]');
	});

	it('caps long detail at 500 code points with a trailing ellipsis', async () => {
		const log = join(scratch, 'audit.log');
		await appendAndFlush(log, {tool: 'computer', outcome: 'allowed', detail: 'a'.repeat(700)});

		const detail = readRecords(log)[0]!.detail as string;
		expect([...detail]).toHaveLength(501);
		expect(detail.endsWith('…')).toBe(true);
		expect(detail.slice(0, 500)).toBe('a'.repeat(500));
	});

	it('leaves detail exactly at the cap untouched', async () => {
		const log = join(scratch, 'audit.log');
		await appendAndFlush(log, {tool: 'computer', outcome: 'allowed', detail: 'b'.repeat(500)});

		expect(readRecords(log)[0]!.detail).toBe('b'.repeat(500));
	});
});
