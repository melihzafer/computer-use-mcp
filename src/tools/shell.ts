import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {toolError} from '../core/errors.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {isShellEnabled, clampShellTimeout, truncateOutput} from './shell.helpers.js';

const execFileAsync = promisify(execFile);

export function registerShell(server: McpServer): void {
	server.registerTool(
		'run_powershell',
		{
			title: 'Run PowerShell',
			description:
				'Execute an arbitrary PowerShell command and return stdout, stderr, and exit code. '
				+ 'DANGEROUS — disabled by default. Set COMPUTER_USE_ENABLE_SHELL=1 in the server '
				+ 'environment to enable. Use only when no safer purpose-built tool exists.',
			inputSchema: z.object({
				command: z.string().describe('PowerShell command to execute.'),
				timeout_s: z.number().optional().describe('Timeout in seconds (default 30, max 120).'),
				working_dir: z.string().optional().describe('Working directory for the command.'),
			}).strict(),
			annotations: {readOnlyHint: false, destructiveHint: true},
		},
		async (args) => {
			const {command, timeout_s, working_dir} = args as {
				command: string;
				timeout_s?: number;
				working_dir?: string;
			};

			// HARD GATE: denetim kaydına yaz ve hata fırlat
			if (!isShellEnabled(process.env as Record<string, string | undefined>)) {
				auditLog({
					tool: 'run_powershell',
					outcome: 'blocked',
					detail: 'COMPUTER_USE_ENABLE_SHELL not set',
				});
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'POLICY_DENIED',
					'run_powershell is disabled by default. '
					+ 'To enable it, set the environment variable COMPUTER_USE_ENABLE_SHELL=1 '
					+ 'in the MCP server process environment, then restart the server.',
					{hint: 'Set COMPUTER_USE_ENABLE_SHELL=1 (and a policy profile that allows the shell tier), then restart the server.'},
				);
			}

			assertActionAllowed('run_powershell');

			const timeoutMs = clampShellTimeout(timeout_s) * 1000;

			let exitCode = 0;
			let rawStdout = '';
			let rawStderr = '';

			try {
				const {stdout, stderr} = await execFileAsync(
					'powershell.exe',
					['-NoProfile', '-NonInteractive', '-Command', command],
					{
						timeout: timeoutMs,
						maxBuffer: 64 * 1024 * 1024, // 64 MB — kesilmeden önce buffer
						cwd: working_dir,
						windowsHide: true,
					},
				);
				rawStdout = stdout ?? '';
				rawStderr = stderr ?? '';
			} catch (err: unknown) {
				// execFile rejects on non-zero exit code or timeout
				const e = err as NodeJS.ErrnoException & {
					code?: unknown;
					stdout?: string;
					stderr?: string;
					killed?: boolean;
				};

				rawStdout = e.stdout ?? '';
				rawStderr = e.stderr ?? '';

				if (e.killed || String(e.code) === 'ETIMEDOUT') {
					exitCode = -1;
					rawStderr ||= `Process timed out after ${clampShellTimeout(timeout_s)}s.`;
				} else {
					// e.code is the exit code number for non-zero exits
					exitCode = typeof e.code === 'number' ? e.code : 1;
				}
			}

			const {text: stdout, truncated: stdoutTruncated} = truncateOutput(rawStdout);
			const {text: stderr, truncated: stderrTruncated} = truncateOutput(rawStderr);

			auditLog({
				tool: 'run_powershell',
				outcome: 'allowed',
				detail: command.slice(0, 200),
			});

			return jsonResult({
				exit_code: exitCode,
				stdout,
				stderr,
				truncated: stdoutTruncated || stderrTruncated,
			});
		},
	);
}
