import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {validateRegistryPath} from './registry.helpers.js';

const execFileAsync = promisify(execFile);

const MAX_ENTRIES = 200;

/** Tek bir değeri veya tüm değerleri okuyan script. */
function buildReadScript(path: string, valueName?: string): string {
	const safePath = path.replace(/'/g, '\'\'');

	if (valueName !== undefined) {
		const safeName = valueName.replace(/'/g, '\'\'');
		return `
$ErrorActionPreference = 'Stop'
try {
    $val = Get-ItemPropertyValue -Path '${safePath}' -Name '${safeName}'
    Write-Output (ConvertTo-Json @{ values = @{ '${safeName}' = $val } } -Compress -Depth 5)
} catch {
    Write-Output (ConvertTo-Json @{ error = $_.Exception.Message } -Compress)
}
`;
	}

	// Tüm değerleri oku (ilk MAX_ENTRIES tane)
	return `
$ErrorActionPreference = 'Stop'
try {
    $props = Get-ItemProperty -Path '${safePath}' -ErrorAction Stop
    $ht = @{}
    $count = 0
    foreach ($p in ($props.PSObject.Properties | Where-Object { $_.Name -notmatch '^PS' })) {
        if ($count -ge ${MAX_ENTRIES}) { break }
        $ht[$p.Name] = $p.Value
        $count++
    }
    Write-Output (ConvertTo-Json @{ values = $ht; count = $count } -Compress -Depth 5)
} catch {
    Write-Output (ConvertTo-Json @{ error = $_.Exception.Message } -Compress)
}
`;
}

/** Alt anahtarları ve mevcut değer adlarını listeleyen script. */
function buildListScript(path: string): string {
	const safePath = path.replace(/'/g, '\'\'');
	return `
$ErrorActionPreference = 'Stop'
try {
    $subkeys = @(Get-ChildItem -Path '${safePath}' -ErrorAction SilentlyContinue | Select-Object -First ${MAX_ENTRIES} | ForEach-Object { $_.PSChildName })
    $props = Get-Item -Path '${safePath}' -ErrorAction Stop
    $valueNames = @($props.GetValueNames() | Select-Object -First ${MAX_ENTRIES})
    Write-Output (ConvertTo-Json @{ subkeys = $subkeys; value_names = $valueNames } -Compress -Depth 3)
} catch {
    Write-Output (ConvertTo-Json @{ error = $_.Exception.Message } -Compress)
}
`;
}

async function runScript(script: string): Promise<string> {
	const {stdout} = await execFileAsync(
		'powershell.exe',
		['-NoProfile', '-NonInteractive', '-Command', script],
		{maxBuffer: 8 * 1024 * 1024, timeout: 10_000, windowsHide: true},
	);
	return stdout ?? '';
}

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
				? buildReadScript(normalizedPath, value_name)
				: buildListScript(normalizedPath);

			let raw: string;
			try {
				raw = await runScript(script);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`registry_read PowerShell failed: ${msg}`);
			}

			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
			} catch {
				throw new Error(`registry_read returned unparseable output: ${raw.slice(0, 300)}`);
			}

			if (typeof parsed.error === 'string') {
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
					values: (parsed.values ?? {}) as Record<string, unknown>,
					count: typeof parsed.count === 'number' ? parsed.count : undefined,
				});
			}

			// list
			return jsonResult({
				path: normalizedPath,
				subkeys: (parsed.subkeys as string[] | undefined) ?? [],
				value_names: (parsed.value_names as string[] | undefined) ?? [],
			});
		},
	);
}
