import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	open, readdir, stat, mkdir, writeFile,
} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {
	isFsEnabled, validateAbsolutePath, clampMaxBytes, isWithinRoot,
} from './fs.helpers.js';

type DirEntry = {
	name: string;
	type: 'file' | 'directory' | 'symlink' | 'other';
	size?: number;
};

/** Recursive dosya arama: derinlik ≤ maxDepth, sonuç ≤ maxResults. */
async function searchFiles(
	base: string,
	pattern: string,
	maxDepth: number,
	maxResults: number,
): Promise<string[]> {
	const lowerPattern = pattern.toLowerCase();
	const results: string[] = [];

	// BFS queue: [dir, depth] çiftleri
	const queue: [string, number][] = [[base, 0]];

	while (queue.length > 0 && results.length < maxResults) {
		const [dir, depth] = queue.shift()!;
		if (depth > maxDepth) {
			continue;
		}

		let entries: string[];
		try {
			// eslint-disable-next-line no-await-in-loop
			entries = await readdir(dir);
		} catch {
			continue;
		}

		// stat çağrılarını paralel yap (await-in-loop yok)
		const statPromises = entries.map(async (entry) => {
			const fullPath = join(dir, entry);
			let isDir = false;
			if (depth < maxDepth) {
				try {
					const s = await stat(fullPath);
					isDir = s.isDirectory();
				} catch {
					// Erişilemeyen dosyaları atla
				}
			}

			return {entry, fullPath, isDir};
		});

		// eslint-disable-next-line no-await-in-loop
		const resolved = await Promise.all(statPromises);

		for (const {entry, fullPath, isDir} of resolved) {
			if (results.length >= maxResults) {
				break;
			}

			if (entry.toLowerCase().includes(lowerPattern)) {
				results.push(fullPath);
			}

			if (isDir) {
				queue.push([fullPath, depth + 1]);
			}
		}
	}

	return results;
}

