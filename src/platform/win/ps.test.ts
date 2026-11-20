import {
	describe, beforeEach, expect, it, vi,
} from 'vitest';
import type {ExecFileOptionsWithStringEncoding} from 'node:child_process';
import type * as NodeChildProcess from 'node:child_process';

const {execFileMock} = vi.hoisted(() => ({execFileMock: vi.fn()}));

vi.mock('node:child_process', () => ({
	execFile: execFileMock,
}));

import {
	PS_ARGS_ENV_VAR,
	PS_JSON_BEGIN,
	PS_JSON_END,
	PowerShellError,
	type PowerShellErrorKind,
	encodePowerShellCommand,
	runPowerShellJson,
} from './ps.js';

type ExecCallback = (error: unknown, stdout: string, stderr: string) => void;
type ExecCall = [string, string[], Record<string, unknown>, ExecCallback];

type MockResult = {
	stdout?: string;
	stderr?: string;
	error?: unknown;
};

function lastCall(): ExecCall {
	const call = execFileMock.mock.calls.at(-1);
	if (!call) {
		throw new Error('execFile was never called');
	}

	return call as unknown as ExecCall;
}

function mockExec(result: MockResult): void {
	execFileMock.mockImplementation((
		_file: string,
		_argv: string[],
		_opts: Record<string, unknown>,
		cb: ExecCallback,
	) => {
		cb(result.error ?? null, result.stdout ?? '', result.stderr ?? '');
	});
}

/** Stand-in for a caller's static script (mirrors the documented contract). */
const STATIC_SCRIPT = [
	'[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
	'$cuArgs = @()',
	'if ($env:CU_ARGS) {',
	'	$parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json',
	'\t$cuArgs = @($parsed)',
	'}',
	`Write-Output '${PS_JSON_BEGIN}'`,
	'Write-Output (ConvertTo-Json @{ ok = $true; received = $cuArgs } -Depth 5 -Compress)',
	`Write-Output '${PS_JSON_END}'`,
].join('\r\n');

/** Values that would break out of a naively quoted PowerShell literal. */
const TRICKY_ARG = {
	typographic: '‘left’right‘',
	turkish: 'ğüşiöç ĞÜŞİÖÇ İstanbul 42',
	emoji: '🚀🇹🇷💻',
	psBreakout: '\'; Write-Output \'pwned\'; $x = \'',
	backticks: 'a`b`c',
};

function frame(json: unknown): string {
	return `${PS_JSON_BEGIN}\r\n${JSON.stringify(json)}\r\n${PS_JSON_END}\r\n`;
}

async function expectRejection(
	kind: PowerShellErrorKind,
	run: () => Promise<unknown>,
): Promise<PowerShellError> {
	const error = await run().then(
		() => {
			throw new Error('expected runPowerShellJson to reject');
		},
		(err: unknown) => err,
	);
	expect(error).toBeInstanceOf(PowerShellError);
	const psError = error as PowerShellError;
	expect(psError.kind).toBe(kind);
	return psError;
}

beforeEach(() => {
	execFileMock.mockReset();
});

describe('encodePowerShellCommand', () => {
	it('encodes UTF-16LE base64 (known vectors)', () => {
		expect(encodePowerShellCommand('A')).toBe('QQA=');
		expect(encodePowerShellCommand('AB')).toBe('QQBCAA==');
	});

	it('round-trips scripts containing typographic quotes, Turkish chars and emoji', () => {
		const script = [
			STATIC_SCRIPT,
			'# ‘x’ — güşiöç 🚀',
			'Write-Output \'quote‘break’\'',
		].join('\r\n');
		const decoded = Buffer.from(encodePowerShellCommand(script), 'base64').toString('utf16le');
		expect(decoded).toBe(script);
	});
});

