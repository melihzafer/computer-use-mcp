import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {runPowerShellJson} from '../platform/win/ps.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {
	capKillTargets,
	clampProcessLimit,
	getProtectedNames,
	isProtectedProcess,
	MAX_KILLS_PER_CALL,
	validateKillName,
} from './process.helpers.js';

type ProcessEntry = {
	name: string;
	pid: number;
	memory_mb: number;
	cpu_seconds: number;
	window_title?: string;
};

type ListPayload = {
	processes?: RawProcessEntry[] | RawProcessEntry | null;
	error?: string | null;
};

type RawProcessEntry = {
	Name?: string;
	Pid?: number;
	MemoryMB?: number;
	CpuSeconds?: number;
	WindowTitle?: string | null;
};

type KillResult = {
	pid: number;
	name: string | null;
	action: 'kill' | 'protected' | 'missing' | 'error';
	reason: string;
	killed: boolean;
	error?: string;
};

type KillPayload = {
	results?: KillResult[] | KillResult | null;
	ancestors?: number[] | number | null;
	capped?: boolean;
	targeted_count?: number;
};

/**
 * STATIC script — tüm dinamik değerler CU_ARGS (base64 JSON) üzerinden gelir.
 * Get-Process çıktısını sentinel-framed JSON olarak döndürür.
 */
const LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
try {
    $req = $cuArgs[0]
    $limit = [int]$req.limit
    $procs = @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First $limit)
    $result = @()
    foreach ($p in $procs) {
        $result += [pscustomobject]@{
            Name       = [string]$p.Name
            Pid        = [int]$p.Id
            MemoryMB   = [math]::Round(($p.WorkingSet64 / 1MB), 2)
            CpuSeconds = $(if ($p.CPU) { [math]::Round($p.CPU, 2) } else { 0 })
            WindowTitle = $(if ($p.MainWindowTitle) { [string]$p.MainWindowTitle } else { $null })
        }
    }
    $payload = [pscustomobject]@{ processes = @($result); error = $null }
} catch {
    $payload = [pscustomobject]@{ processes = @(); error = $_.Exception.Message }
}
Write-Output '<<CU_PS_JSON_BEGIN_V1>>'
Write-Output (ConvertTo-Json $payload -Compress -Depth 6)
Write-Output '<<CU_PS_JSON_END_V1>>'
`;

/**
 * STATIC script — kill işlemi tek PS çağrısında yapılır:
 *  - Hedef PID'lerin GERÇEK proses adı Win32_Process'ten okunur.
 *  - Kendi PID'mizin ata zinciri (ancestors) yürünerek çıkarılır.
 *  - Korumalı liste (CU_ARGS ile gelir), low-PID, self ve atalar aynı çağrıda
 *    tekrar kontrol edilir; yalnızca güvenli olanlar Stop-Process ile durdurulur.
 *  - `-Name` wildcard genişletmesi KULLANILMAZ; isim tam eşleşme ile aranır.
 */
const KILL_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
$req = $cuArgs[0]
$ownPid = [int]$req.ownPid
$protected = @($req.protectedNames)
$maxKills = [int]$req.maxKills

# Hedef PID'leri topla
$targets = @()
$capped = $false
if ($req.mode -eq 'name') {
    $wanted = [string]$req.name
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    foreach ($p in $all) {
        $pname = [string]$p.Name
        $baseName = [System.IO.Path]::GetFileNameWithoutExtension($pname)
        if ([string]::Equals($baseName, $wanted, [System.StringComparison]::OrdinalIgnoreCase) -or
            [string]::Equals($pname, $wanted, [System.StringComparison]::OrdinalIgnoreCase)) {
            $targets += [int]$p.ProcessId
        }
    }
} else {
    foreach ($t in @($req.pids)) { $targets += [int]$t }
}
$targetCount = @($targets).Count
if ($targetCount -gt $maxKills) {
    $capped = $true
    $targets = @($targets | Select-Object -First $maxKills)
}

# Kendi sürecimizin ata zinciri — bunları öldürmek sunucuyu da kapatır
$ancestors = @()
$cursor = $ownPid
for ($i = 0; $i -lt 32; $i++) {
    $proc = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $cursor) -ErrorAction SilentlyContinue
    if (-not $proc) { break }
    $parent = [int]$proc.ParentProcessId
    if ($parent -le 0) { break }
    $ancestors += $parent
    $cursor = $parent
}

$results = @()
foreach ($targetPid in $targets) {
    $proc = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $targetPid) -ErrorAction SilentlyContinue
    if (-not $proc) {
        $results += [pscustomobject]@{ pid = $targetPid; name = $null; action = 'missing'; reason = 'not-found'; killed = $false }
        continue
    }
    $pname = [string]$proc.Name
    $baseName = [System.IO.Path]::GetFileNameWithoutExtension($pname)
    $lowerName = $baseName.ToLowerInvariant()
    $reason = $null
    if ($targetPid -le 4) {
        $reason = 'low-pid'
    } elseif ($targetPid -eq $ownPid) {
        $reason = 'self'
    } elseif (@($ancestors) -contains $targetPid) {
        $reason = 'ancestor'
    } elseif (@($protected) -contains $lowerName) {
        $reason = 'protected-name'
    }
    if ($reason -ne $null) {
        $results += [pscustomobject]@{ pid = $targetPid; name = $pname; action = 'protected'; reason = $reason; killed = $false }
        continue
    }
    try {
        Stop-Process -Id $targetPid -Force -ErrorAction Stop
        $results += [pscustomobject]@{ pid = $targetPid; name = $pname; action = 'kill'; reason = 'ok'; killed = $true }
    } catch {
        $results += [pscustomobject]@{ pid = $targetPid; name = $pname; action = 'error'; reason = 'stop-failed'; killed = $false; error = $_.Exception.Message }
    }
}
$payload = [pscustomobject]@{
    results = @($results)
    ancestors = @($ancestors)
    capped = [bool]$capped
    targeted_count = [int]$targetCount
}
Write-Output '<<CU_PS_JSON_BEGIN_V1>>'
Write-Output (ConvertTo-Json $payload -Compress -Depth 6)
Write-Output '<<CU_PS_JSON_END_V1>>'
`;

