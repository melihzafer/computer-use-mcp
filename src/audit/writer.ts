/**
 * Append-only JSONL audit writer (M6 / WS6.3).
 *
 * One process-wide queue feeding one JSONL file (the effective policy's
 * `auditLog` — `COMPUTER_USE_AUDIT_LOG` or the policy file's `auditLog`).
 * Records are `{ts, tool, action?, outcome, detail?}` — no argument
 * payloads, no secrets (the `detail` string is redacted and capped
 * defensively, because some call sites echo window titles or paths).
 *
 * Behaviour:
 *
 * - **`best-effort` (default)** — records enter an async queue drained by
 *   a single background chain; a write failure is swallowed and the
 *   action proceeds (v1 parity, `AuditMode` in core/types.ts). The write
 *   lands by the next microtask tick; `flushAuditLog()` awaits it.
 * - **`required`** — fail closed: each record is written synchronously
 *   before `auditLog` returns, and an unwritable log (missing directory,
 *   permission error, no path configured at all) THROWS, refusing the
 *   action being audited. Nothing is ever queued, so nothing can be
 *   silently dropped.
 * - **Rotation by rename, never prune.** When the active file plus the
 *   next line would exceed the size cap, the file rotates
 *   `audit.log → audit.log.1`, shifting `.N → .N+1` from the highest
 *   existing slot down. No file is ever deleted or truncated; when the
 *   rotated chain reaches {@link MAX_ROTATED_AUDIT_FILES}, rotation is
 *   skipped and appending continues (preserving data wins over the soft
 *   size cap).
 *
 * Configuration (read live, per call — no cache to invalidate):
 * - `COMPUTER_USE_AUDIT_MODE` — `best-effort` | `required`. An
 *   unrecognised non-empty value fails CLOSED to `required` (the repo's
 *   restrict-flag convention). When unset, the policy file's `auditMode`
 *   applies, then the `best-effort` default. The env var is the operator's
 *   explicit override: it wins over the policy file, because an explicit
 *   file-side `best-effort` cannot be distinguished from the default.
 * - `COMPUTER_USE_AUDIT_MAX_BYTES` — rotation threshold in bytes
 *   (default 5 MiB, clamped to [1 KiB, 1 GiB]; an invalid value falls
 *   back to the default — a broken size knob must not brick rotation).
 *
 * The audit log path is on the `file_system` write denylist
 * (fs.helpers), so the model cannot forge audit records; the rotated
 * `.N` siblings are denied alongside it.
 */
import {
	appendFileSync, existsSync, renameSync, statSync,
} from 'node:fs';
import {appendFile} from 'node:fs/promises';
import {redactSecrets} from '../safety/redact.js';
import {stripUntrustedInvisibles} from '../safety/untrusted.js';
import type {AuditMode} from '../core/types.js';

/** One audit record; structurally identical to guard's `GuardEvent`. */
export type AuditRecord = {
	tool: string;
	action?: string | undefined;
	outcome: 'allowed' | 'blocked' | 'error';
	detail?: string | undefined;
};

/** Env var selecting the audit failure behaviour (`best-effort` | `required`). */
export const AUDIT_MODE_ENV = 'COMPUTER_USE_AUDIT_MODE';

/** Env var selecting the rotation threshold in bytes. */
export const AUDIT_MAX_BYTES_ENV = 'COMPUTER_USE_AUDIT_MAX_BYTES';

/** Default rotation threshold: 5 MiB. */
export const DEFAULT_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

/** Floor for the rotation threshold — avoids per-record rotation thrash. */
export const MIN_AUDIT_MAX_BYTES = 1024;

/** Ceiling for the rotation threshold. */
export const MAX_AUDIT_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * How many rotated slots the rename chain may occupy. The chain is never
 * pruned, so hitting the cap means "keep appending" (see the module doc).
 */
export const MAX_ROTATED_AUDIT_FILES = 1000;

/** Defensive cap for the `detail` string, in code points. */
const MAX_DETAIL_LENGTH = 500;

// ─── Configuration parsing ─────────────────────────────────────────────────────

/**
 * Parse `COMPUTER_USE_AUDIT_MODE`.
 * - `best-effort` / `required` → that mode.
 * - unset / blank → `undefined` (the policy file's `auditMode` applies).
 * - any other value → `required`: an unrecognised value on a restrict
 *   knob fails closed (the repo's strict-parser convention).
 */