describe('runPowerShellJson invocation', () => {
	it('spawns powershell.exe with exact flags and the encoded script', async () => {
		mockExec({stdout: frame({ok: true})});
		await runPowerShellJson(STATIC_SCRIPT, [TRICKY_ARG]);

		expect(execFileMock).toHaveBeenCalledTimes(1);
		const [file, argv] = lastCall();
		expect(file).toBe('powershell.exe');
		expect(argv).toEqual([
			'-NoProfile',
			'-NonInteractive',
			'-EncodedCommand',
			encodePowerShellCommand(STATIC_SCRIPT),
		]);
	});

	it('uses utf8 encoding, windowsHide, and default timeout/maxBuffer', async () => {
		mockExec({stdout: frame({ok: true})});
		await runPowerShellJson(STATIC_SCRIPT);

		const [, , options] = lastCall();
		expect(options.encoding).toBe('utf8');
		expect(options.windowsHide).toBe(true);
		expect(options.timeout).toBe(10_000);
		expect(options.maxBuffer).toBe(8 * 1024 * 1024);
	});

	it('honors custom timeout, maxBuffer and env options', async () => {
		mockExec({stdout: frame({ok: true})});
		await runPowerShellJson(STATIC_SCRIPT, [], {
			timeout: 1234,
			maxBuffer: 4096,
			env: {CU_TEST_MARKER: 'yes'},
		});

		const [, , options] = lastCall();
		expect(options.timeout).toBe(1234);
		expect(options.maxBuffer).toBe(4096);
		const env = options.env as Record<string, string | undefined>;
		expect(env.CU_TEST_MARKER).toBe('yes');
	});

	it('merges caller env over process.env and always owns CU_ARGS', async () => {
		mockExec({stdout: frame({ok: true})});
		await runPowerShellJson(STATIC_SCRIPT, [], {
			env: {[PS_ARGS_ENV_VAR]: 'attacker-controlled'},
		});

		const [, , options] = lastCall();
		const env = options.env as Record<string, string | undefined>;
		expect(env.PATH).toBe(process.env.PATH);
		const argsJson = Buffer.from(env[PS_ARGS_ENV_VAR] ?? '', 'base64').toString('utf8');
		expect(argsJson).toBe('[]');
	});
});

describe('CU_ARGS data channel', () => {
	it('passes args as base64(UTF-8 JSON) without touching the script text', async () => {
		mockExec({stdout: frame({ok: true})});
		await runPowerShellJson(STATIC_SCRIPT, [TRICKY_ARG]);

		const [file, argv, options] = lastCall();
		const env = options.env as Record<string, string | undefined>;
		const argsJson = Buffer.from(env[PS_ARGS_ENV_VAR] ?? '', 'base64').toString('utf8');
		expect(JSON.parse(argsJson)).toEqual([TRICKY_ARG]);

		// The script channel must be byte-identical to the static script:
		// no interpolation of args, no quoting, no escaping.
		const encodedScript = argv[3] ?? '';
		const decodedScript = Buffer.from(encodedScript, 'base64').toString('utf16le');
		expect(decodedScript).toBe(STATIC_SCRIPT);
		for (const hostile of [
			TRICKY_ARG.typographic,
			TRICKY_ARG.turkish,
			TRICKY_ARG.emoji,
			TRICKY_ARG.psBreakout,
		]) {
			expect(decodedScript).not.toContain(hostile);
		}

		expect(file).toBe('powershell.exe');
	});

	it('defaults to an empty args array', async () => {
		mockExec({stdout: frame({ok: true})});
		await runPowerShellJson(STATIC_SCRIPT);

		const [, , options] = lastCall();
		const env = options.env as Record<string, string | undefined>;
		expect(Buffer.from(env[PS_ARGS_ENV_VAR] ?? '', 'base64').toString('utf8')).toBe('[]');
	});

	it('fails with invalid-args for non-JSON-serializable values without spawning', async () => {
		const error = await expectRejection('invalid-args', async () => runPowerShellJson(STATIC_SCRIPT, [BigInt(7)]));
		expect(error.message).toContain('JSON-serializable');
		expect(execFileMock).not.toHaveBeenCalled();
	});
});

