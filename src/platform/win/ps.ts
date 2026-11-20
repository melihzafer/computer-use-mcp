import {execFile} from 'node:child_process';
import type {ExecFileException, ExecFileOptionsWithStringEncoding} from 'node:child_process';

/**
 * Safe PowerShell runner for Windows (WS1.1).
 *
 * Contract:
 * - Callers pass a fully STATIC script. Dynamic values are never interpolated
 *   into the script text; they travel as JSON in the {@link PS_ARGS_ENV_VAR}
 *   environment variable (base64-encoded UTF-8) and are decoded by the script
 *   itself. Typographic quotes (U+2018/U+2019) and other hostile payloads
 *   therefore cannot break out of PowerShell string literals.
 * - The script writes its result to stdout as JSON framed by
 *   {@link PS_JSON_BEGIN} / {@link PS_JSON_END} sentinels. Only text strictly
 *   between the sentinels is parsed as the payload.
 * - stdout/stderr are decoded as UTF-8. stderr is attached to failures as a
 *   diagnostic and is never treated as payload.
 */

/** Begin sentinel of the JSON frame a script must write to stdout. */
export const PS_JSON_BEGIN = '<<CU_PS_JSON_BEGIN_V1>>';

/** End sentinel of the JSON frame a script must write to stdout. */
export const PS_JSON_END = '<<CU_PS_JSON_END_V1>>';

/** Environment variable carrying the args as base64(UTF-8(JSON array)). */
export const PS_ARGS_ENV_VAR = 'CU_ARGS';

/** Typed failure categories for {@link PowerShellError}. */
export type PowerShellErrorKind =
	| 'invalid-args'
	| 'spawn'
	| 'timeout'
	| 'nonzero-exit'
	| 'missing-sentinel'
	| 'duplicated-sentinel'
	| 'invalid-json';

/** Error raised for every failure mode of {@link runPowerShellJson}. */
export class PowerShellError extends Error {
	readonly kind: PowerShellErrorKind;
	readonly stderr?: string;
	readonly exitCode?: number;

	constructor(
		kind: PowerShellErrorKind,
		message: string,
		details: {stderr?: string; exitCode?: number} = {},
	) {
		super(message);
		this.name = 'PowerShellError';
		this.kind = kind;
		if (details.stderr !== undefined) {
			this.stderr = details.stderr;
		}

		if (details.exitCode !== undefined) {
			this.exitCode = details.exitCode;
		}
	}
}

/** Options for {@link runPowerShellJson}. */
export type PowerShellRunOptions = {
	/** execFile timeout in milliseconds (default: 10_000). */
	timeout?: number;
	/** execFile maxBuffer in bytes (default: 8 MiB). */
	maxBuffer?: number;
	/**
	 * Extra environment variables merged over process.env.
	 * {@link PS_ARGS_ENV_VAR} is always overwritten by the runner.
	 */
	env?: NodeJS.ProcessEnv;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;
const SNIPPET_LIMIT = 300;

/**
 * Base64(UTF-16LE) encoding expected by `powershell.exe -EncodedCommand`.
 * Passing the script this way sidesteps all command-line quoting pitfalls.
 */
export function encodePowerShellCommand(script: string): string {
	return Buffer.from(script, 'utf16le').toString('base64');
}

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let index = haystack.indexOf(needle);
	while (index !== -1) {
		count += 1;
		index = haystack.indexOf(needle, index + needle.length);
	}

	return count;
}

function snippet(text: string): string {
	const collapsed = text.trim().replace(/\s+/g, ' ');
	return collapsed.length > SNIPPET_LIMIT
		? `${collapsed.slice(0, SNIPPET_LIMIT)}…`
		: collapsed;
}

function stderrSuffix(stderr: string): string {
	const trimmed = stderr.trim();
	return trimmed === '' ? '' : ` stderr: ${snippet(trimmed)}`;
}

/**
 * Extracts the payload strictly between the sentinel frame.
 * Throws a typed {@link PowerShellError} when the frame is absent,
 * duplicated, or out of order.
 */