function toArray<T>(value: T | T[] | null | undefined): T[] {
	if (Array.isArray(value)) {
		return value;
	}

	return value === null || value === undefined ? [] : [value];
}

function toNumbers(value: number | number[] | null | undefined): number[] {
	return toArray(value)
		.map((n) => Number(n))
		.filter((n) => Number.isInteger(n));
}

export function registerProcess(server: McpServer): void {
	server.registerTool(
		'manage_process',
		{
			title: 'Manage Process',
			description:
				'List or kill Windows processes. '
				+ 'list: returns running processes sorted by memory (name, pid, memory MB, CPU seconds, window title). '
				+ 'kill: terminates a process by pid or exact name; refuses to kill protected system processes. '
				+ 'Wildcards are rejected, names are matched exactly, protected/system/ancestor processes are skipped and at most 10 processes are killed per call.',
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

			if (process.platform !== 'win32') {
				return jsonResult({
					ok: false,
					note: 'manage_process uses PowerShell and is only supported on Windows.',
					...(action === 'list' ? {processes: [], count: 0} : {killed_pids: []}),
				});
			}

			// ── list ──────────────────────────────────────────────────────────────
			if (action === 'list') {
				const cap = clampProcessLimit(limit);

				let payload: ListPayload;
				try {
					payload = await runPowerShellJson<ListPayload>(LIST_SCRIPT, [{limit: cap}]);
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`manage_process list failed: ${msg}`);
				}

				if (typeof payload?.error === 'string' && payload.error !== '') {
					throw new Error(`manage_process list PowerShell error: ${payload.error}`);
				}

				const entries: ProcessEntry[] = [];
				for (const item of toArray(payload?.processes)) {
					const entry: ProcessEntry = {
						name: typeof item?.Name === 'string' ? item.Name : '',
						pid: Number(item?.Pid ?? 0),
						memory_mb: Number(item?.MemoryMB ?? 0),
						cpu_seconds: Number(item?.CpuSeconds ?? 0),
					};
					if (item?.WindowTitle && typeof item.WindowTitle === 'string') {
						entry.window_title = item.WindowTitle;
					}

					entries.push(entry);
				}

				auditLog({tool: 'manage_process', action: 'list', outcome: 'allowed'});
				return jsonResult({processes: entries, count: entries.length});
			}

			// ── kill ──────────────────────────────────────────────────────────────
			if (action === 'kill') {
				if (pid === undefined && !name) {
					throw new Error('manage_process kill requires either a pid or a name.');
				}

				let request: Record<string, unknown>;
				let label: string;

				if (pid !== undefined) {
					// Hızlı yerel kontrol (atalar PS tarafında kontrol edilir)
					if (isProtectedProcess(process.pid, pid, undefined)) {
						auditLog({
							tool: 'manage_process', action: 'kill', outcome: 'blocked',
							detail: `protected pid ${pid}`,
						});
						throw new Error(`Refusing to kill pid ${pid}: this process is protected. `
							+ 'System processes (pid ≤ 4) and the MCP server itself cannot be terminated.');
					}

					const capped = capKillTargets([pid]);
					request = {
						mode: 'pid', pids: capped.pids, ownPid: process.pid,
						protectedNames: getProtectedNames(), maxKills: MAX_KILLS_PER_CALL,
					};
					label = `pid ${pid}`;
				} else {
					// İsim: wildcards/globs reddedilir, tam eşleşme kullanılır
					const safeName = validateKillName(name!);
					if (isProtectedProcess(process.pid, undefined, safeName)) {
						auditLog({
							tool: 'manage_process', action: 'kill', outcome: 'blocked',
							detail: `protected name "${safeName}"`,
						});
						throw new Error(`Refusing to kill process "${safeName}": this is a protected system process. `
							+ 'Critical OS processes (including explorer) cannot be terminated.');
					}

					request = {
						mode: 'name', name: safeName, ownPid: process.pid,
						protectedNames: getProtectedNames(), maxKills: MAX_KILLS_PER_CALL,
					};
					label = `name "${safeName}"`;
				}

				let payload: KillPayload;
				try {
					payload = await runPowerShellJson<KillPayload>(KILL_SCRIPT, [request]);
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`manage_process kill ${label} failed: ${msg}`);
				}

				const ancestors = toNumbers(payload?.ancestors);
				const results = toArray(payload?.results);

				const killedPids: number[] = [];
				const protectedPids: number[] = [];
				const missingPids: number[] = [];
				const errors: string[] = [];

				for (const result of results) {
					if (!result || !Number.isInteger(result.pid)) {
						continue;
					}

					// Node tarafında ikinci kontrol: dönen GERÇEK isimle tekrar doğrula
					const resolvedName = typeof result.name === 'string' ? result.name : undefined;
					if (isProtectedProcess(process.pid, result.pid, resolvedName, ancestors)) {
						protectedPids.push(result.pid);
						continue;
					}

					if (result.action === 'protected') {
						protectedPids.push(result.pid);
					} else if (result.action === 'missing') {
						missingPids.push(result.pid);
					} else if (result.action === 'error') {
						errors.push(typeof result.error === 'string' ? result.error : 'unknown Stop-Process error');
					} else if (result.killed) {
						killedPids.push(result.pid);
					}
				}

				if (killedPids.length === 0) {
					if (errors.length > 0) {
						throw new Error(`Failed to kill ${label}: ${errors[0]}`);
					}

					if (protectedPids.length > 0) {
						auditLog({
							tool: 'manage_process', action: 'kill', outcome: 'blocked',
							detail: `all pids protected for ${label}`,
						});
						throw new Error(`Refusing to kill ${label} (pids: ${protectedPids.join(', ')}): `
							+ 'all matched processes are protected (system, explorer, self or an ancestor).');
					}

					return jsonResult({
						killed_pids: [],
						ok: false,
						note: `No process found for ${label}.`,
					});
				}

				auditLog({
					tool: 'manage_process', action: 'kill', outcome: 'allowed',
					detail: `${label} pids ${killedPids.join(', ')}`,
				});

				return jsonResult({
					killed_pids: killedPids,
					ok: true,
					...(protectedPids.length > 0 ? {skipped_protected_pids: protectedPids} : {}),
					...(missingPids.length > 0 ? {missing_pids: missingPids} : {}),
					...(payload?.capped === true
						? {
							capped: true,
							note: `At most ${MAX_KILLS_PER_CALL} processes are killed per call; ${Math.max(0, (payload.targeted_count ?? 0) - MAX_KILLS_PER_CALL)} matched process(es) were skipped.`,
						}
						: {}),
				});
			}

			throw new Error(`Unknown action: ${action as string}`);
		},
	);
}