describe('sentinel extraction', () => {
	it('parses JSON strictly between the sentinels', async () => {
		mockExec({stdout: frame({ok: true, nested: {list: [1, 2, 3]}})});
		await expect(runPowerShellJson(STATIC_SCRIPT)).resolves.toEqual({ok: true, nested: {list: [1, 2, 3]}});
	});

	it('ignores output before and after the sentinel frame', async () => {
		const stdout = `banner noise\r\n${frame({ok: true})}trailing output\r\nmore junk`;
		mockExec({stdout});
		await expect(runPowerShellJson(STATIC_SCRIPT)).resolves.toEqual({ok: true});
	});

	it('never treats stderr as payload', async () => {
		const stdout = frame({source: 'stdout'});
		const stderr = `${frame({source: 'stderr'})}PowerShell warned something`;
		mockExec({stdout, stderr});
		const result = await runPowerShellJson<{source: string}>(STATIC_SCRIPT);
		expect(result.source).toBe('stdout');
	});

	it('fails with missing-sentinel when the begin marker is absent', async () => {
		mockExec({stdout: `noise\r\n${JSON.stringify({ok: true})}\r\n${PS_JSON_END}\r\n`});
		const error = await expectRejection('missing-sentinel', async () => runPowerShellJson(STATIC_SCRIPT));
		expect(error.stderr).toBeUndefined();
	});

	it('fails with missing-sentinel when the end marker is absent', async () => {
		mockExec({stdout: `${PS_JSON_BEGIN}\r\n${JSON.stringify({ok: true})}`});
		await expectRejection('missing-sentinel', async () => runPowerShellJson(STATIC_SCRIPT));
	});

	it('fails with missing-sentinel when sentinels are out of order', async () => {
		mockExec({stdout: `${PS_JSON_END}\r\n${JSON.stringify({ok: true})}\r\n${PS_JSON_BEGIN}`});
		await expectRejection('missing-sentinel', async () => runPowerShellJson(STATIC_SCRIPT));
	});

	it('fails with duplicated-sentinel when the begin marker repeats', async () => {
		mockExec({stdout: `${PS_JSON_BEGIN}${frame({ok: true})}`});
		await expectRejection('duplicated-sentinel', async () => runPowerShellJson(STATIC_SCRIPT));
	});

	it('fails with duplicated-sentinel when the end marker repeats', async () => {
		mockExec({stdout: `${frame({ok: true})}${PS_JSON_END}`});
		await expectRejection('duplicated-sentinel', async () => runPowerShellJson(STATIC_SCRIPT));
	});

	it('fails with invalid-json on a non-JSON payload between sentinels', async () => {
		mockExec({stdout: `${PS_JSON_BEGIN}\r\nthis is { not json\r\n${PS_JSON_END}`});
		const error = await expectRejection('invalid-json', async () => runPowerShellJson(STATIC_SCRIPT));
		expect(error.message).toContain('this is { not json');
	});

	it('fails with invalid-json on an empty frame', async () => {
		mockExec({stdout: `${PS_JSON_BEGIN}${PS_JSON_END}`});
		await expectRejection('invalid-json', async () => runPowerShellJson(STATIC_SCRIPT));
	});
});

