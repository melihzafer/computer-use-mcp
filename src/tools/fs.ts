import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	open, readdir, lstat, realpath, mkdir, rename, unlink, writeFile,
} from 'node:fs/promises';
import {homedir} from 'node:os';
import {
	join, dirname, basename, resolve,
} from 'node:path';
import {z} from 'zod';
import {toolError, errorMessage} from '../core/errors.js';
import {assertActionAllowed, auditLog, getAuditLogPath} from '../utils/guard.js';
import {fencedJsonResult, sanitizeUntrustedText} from '../safety/untrusted.js';
import {jsonResult} from '../utils/response.js';
import {
	isFsEnabled, validateAbsolutePath, clampMaxBytes, isWithinRoot, getWriteDenylist, isWriteDenied, isAuditPathDenied,
} from './fs.helpers.js';

type DirEntry = {
	name: string;
	type: 'file' | 'directory' | 'symlink' | 'other';
	size?: number;
};

/**
 * Resolve through symlinks/junctions even when the leaf does not exist yet
 * (write to a new file). We walk up to the nearest existing ancestor, realpath
 * it, then append the recorded tail segments.
 */
async function resolveRealPath(p: string): Promise<string> {
	let cursor = resolve(p);
	const tail: string[] = [];

	for (;;) {
		try {
			// Ordered path-component walk: each step depends on the previous parent.
			// eslint-disable-next-line no-await-in-loop
			const realBase = await realpath(cursor);
			return tail.length === 0 ? realBase : resolve(realBase, ...tail.reverse());
		} catch (err: unknown) {
			const {code} = (err as NodeJS.ErrnoException);
			if (code !== 'ENOENT' && code !== 'ENOTDIR') {
				throw err;
			}

			const parent = dirname(cursor);
			if (parent === cursor) {
				throw err;
			}

			tail.push(cursor.slice(parent.length).replace(/^[\\/]+/, ''));
			cursor = parent;
		}
	}
}

/** Symlinks and directory junctions must never be followed by this tool. */
async function rejectIfSymlink(p: string): Promise<void> {
	let st: Awaited<ReturnType<typeof lstat>>;
	try {
		st = await lstat(p);
	} catch (err: unknown) {
		const {code} = (err as NodeJS.ErrnoException);
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return;
		}

		throw err;
	}

	if (st.isSymbolicLink()) {
		throw new Error(`Symbolic links and junctions are not allowed: "${p}".`);
	}
}

/** Verify the real (resolved) path stays inside the real FS root. */
function assertRealPathConfined(realTarget: string, realRoot: string, displayPath: string): void {
	if (!isWithinRoot(realTarget, realRoot)) {
		throw new Error(`Access denied: "${displayPath}" resolves to "${realTarget}" which is outside the allowed root (COMPUTER_USE_FS_ROOT).`);
	}
}

