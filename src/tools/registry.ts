import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {PS_JSON_BEGIN, PS_JSON_END, runPowerShellJson} from '../platform/win/ps.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {validateRegistryPath} from './registry.helpers.js';

const MAX_ENTRIES = 200;

/**
 * Ortak CU_ARGS çözücü. Dinamik hiçbir değer script metnine yazılmaz; yol,
 * değer adı ve limit base64(UTF-8 JSON) olarak CU_ARGS env değişkeninden gelir.
 * İki adımlı çözüm önemlidir: ConvertFrom-Json bir JSON dizisini tek pipeline
 * öğesi olarak verir; `@(... | ConvertFrom-Json)` Windows PowerShell 5.1'de
 * diziyi 0. indekse koyar. Önce ata, sonra `@()` ile sar.
 */
const CU_ARGS_PREAMBLE = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
`;

/** Tek bir değeri okuyan STATIC script (args: [path, valueName, maxEntries]). */
export const REGISTRY_READ_VALUE_SCRIPT = `${CU_ARGS_PREAMBLE}
try {
    $path = [string]$cuArgs[0]
    $name = [string]$cuArgs[1]
    $val = Get-ItemPropertyValue -Path $path -Name $name -ErrorAction Stop
    $values = @{}
    $values[$name] = $val
    $payload = [pscustomobject]@{ values = $values }
} catch {
    $payload = [pscustomobject]@{ error = $_.Exception.Message }
}
Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json $payload -Compress -Depth 5)
Write-Output '${PS_JSON_END}'
`;

/** Bir anahtardaki tüm değerleri okuyan STATIC script (args: [path, valueName, maxEntries]). */
export const REGISTRY_READ_ALL_SCRIPT = `${CU_ARGS_PREAMBLE}
try {
    $path = [string]$cuArgs[0]
    $maxEntries = [int]$cuArgs[2]
    $props = Get-ItemProperty -Path $path -ErrorAction Stop
    $ht = @{}
    $count = 0
    foreach ($p in ($props.PSObject.Properties | Where-Object { $_.Name -notmatch '^PS' })) {
        if ($count -ge $maxEntries) { break }
        $ht[$p.Name] = $p.Value
        $count++
    }
    $payload = [pscustomobject]@{ values = $ht; count = $count }
} catch {
    $payload = [pscustomobject]@{ error = $_.Exception.Message }
}
Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json $payload -Compress -Depth 5)
Write-Output '${PS_JSON_END}'
`;

/** Alt anahtarları ve değer adlarını listeleyen STATIC script (args: [path, valueName, maxEntries]). */
export const REGISTRY_LIST_SCRIPT = `${CU_ARGS_PREAMBLE}
try {
    $path = [string]$cuArgs[0]
    $maxEntries = [int]$cuArgs[2]
    $subkeys = @(Get-ChildItem -Path $path -ErrorAction SilentlyContinue | Select-Object -First $maxEntries | ForEach-Object { $_.PSChildName })
    $props = Get-Item -Path $path -ErrorAction Stop
    $valueNames = @($props.GetValueNames() | Select-Object -First $maxEntries)
    $payload = [pscustomobject]@{ subkeys = $subkeys; value_names = $valueNames }
} catch {
    $payload = [pscustomobject]@{ error = $_.Exception.Message }
}
Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json $payload -Compress -Depth 3)
Write-Output '${PS_JSON_END}'
`;

type RegistryPayload = {
	values?: Record<string, unknown>;
	count?: number;
	subkeys?: string[];
	value_names?: string[];
	error?: string;
};

export function registerRegistry(server: McpServer): void {
	server.registerTool(
		'registry_read',
		{
			title: 'Registry Read',
			description:
				'Read or list Windows registry keys and values. '
				+ 'read: returns value(s) at the given path. '
				+ 'list: returns subkey names and value names. '
				+ 'This tool is STRICTLY read-only — there is no write or delete action by design.',
			inputSchema: z.object({
				action: z.enum(['read', 'list']).describe('"read" to get value(s), "list" to enumerate subkeys and value names.'),
				path: z.string().describe('Registry path, e.g. "HKLM:\\\\SOFTWARE\\\\Microsoft\\\\Windows NT\\\\CurrentVersion".'),
				value_name: z.string().optional().describe('Specific value to read (read action only). Omit to read all values at the key.'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {action, path, value_name} = args as {
				action: 'read' | 'list';
				path: string;
				value_name?: string;
			};

			assertActionAllowed('registry_read', action);

			// Yolu doğrula ve normalleştir
			let normalizedPath: string;
			try {
				normalizedPath = validateRegistryPath(path);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`Invalid registry path: ${msg}`);
			}

			const script = action === 'read'
				? (value_name !== undefined ? REGISTRY_READ_VALUE_SCRIPT : REGISTRY_READ_ALL_SCRIPT)
				: REGISTRY_LIST_SCRIPT;

			// Dynamic values travel ONLY as JSON args via CU_ARGS — never in script text.
			const runArgs: [string, string | null, number] = [normalizedPath, value_name ?? null, MAX_ENTRIES];

			let parsed: RegistryPayload;
			try {
				parsed = await runPowerShellJson<RegistryPayload>(script, runArgs);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`registry_read PowerShell failed: ${msg}`);
			}

			if (typeof parsed?.error === 'string') {
				throw new Error(`registry_read error: ${parsed.error}`);
			}

			auditLog({
				tool: 'registry_read',
				action,
				outcome: 'allowed',
				detail: normalizedPath.slice(0, 200),
			});

			if (action === 'read') {
				return jsonResult({
					path: normalizedPath,
					values: parsed?.values ?? {},
					count: typeof parsed?.count === 'number' ? parsed.count : undefined,
				});
			}

			// list
			return jsonResult({
				path: normalizedPath,
				subkeys: parsed?.subkeys ?? [],
				value_names: parsed?.value_names ?? [],
			});
		},
	);
}