export function parseAuditMode(raw: string | undefined): AuditMode | undefined {
	if (raw === undefined) {
		return undefined;
	}

	const value = raw.trim().toLowerCase();
	if (value === '') {
		return undefined;
	}

	if (value === 'best-effort') {
		return 'best-effort';
	}

	if (value === 'required') {
		return 'required';
	}

	return 'required';
}

/**
 * Parse `COMPUTER_USE_AUDIT_MAX_BYTES` into a usable threshold: invalid,
 * blank, non-finite or non-positive values fall back to the default
 * (5 MiB); valid values are clamped to [1 KiB, 1 GiB].
 */
export function parseAuditMaxBytes(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === '') {
		return DEFAULT_AUDIT_MAX_BYTES;
	}

	const parsed = Number(raw.trim());
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_AUDIT_MAX_BYTES;
	}

	return Math.min(Math.max(Math.floor(parsed), MIN_AUDIT_MAX_BYTES), MAX_AUDIT_MAX_BYTES);
}

// ─── Record serialisation ──────────────────────────────────────────────────────

/** Short, non-leaking description of a filesystem failure for error text. */
function describeFsFailure(err: unknown): string {
	if (err instanceof Error) {
		const {code} = err as NodeJS.ErrnoException;
		return code !== undefined ? `${code}: ${err.message}` : err.message;
	}

	return String(err);
}

/**
 * Serialise one record as a JSONL line: `ts` first, then the record's
 * own fields. `detail` is the only caller-supplied free-text field, so it
 * is redacted (no secrets in the audit log) and capped; invisible
 * characters are stripped so a spoofed window title cannot bidi-confuse
 * a human reading the log. Keys with no value are omitted, matching the
 * v1 wire shape byte-for-byte for the records v1 already wrote.
 */
function serializeRecord(record: AuditRecord): string {
	const detail = record.detail === undefined
		? undefined
		: (() => {
			const clean = stripUntrustedInvisibles(redactSecrets(record.detail));
			return clean.length <= MAX_DETAIL_LENGTH ? clean : `${[...clean].slice(0, MAX_DETAIL_LENGTH).join('')}…`;
		})();
	return `${JSON.stringify({
		ts: new Date().toISOString(),
		tool: record.tool,
		...(record.action !== undefined ? {action: record.action} : {}),
		outcome: record.outcome,
		...(detail !== undefined ? {detail} : {}),
	})}\n`;
}

// ─── Rotation (rename-only, never prune) ──────────────────────────────────────

/** Rotated sibling of `path`: `audit.log` → `audit.log.1`. */
export function rotatedAuditName(path: string, index: number): string {
	return `${path}.${index}`;
}

/**
 * Rotate `path` by rename when the active file plus the incoming line
 * would exceed `maxBytes`: shift the existing `.N` chain up from the
 * highest slot, then rename the active file to `.1`. Destinations are
 * always vacant (we shift from the top down), so the rename never
 * overwrites anything. Metadata-only, synchronous by design — rotation
 * is rare and the stat/rename cost is microseconds; the expensive part
 * (appending data) stays async in the queued path.
 *
 * Never deletes, never truncates. When the chain is full
 * ({@link MAX_ROTATED_AUDIT_FILES} existing siblings) rotation is
 * skipped and the caller keeps appending — data preservation wins over
 * the soft size cap. Stat failures mean "no active file yet" (or an
 * unreadable path): nothing to rotate, the append reports the real error.
 */
function rotateIfNeeded(path: string, maxBytes: number, lineBytes: number): void {
	let size: number;
	try {
		const stats = statSync(path);
		if (!stats.isFile()) {
			return;
		}

		size = stats.size;
	} catch {
		return;
	}

	if (size + lineBytes <= maxBytes) {
		return;
	}

	let highest = 0;
	while (highest < MAX_ROTATED_AUDIT_FILES && existsSync(rotatedAuditName(path, highest + 1))) {
		highest += 1;
	}

	if (highest >= MAX_ROTATED_AUDIT_FILES) {
		return;
	}

	for (let index = highest; index >= 1; index -= 1) {
		renameSync(rotatedAuditName(path, index), rotatedAuditName(path, index + 1));
	}

	renameSync(path, rotatedAuditName(path, 1));
}

// ─── Best-effort async queue ──────────────────────────────────────────────────

/** One queued JSONL line with the config snapshot it was enqueued under. */
type QueuedLine = {
	path: string;
	maxBytes: number;
	line: string;
};

