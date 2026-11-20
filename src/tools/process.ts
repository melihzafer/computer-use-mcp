import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {isProtectedProcess, clampProcessLimit} from './process.helpers.js';

const execFileAsync = promisify(execFile);

type ProcessEntry = {
	name: string;
	pid: number;
	memory_mb: number;
	cpu_seconds: number;
	window_title?: string;
};

/** Get-Process çıktısını JSON olarak döndüren PowerShell scripti. */
function buildListScript(limit: number): string {
	return `
$ErrorActionPreference = 'Stop'
try {
    $procs = Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First ${limit}
    $result = @()
    foreach ($p in $procs) {
        $entry = @{
            Name = $p.Name
            Pid  = $p.Id
            MemoryMB = [math]::Round($p.WorkingSet64 / 1MB, 2)
            CpuSeconds = if ($p.CPU) { [math]::Round($p.CPU, 2) } else { 0 }
            WindowTitle = if ($p.MainWindowTitle) { $p.MainWindowTitle } else { $null }
        }
        $result += $entry
    }
    Write-Output (ConvertTo-Json $result -Compress -Depth 3)
} catch {
    Write-Output (ConvertTo-Json @{ error = $_.Exception.Message } -Compress)
}
`;
}

/** Verilen PID'leri bulup Stop-Process ile durduran script. */
function buildKillByPidScript(pids: number[]): string {
	const pidList = pids.join(',');
	return `
$ErrorActionPreference = 'Stop'
try {
    Stop-Process -Id @(${pidList}) -Force
    Write-Output (ConvertTo-Json @{ ok = $true } -Compress)
} catch {
    Write-Output (ConvertTo-Json @{ ok = $false; error = $_.Exception.Message } -Compress)
}
`;
}

/** Verilen isme göre PID listesini döndüren script (tam eşleşme, büyük/küçük harf duyarsız). */
function buildFindPidsByNameScript(name: string): string {
	const safeName = name.replace(/'/g, '\'\'');
	return `
$ErrorActionPreference = 'Stop'
try {
    $procs = Get-Process -Name '${safeName}' -ErrorAction SilentlyContinue
    if (-not $procs) {
        Write-Output (ConvertTo-Json @{ pids = @() } -Compress)
    } else {
        $pids = @($procs | ForEach-Object { $_.Id })
        Write-Output (ConvertTo-Json @{ pids = $pids } -Compress)
    }
} catch {
    Write-Output (ConvertTo-Json @{ pids = @(); error = $_.Exception.Message } -Compress)
}
`;
}

async function runScript(script: string): Promise<string> {
	const {stdout} = await execFileAsync(
		'powershell.exe',
		['-NoProfile', '-NonInteractive', '-Command', script],
		{maxBuffer: 16 * 1024 * 1024, timeout: 15_000, windowsHide: true},
	);
	return stdout ?? '';
}