describe('process failure classification', () => {
	it('fails with nonzero-exit and surfaces exit code and stderr', async () => {
		const execError = Object.assign(new Error('Command failed: powershell.exe'), {
			code: 1,
			killed: false,
			signal: null,
		});
		mockExec({stdout: frame({ok: true}), stderr: 'Kaboom', error: execError});

		const error = await expectRejection('nonzero-exit', async () => runPowerShellJson(STATIC_SCRIPT));
		expect(error.exitCode).toBe(1);
		expect(error.stderr).toBe('Kaboom');
		expect(error.message).toContain('code 1');
		expect(error.message).toContain('Kaboom');
	});

	it('does not salvage framed output on non-zero exit', async () => {
		const execError = Object.assign(new Error('Command failed: powershell.exe'), {code: 1, killed: false});
		mockExec({stdout: frame({ok: true}), error: execError});
		await expectRejection('nonzero-exit', async () => runPowerShellJson(STATIC_SCRIPT));
	});

	it('fails with timeout when the process is killed by SIGTERM', async () => {
		const execError = Object.assign(new Error('Command timed out'), {
			code: null,
			killed: true,
			signal: 'SIGTERM',
		});
		mockExec({stderr: 'too slow', error: execError});

		const error = await expectRejection('timeout', async () => runPowerShellJson(STATIC_SCRIPT, [], {timeout: 77}));
		expect(error.message).toContain('77 ms');
		expect(error.stderr).toBe('too slow');
	});

	it('fails with spawn for a missing powershell.exe', async () => {
		const execError = Object.assign(new Error('spawn powershell.exe ENOENT'), {code: 'ENOENT', killed: false});
		mockExec({error: execError});

		const error = await expectRejection('spawn', async () => runPowerShellJson(STATIC_SCRIPT));
		expect(error.message).toContain('ENOENT');
	});
});

// Windows-gated integration: only runs when explicitly enabled because it
// spawns a real powershell.exe process.
describe.skipIf(!(process.platform === 'win32' && process.env.CU_INTEGRATION === '1'))(
	'runPowerShellJson integration (real powershell.exe)',
	() => {
		// The unit tests above run against the mocked child_process; delegate to
		// the real one for these end-to-end checks. This must run as beforeEach
		// because the file-level beforeEach resets the mock implementation.
		beforeEach(async () => {
			const actual = await vi.importActual<typeof NodeChildProcess>('node:child_process');
			execFileMock.mockImplementation((
				file: string,
				args: string[],
				options: ExecFileOptionsWithStringEncoding,
				callback: ExecCallback,
			) => actual.execFile(file, args, options, callback));
		});

		it('round-trips a static Write-Output script with a UTF-8 payload', {timeout: 30_000}, async () => {
			// U+2018/U+2019 are quote aliases for the PowerShell tokenizer (they
			// close single-quoted literals!), so a static script builds them via
			// [char] instead of embedding them in a literal.
			const script = [
				'[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
				`Write-Output '${PS_JSON_BEGIN}'`,
				'Write-Output (ConvertTo-Json @{'
				+ ' ok = $true; tr = \'ğüşiöç İstanbul\'; emoji = \'🚀\';'
				+ ' quote = ([string][char]0x2018) + \'x\' + ([string][char]0x2019)'
				+ ' } -Compress)',
				`Write-Output '${PS_JSON_END}'`,
			].join('\r\n');

			const result = await runPowerShellJson<{ok: boolean; tr: string; emoji: string; quote: string}>(script);
			expect(result.ok).toBe(true);
			expect(result.tr).toBe('ğüşiöç İstanbul');
			expect(result.emoji).toBe('🚀');
			expect(result.quote).toBe('‘x’');
		});

		it('echoes CU_ARGS back through ConvertFrom-Json/ConvertTo-Json', {timeout: 30_000}, async () => {
			const script = [
				'[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
				'$cuArgs = @()',
				'if ($env:CU_ARGS) {',
				'	$parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json',
				'\t$cuArgs = @($parsed)',
				'}',
				`Write-Output '${PS_JSON_BEGIN}'`,
				'Write-Output (ConvertTo-Json @{ received = $cuArgs[0]; count = $cuArgs.Count } -Depth 6 -Compress)',
				`Write-Output '${PS_JSON_END}'`,
			].join('\r\n');

			const result = await runPowerShellJson<{received: typeof TRICKY_ARG; count: number}>(
				script,
				[TRICKY_ARG],
			);
			expect(result.received).toEqual(TRICKY_ARG);
			expect(result.count).toBe(1);
		});
	},
);