const queue: QueuedLine[] = [];
let drainScheduled = false;
let drainChain: Promise<void> = Promise.resolve();

/** Enqueue one line and make sure exactly one drain is scheduled. */
function enqueueRecord(entry: QueuedLine): void {
	queue.push(entry);
	if (!drainScheduled) {
		drainScheduled = true;
		drainChain = drainChain.then(drainQueue);
	}
}

/**
 * Drain the queue serially, preserving order. Never rejects: in
 * best-effort mode a failed line is dropped and the drain moves on (v1
 * parity — the action proceeds, the audit write failure is swallowed).
 */
async function drainQueue(): Promise<void> {
	try {
		while (queue.length > 0) {
			const next = queue.shift()!;
			try {
				rotateIfNeeded(next.path, next.maxBytes, Buffer.byteLength(next.line));
				// eslint-disable-next-line no-await-in-loop
				await appendFile(next.path, next.line);
			} catch {
				// En iyi çaba: tek satır düşer, kuyruk ve aksiyon devam eder.
			}
		}
	} catch {
		// Savunma: drain asla reject etmemeli (chain'de unhandled rejection olmasın).
	} finally {
		drainScheduled = false;
	}
}

/**
 * Await every audit write queued so far (best-effort mode). Required-mode
 * writes are synchronous and never queued, so this concerns only the
 * async path; safe to call any time.
 */
export async function flushAuditLog(): Promise<void> {
	if (!drainScheduled && queue.length === 0) {
		return;
	}

	if (!drainScheduled) {
		drainScheduled = true;
		drainChain = drainChain.then(drainQueue);
	}

	await drainChain;
}

// ─── Required-mode fail-closed writes ──────────────────────────────────────────

/** Fail-closed copy for "required but no path configured". */
const REQUIRED_NO_PATH_MESSAGE
	= 'Audit failure: the audit mode is \'required\' but no audit log path is configured '
		+ '(COMPUTER_USE_AUDIT_LOG or the policy file\'s auditLog). The action is refused — fail closed. '
		+ 'Configure an audit log path, or set COMPUTER_USE_AUDIT_MODE=best-effort, then retry.';

/**
 * Write synchronously in required mode. Any failure (missing directory,
 * permissions, path is a directory, disk full) throws an LLM-friendly
 * error so the call site — a tool handler or the guard — refuses the
 * action being audited. The record is never silently dropped: it either
 * landed or the action stops.
 */
function writeRequired(path: string, maxBytes: number, line: string): void {
	try {
		rotateIfNeeded(path, maxBytes, Buffer.byteLength(line));
		appendFileSync(path, line);
	} catch (err) {
		throw new Error('Audit failure: the audit mode is \'required\' and the audit log could not be written '
			+ `(${describeFsFailure(err)}): ${path}. The action is refused — fail closed. `
			+ 'Fix the log path or permissions (COMPUTER_USE_AUDIT_LOG), or set COMPUTER_USE_AUDIT_MODE=best-effort, then retry.');
	}
}

// ─── Public entry ──────────────────────────────────────────────────────────────

/**
 * Append one audit record to the JSONL log at `path`.
 *
 * - `required` mode (env override, or the policy file's `auditMode` when
 *   the env var is unset): synchronous write; THROWS on any failure and
 *   when no path is configured at all — fail closed, nothing dropped.
 * - `best-effort` mode: enqueues for the async drain; errors are
 *   swallowed (v1 parity); no path configured → no-op.
 *
 * `path` may be `undefined` (no audit log configured): a no-op in
 * best-effort, a refusal in required mode.
 *
 * The guard's `auditLog(event)` is a thin delegate over this function;
 * call sites keep their v1 signatures.
 */
export function appendAuditRecord(path: string | undefined, record: AuditRecord, policyAuditMode?: AuditMode): void {
	const mode = parseAuditMode(process.env[AUDIT_MODE_ENV]) ?? policyAuditMode ?? 'best-effort';
	const line = serializeRecord(record);

	if (mode === 'required') {
		if (path === undefined) {
			throw new Error(REQUIRED_NO_PATH_MESSAGE);
		}

		writeRequired(path, parseAuditMaxBytes(process.env[AUDIT_MAX_BYTES_ENV]), line);
		return;
	}

	if (path === undefined) {
		return;
	}

	enqueueRecord({
		path,
		maxBytes: parseAuditMaxBytes(process.env[AUDIT_MAX_BYTES_ENV]),
		line,
	});
}