/** Recursive dosya arama: derinlik ≤ maxDepth, sonuç ≤ maxResults. */
async function searchFiles(
	base: string,
	pattern: string,
	maxDepth: number,
	maxResults: number,
	realRoot: string | undefined,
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

		// lstat kullan: sembolik link/junction takip edilmez.
		const statPromises = entries.map(async (entry) => {
			const fullPath = join(dir, entry);
			let isDir = false;
			let safe = false;
			try {
				const st = await lstat(fullPath);
				if (!st.isSymbolicLink()) {
					isDir = st.isDirectory() && depth < maxDepth;
					const real = await resolveRealPath(fullPath);
					safe = realRoot === undefined || isWithinRoot(real, realRoot);
				}
			} catch {
				// Erişilemeyen dosyaları atla
			}

			return {
				entry, fullPath, isDir, safe,
			};
		});

		// eslint-disable-next-line no-await-in-loop
		const resolved = await Promise.all(statPromises);

		for (const {entry, fullPath, isDir, safe} of resolved) {
			if (results.length >= maxResults) {
				break;
			}

			if (!safe) {
				continue;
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
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'POLICY_DENIED',
					'file_system is disabled by default. '
					+ 'Set COMPUTER_USE_ENABLE_FS=1 in the MCP server environment and restart the server to enable it. '
					+ 'Note: most MCP clients already provide file-access tools; use those if available.',
					{hint: 'Set COMPUTER_USE_ENABLE_FS=1, then restart the server.'},
				);
			}

			assertActionAllowed('file_system', action);

			// Yolu doğrula (UNC, \\?\, ADS, null byte, göreli yol)
			let normalizedPath: string;
			try {
				normalizedPath = validateAbsolutePath(path);
			} catch (err: unknown) {
				const msg = errorMessage(err);
				throw new Error(`Invalid path: ${msg}`);
			}

			// Opsiyonel kök sınırlaması: COMPUTER_USE_FS_ROOT ayarlıysa onun dışına çıkılamaz
			let fsRoot: string | undefined;
			const fsRootRaw = process.env.COMPUTER_USE_FS_ROOT;
			if (fsRootRaw) {
				try {
					fsRoot = validateAbsolutePath(fsRootRaw);
				} catch (err: unknown) {
					const msg = errorMessage(err);
					throw new Error(`Invalid COMPUTER_USE_FS_ROOT: ${msg}`);
				}

				if (!isWithinRoot(normalizedPath, fsRoot)) {
					auditLog({
						tool: 'file_system', action, outcome: 'blocked',
						detail: `outside COMPUTER_USE_FS_ROOT: ${normalizedPath.slice(0, 200)}`,
					});
					throw new Error(`Access denied: "${normalizedPath}" is outside the allowed root directory (COMPUTER_USE_FS_ROOT=${fsRoot}).`);
				}
			}

			// Sembolik link / junction reddi + gerçek yol (realpath) ile yeniden sınır kontrolü.
			let realTarget: string;
			let realRoot: string | undefined;
			try {
				await rejectIfSymlink(normalizedPath);
				realTarget = await resolveRealPath(normalizedPath);
				realRoot = fsRoot ? await resolveRealPath(fsRoot) : undefined;
				if (realRoot) {
					assertRealPathConfined(realTarget, realRoot, normalizedPath);
				}
			} catch (err: unknown) {
				const msg = errorMessage(err);
				auditLog({
					tool: 'file_system', action, outcome: 'blocked', detail: `path check failed: ${msg.slice(0, 200)}`,
				});
				throw new Error(`Access denied: ${msg}`);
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
					// M6: dosya içeriği güvenilmeyen metindir — fence içinde döner,
					// gizli kalıntılar redakte edilir; structuredContent şeması aynı kalır.
					return fencedJsonResult({
						path: normalizedPath,
						content: sanitizeUntrustedText(text),
						bytes_read: Math.min(bytesRead, maxB),
						truncated,
					}, 'file_system:read');
				} catch (err: unknown) {
					const msg = errorMessage(err);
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
								const s = await lstat(join(normalizedPath, e.name));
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
					const msg = errorMessage(err);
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
					results = await searchFiles(normalizedPath, pattern, 5, 200, realRoot);
				} catch (err: unknown) {
					const msg = errorMessage(err);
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

				// Denetim kaydı / makro / istemci config / Startup yazımı yasak.
				const denylist = getWriteDenylist(
					process.env as Record<string, string | undefined>,
					homedir(),
				);
				// M6: ETKİN denetim kaydı yolu (env YA policy dosyası) ve döndürülmüş
				// audit.log.N kardeşleri de yazılamaz — kayıt geçmişi değiştirilemez.
				const auditLogPath = getAuditLogPath();
				if (isWriteDenied(normalizedPath, denylist)
					|| isAuditPathDenied(normalizedPath, auditLogPath)
					|| (realTarget && (isWriteDenied(realTarget, denylist) || isAuditPathDenied(realTarget, auditLogPath)))) {
					auditLog({
						tool: 'file_system', action, outcome: 'blocked',
						detail: `write-denylist: ${normalizedPath.slice(0, 200)}`,
					});
					throw new Error(`Access denied: "${normalizedPath}" is on the protected write denylist (audit log, macros, client configs or Startup).`);
				}

				let exists = false;
				try {
					await lstat(normalizedPath);
					exists = true;
				} catch {
					// Dosya yok — normal
				}

				if (exists && !overwrite) {
					throw new Error(`file_system write refused: "${normalizedPath}" already exists. `
						+ 'Pass overwrite:true to allow replacing an existing file.');
				}

				const parent = dirname(normalizedPath);
				try {
					await mkdir(parent, {recursive: true});

					// mkdir sonrası yeniden kontrol: hedef hâlâ kök içinde ve link değil.
					await rejectIfSymlink(normalizedPath);
					const finalReal = await resolveRealPath(normalizedPath);
					if (realRoot) {
						assertRealPathConfined(finalReal, realRoot, normalizedPath);
					}

					if (!overwrite) {
						// wx: dosya varsa (veya link ise) atomik olarak başarısız olur.
						await writeFile(normalizedPath, content, {encoding: 'utf8', flag: 'wx'});
					} else {
						// Temp dosya + rename: hedefin yarıda bırakılmış yazımı görünmez.
						const tmp = join(parent, `.${basename(normalizedPath)}.${process.pid}.${Date.now()}.tmp`);
						try {
							await writeFile(tmp, content, {encoding: 'utf8', flag: 'wx'});
							await rejectIfSymlink(normalizedPath);
							await rename(tmp, normalizedPath);
						} catch (err: unknown) {
							// eslint-disable-next-line max-depth -- best-effort temp-file cleanup inside the atomic-write error path
							try {
								await unlink(tmp);
							} catch {
								// En iyi çaba
							}

							throw err;
						}
					}
				} catch (err: unknown) {
					const msg = errorMessage(err);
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