function extractSentinelPayload(stdout: string): string {
	const beginCount = countOccurrences(stdout, PS_JSON_BEGIN);
	const endCount = countOccurrences(stdout, PS_JSON_END);

	if (beginCount === 0 || endCount === 0) {
		throw new PowerShellError(
			'missing-sentinel',
			`PowerShell output is missing JSON sentinels (begin=${beginCount}, end=${endCount}). Output: ${snippet(stdout)}`,
		);
	}

	if (beginCount > 1 || endCount > 1) {
		throw new PowerShellError(
			'duplicated-sentinel',
			`PowerShell output has duplicated JSON sentinels (begin=${beginCount}, end=${endCount}). Output: ${snippet(stdout)}`,
		);
	}

	const beginIndex = stdout.indexOf(PS_JSON_BEGIN);
	const endIndex = stdout.indexOf(PS_JSON_END);
	if (endIndex < beginIndex) {
		throw new PowerShellError(
			'missing-sentinel',
			`PowerShell output has JSON sentinels out of order; no complete BEGIN..END frame. Output: ${snippet(stdout)}`,
		);
	}

	return stdout.slice(beginIndex + PS_JSON_BEGIN.length, endIndex).trim();
}

type ExecOutcome = {
	error: ExecFileException | null;
	stdout: string;
	stderr: string;
};

/**
 * Runs a static PowerShell script and resolves with the JSON it framed with
 * {@link PS_JSON_BEGIN} / {@link PS_JSON_END}.
 *
 * Dynamic values must be passed via `args`; they arrive base64(UTF-8 JSON)
 * in the {@link PS_ARGS_ENV_VAR} env var and must never be interpolated into
 * `script`. A typical script decodes them like this:
 *
 * ```powershell
 * [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
 * $cuArgs = @()
 * if ($env:CU_ARGS) {
 *     $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
 *     $cuArgs = @($parsed)
 * }
 * Write-Output '<<CU_PS_JSON_BEGIN_V1>>'
 * Write-Output (ConvertTo-Json @{ value = $cuArgs[0] } -Depth 5 -Compress)
 * Write-Output '<<CU_PS_JSON_END_V1>>'
 * ```
 *
 * Note the two-step decode: `ConvertFrom-Json` emits a parsed JSON array as a
 * single pipeline item, so `@(... | ConvertFrom-Json)` would yield the array
 * itself at index 0 on Windows PowerShell 5.1. Assign first, then wrap the
 * variable with `@()`.
 */
export async function runPowerShellJson<T = unknown>(
	script: string,
	args?: readonly unknown[],
	options: PowerShellRunOptions = {},
): Promise<T> {
	let argsJson: string;
	try {
		argsJson = JSON.stringify(args ?? []);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		throw new PowerShellError('invalid-args', `PowerShell args must be JSON-serializable: ${message}`);
	}

	const argv = [
		'-NoProfile',
		'-NonInteractive',
		'-EncodedCommand',
		encodePowerShellCommand(script),
	];

	const env: NodeJS.ProcessEnv = {...process.env, ...(options.env ?? {})};
	env[PS_ARGS_ENV_VAR] = Buffer.from(argsJson, 'utf8').toString('base64');

	const timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
	const execOptions: ExecFileOptionsWithStringEncoding = {
		encoding: 'utf8',
		timeout: timeoutMs,
		maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
		windowsHide: true,
		env,
	};

	const {error, stdout, stderr} = await new Promise<ExecOutcome>((resolve) => {
		execFile('powershell.exe', argv, execOptions, (execError, stdout, stderr) => {
			resolve({error: execError, stdout, stderr});
		});
	});

	const trimmedStderr = stderr.trim();
	const failureDetails: {stderr?: string} = {};
	if (trimmedStderr !== '') {
		failureDetails.stderr = trimmedStderr;
	}

	if (error !== null) {
		if (error.killed === true && error.signal === 'SIGTERM') {
			throw new PowerShellError(
				'timeout',
				`PowerShell did not finish within ${timeoutMs} ms (process killed).${stderrSuffix(stderr)}`,
				failureDetails,
			);
		}

		if (typeof error.code === 'number' && error.code !== 0) {
			throw new PowerShellError(
				'nonzero-exit',
				`PowerShell exited with code ${error.code}.${stderrSuffix(stderr)}`,
				{...failureDetails, exitCode: error.code},
			);
		}

		throw new PowerShellError(
			'spawn',
			`Failed to run powershell.exe: ${error.message}.${stderrSuffix(stderr)}`,
			failureDetails,
		);
	}

	const payloadText = extractSentinelPayload(stdout);
	try {
		return JSON.parse(payloadText) as T;
	} catch {
		throw new PowerShellError(
			'invalid-json',
			`PowerShell JSON payload is invalid: ${snippet(payloadText)}${stderrSuffix(stderr)}`,
			failureDetails,
		);
	}
}