export function registerProcess(server: McpServer): void {
	server.registerTool(
		'manage_process',
		{
			title: 'Manage Process',
			description:
				'List or kill Windows processes. '
				+ 'list: returns running processes sorted by memory (name, pid, memory MB, CPU seconds, window title). '
				+ 'kill: terminates a process by pid or exact name; refuses to kill protected system processes.',
			inputSchema: z.object({
				action: z.enum(['list', 'kill']).describe('"list" to enumerate processes, "kill" to terminate one.'),
				name: z.string().optional().describe('Exact process name for kill (e.g. "notepad"). Required if pid not provided.'),
				pid: z.number().int().optional().describe('Process ID to kill. Required if name not provided.'),
				limit: z.number().optional().describe('Max processes to return for list (default 30, max 100).'),
			}).strict(),
			annotations: {readOnlyHint: false, destructiveHint: true},
		},
		async (args) => {
			const {action, name, pid, limit} = args as {
				action: 'list' | 'kill';
				name?: string;
				pid?: number;
				limit?: number;
			};

			assertActionAllowed('manage_process', action);

			// ── list ──────────────────────────────────────────────────────────────
			if (action === 'list') {
				const cap = clampProcessLimit(limit);
				const script = buildListScript(cap);

				let raw: string;
				try {
					raw = await runScript(script);
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`manage_process list failed: ${msg}`);
				}

				let parsed: unknown;
				try {
					parsed = JSON.parse(raw.trim());
				} catch {
					throw new Error(`manage_process list returned unparseable output: ${raw.slice(0, 300)}`);
				}

				if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
					const obj = parsed as Record<string, unknown>;
					if (typeof obj.error === 'string') {
						throw new Error(`manage_process list PowerShell error: ${obj.error}`);
					}
				}

				const entries: ProcessEntry[] = [];
				if (Array.isArray(parsed)) {
					for (const item of parsed as Record<string, unknown>[]) {
						const entry: ProcessEntry = {
							name: typeof item.Name === 'string' ? item.Name : '',
							pid: Number(item.Pid ?? 0),
							memory_mb: Number(item.MemoryMB ?? 0),
							cpu_seconds: Number(item.CpuSeconds ?? 0),
						};
						if (item.WindowTitle && typeof item.WindowTitle === 'string') {
							entry.window_title = item.WindowTitle;
						}

						entries.push(entry);
					}
				}

				auditLog({tool: 'manage_process', action: 'list', outcome: 'allowed'});
				return jsonResult({processes: entries, count: entries.length});
			}

			// ── kill ──────────────────────────────────────────────────────────────
			if (action === 'kill') {
				if (pid === undefined && !name) {
					throw new Error('manage_process kill requires either a pid or a name.');
				}

				// PID ile doğrudan kill
				if (pid !== undefined) {
					if (isProtectedProcess(process.pid, pid, undefined)) {
						auditLog({
							tool: 'manage_process', action: 'kill', outcome: 'blocked',
							detail: `protected pid ${pid}`,
						});
						throw new Error(`Refusing to kill pid ${pid}: this process is protected. `
							+ 'System processes (pid ≤ 4), the MCP server itself, and critical OS processes cannot be terminated.');
					}

					let raw: string;
					try {
						raw = await runScript(buildKillByPidScript([pid]));
					} catch (err: unknown) {
						const msg = err instanceof Error ? err.message : String(err);
						throw new Error(`manage_process kill failed: ${msg}`);
					}

					let result: Record<string, unknown> = {};
					try {
						result = JSON.parse(raw.trim()) as Record<string, unknown>;
					} catch {
						// Boş çıktı = büyük olasılıkla başarılı
					}

					if (result.ok === false) {
						const errMsg = typeof result.error === 'string' ? result.error : 'unknown error';
						throw new Error(`Failed to kill pid ${pid}: ${errMsg}`);
					}

					auditLog({
						tool: 'manage_process', action: 'kill', outcome: 'allowed',
						detail: `pid ${pid}`,
					});
					return jsonResult({killed_pids: [pid], ok: true});
				}

				// İsimle kill: önce PID'leri bul, her birini kontrol et
				if (!name) {
					throw new Error('manage_process kill: name is required when pid is not provided.');
				}

				// İsmin kendisi korumalı mı?
				if (isProtectedProcess(process.pid, undefined, name)) {
					auditLog({
						tool: 'manage_process', action: 'kill', outcome: 'blocked',
						detail: `protected name "${name}"`,
					});
					throw new Error(`Refusing to kill process "${name}": this is a protected system process. `
						+ 'Critical OS processes cannot be terminated.');
				}

				let findRaw: string;
				try {
					findRaw = await runScript(buildFindPidsByNameScript(name));
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`manage_process kill: could not find process "${name}": ${msg}`);
				}

				let findResult: {pids?: number[]; error?: string} = {pids: []};
				try {
					findResult = JSON.parse(findRaw.trim()) as {pids?: number[]; error?: string};
				} catch {
					// Hata mesajı yoksayılır; boş liste kullan
				}

				const pids: number[] = findResult.pids ?? [];

				if (pids.length === 0) {
					return jsonResult({
						killed_pids: [],
						ok: false,
						note: `No process found with name "${name}".`,
					});
				}

				// Her PID'i korumalı listesiyle çapraz kontrol et
				const safeToKill: number[] = [];
				const protected_: number[] = [];
				for (const p of pids) {
					if (isProtectedProcess(process.pid, p, name)) {
						protected_.push(p);
					} else {
						safeToKill.push(p);
					}
				}

				if (protected_.length > 0 && safeToKill.length === 0) {
					auditLog({
						tool: 'manage_process', action: 'kill', outcome: 'blocked',
						detail: `all pids protected for name "${name}"`,
					});
					throw new Error(`Refusing to kill "${name}" (pids: ${protected_.join(', ')}): all matched processes are protected.`);
				}

				if (safeToKill.length === 0) {
					return jsonResult({killed_pids: [], ok: false, note: 'No killable processes found.'});
				}

				let killRaw: string;
				try {
					killRaw = await runScript(buildKillByPidScript(safeToKill));
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`manage_process kill "${name}" failed: ${msg}`);
				}

				let killResult: Record<string, unknown> = {};
				try {
					killResult = JSON.parse(killRaw.trim()) as Record<string, unknown>;
				} catch {
					// Başarılı sayılır
				}

				if (killResult.ok === false) {
					const killErrMsg = typeof killResult.error === 'string' ? killResult.error : 'unknown error';
					throw new Error(`Failed to kill "${name}": ${killErrMsg}`);
				}

				auditLog({
					tool: 'manage_process', action: 'kill', outcome: 'allowed',
					detail: `name "${name}" pids ${safeToKill.join(', ')}`,
				});

				return jsonResult({
					killed_pids: safeToKill,
					ok: true,
					...(protected_.length > 0 ? {skipped_protected_pids: protected_} : {}),
				});
			}

			throw new Error(`Unknown action: ${action as string}`);
		},
	);
}