export function registerFileSystem(server: McpServer): void {
	server.registerTool(
		'file_system',
		{
			title: 'File System',
			description:
				'Read, list, search, or write files on the local file system. '
				+ 'Disabled by default — set COMPUTER_USE_ENABLE_FS=1 to enable. '
				+ 'Most MCP clients already provide file tools; use this for clients that do not. '
				+ 'There is NO delete action by design.',
			inputSchema: z.object({
				action: z.enum(['read', 'list', 'search', 'write']).describe('"read" — read file bytes up to max_bytes. '
					+ '"list" — list directory entries. '
					+ '"search" — recursive filename substring search (depth ≤ 5, ≤ 200 results). '
					+ '"write" — write text content (refuses existing files unless overwrite:true).'),
				path: z.string().describe('Absolute path to the file or directory.'),
				content: z.string().optional().describe('Content to write (write action only).'),
				pattern: z.string().optional().describe('Filename substring to search for (search action only).'),
				overwrite: z.boolean().optional().describe('Allow overwriting an existing file (write action only, default false).'),
				max_bytes: z.number().optional().describe('Maximum bytes to read (default 100_000, max 1_000_000).'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {action, path, content, pattern, overwrite, max_bytes} = args as {
				action: 'read' | 'list' | 'search' | 'write';
				path: string;
				content?: string;
				pattern?: string;
				overwrite?: boolean;
				max_bytes?: number;
			};

			// HARD GATE
			if (!isFsEnabled(process.env as Record<string, string | undefined>)) {
				auditLog({
					tool: 'file_system',
					action,
					outcome: 'blocked',
					detail: 'COMPUTER_USE_ENABLE_FS not set',
				});
				throw new Error('file_system is disabled by default. '
					+ 'Set COMPUTER_USE_ENABLE_FS=1 in the MCP server environment and restart the server to enable it. '
					+ 'Note: most MCP clients already provide file-access tools; use those if available.');
			}

			assertActionAllowed('file_system', action);

			// Yolu doğrula
			let normalizedPath: string;
			try {
				normalizedPath = validateAbsolutePath(path);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`Invalid path: ${msg}`);
			}

			// Opsiyonel kök sınırlaması: COMPUTER_USE_FS_ROOT ayarlıysa onun dışına çıkılamaz
			const fsRoot = process.env.COMPUTER_USE_FS_ROOT;
			if (fsRoot && !isWithinRoot(normalizedPath, fsRoot)) {
				auditLog({
					tool: 'file_system', action, outcome: 'blocked',
					detail: `outside COMPUTER_USE_FS_ROOT: ${normalizedPath.slice(0, 200)}`,
				});
				throw new Error(`Access denied: "${normalizedPath}" is outside the allowed root directory (COMPUTER_USE_FS_ROOT=${fsRoot}).`);
			}

			// ── read ──────────────────────────────────────────────────────────────
			if (action === 'read') {
				const maxB = clampMaxBytes(max_bytes);
				let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
				try {
					fileHandle = await open(normalizedPath, 'r');
					const buf = Buffer.alloc(maxB + 1);
					const {bytesRead} = await fileHandle.read(buf, 0, maxB + 1, 0);
					const truncated = bytesRead > maxB;
					const text = buf.subarray(0, Math.min(bytesRead, maxB)).toString('utf8');

					auditLog({
						tool: 'file_system', action, outcome: 'allowed', detail: normalizedPath.slice(0, 200),
					});
					return jsonResult({
						path: normalizedPath, content: text, bytes_read: Math.min(bytesRead, maxB), truncated,
					});
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`file_system read failed for "${normalizedPath}": ${msg}`);
				} finally {
					await fileHandle?.close();
				}
			}

			// ── list ──────────────────────────────────────────────────────────────
			if (action === 'list') {
				const CAP = 500;
				try {
					const entries = await readdir(normalizedPath, {withFileTypes: true});
					const capped = entries.slice(0, CAP);

					// stat çağrılarını paralel yap
					const result: DirEntry[] = await Promise.all(capped.map(async (e) => {
						const entry: DirEntry = {
							name: e.name,
							type: e.isDirectory() ? 'directory' : e.isSymbolicLink() ? 'symlink' : e.isFile() ? 'file' : 'other',
						};
						if (e.isFile()) {
							try {
								const s = await stat(join(normalizedPath, e.name));
								entry.size = s.size;
							} catch {
								// Boyut okunamazsa atla
							}
						}

						return entry;
					}));

					auditLog({
						tool: 'file_system', action, outcome: 'allowed', detail: normalizedPath.slice(0, 200),
					});
					return jsonResult({
						path: normalizedPath, entries: result, count: result.length, truncated: entries.length > CAP,
					});
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`file_system list failed for "${normalizedPath}": ${msg}`);
				}
			}

			// ── search ────────────────────────────────────────────────────────────
			if (action === 'search') {
				if (!pattern) {
					throw new Error('file_system search requires a "pattern" parameter.');
				}

				let results: string[];
				try {
					results = await searchFiles(normalizedPath, pattern, 5, 200);
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`file_system search failed under "${normalizedPath}": ${msg}`);
				}

				auditLog({
					tool: 'file_system', action, outcome: 'allowed', detail: `${normalizedPath} / ${pattern}`.slice(0, 200),
				});
				return jsonResult({
					path: normalizedPath, pattern, matches: results, count: results.length,
				});
			}

			// ── write ─────────────────────────────────────────────────────────────
			if (action === 'write') {
				if (content === undefined) {
					throw new Error('file_system write requires a "content" parameter.');
				}

				// Var olan dosyaları overwrite:true olmadan reddet
				let exists = false;
				try {
					await stat(normalizedPath);
					exists = true;
				} catch {
					// Dosya yok — normal
				}

				if (exists && !overwrite) {
					throw new Error(`file_system write refused: "${normalizedPath}" already exists. `
						+ 'Pass overwrite:true to allow replacing an existing file.');
				}

				try {
					await mkdir(dirname(normalizedPath), {recursive: true});
					await writeFile(normalizedPath, content, 'utf8');
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`file_system write failed for "${normalizedPath}": ${msg}`);
				}

				auditLog({
					tool: 'file_system', action, outcome: 'allowed', detail: normalizedPath.slice(0, 200),
				});
				return jsonResult({path: normalizedPath, bytes_written: Buffer.byteLength(content, 'utf8'), ok: true});
			}

			throw new Error(`Unknown action: ${action as string}`);
		},
	);
}
