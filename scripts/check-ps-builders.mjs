#!/usr/bin/env node
/**
 * check-ps-builders — reports PowerShell command/script construction that
 * relies on string interpolation instead of the safe runner
 * (src/platform/win/ps.ts: static script + CU_ARGS env channel).
 *
 * Usage:
 *   node scripts/check-ps-builders.mjs          # warn only (exit 0)
 *   node scripts/check-ps-builders.mjs --strict # exit 1 when findings exist
 *
 * Rules (line-oriented heuristic, deterministic, no dependencies):
 *   1. Direct invocation: a child_process spawn-family call on a line that
 *      mentions "powershell" and carries a template literal containing
 *      ${...} interpolation (e.g. execSync(`powershell ... ${x}`)).
 *   2. Script construction: a line with PowerShell syntax markers that
 *      interpolates a non-constant ${...} value (constants spelled
 *      ${ALL_CAPS} are considered static and skipped).
 *
 * This is a tripwire for migration to the safe runner, not a parser: it aims
 * for high signal and low false positives on this codebase.
 */

import {readdirSync, readFileSync} from 'node:fs';
import {
	dirname, join, relative, sep,
} from 'node:path';
import {fileURLToPath} from 'node:url';

const USAGE = 'usage: node scripts/check-ps-builders.mjs [--strict]';

const cliArgs = process.argv.slice(2);
const strict = cliArgs.includes('--strict');
for (const arg of cliArgs) {
	if (arg !== '--strict') {
		console.error(`check-ps-builders: unknown argument '${arg}'`);
		console.error(USAGE);
		process.exit(2);
	}
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = join(repoRoot, 'src');

/** ── detection patterns ─────────────────────────────────────────────── */

const SPAWN_CALL_RE = /\b(?:execSync|execFileSync|execFile|exec|spawnSync|spawn)\s*\(/;
const SPAWN_CALL_TEMPLATE_RE = /\b(?:execSync|execFileSync|execFile|exec|spawnSync|spawn)\s*\(\s*`/;
const POWERSHELL_TOKEN_RE = /\bpowershell(?:\.exe)?\b/i;

/** `${CONST_NAME}` — compile-time constants are the safe pattern. */
const ALL_CAPS_INTERP_RE = /^\$\{[A-Z][A-Z0-9_]*\}$/;

/** Line shapes that indicate we are inside PowerShell script text. */
const PS_MARKER_RE = new RegExp([
	'^\\s*\\$[A-Za-z_][A-Za-z0-9_]*\\s*=(?!=)', // $var = ...
	'^\\s*\\$[A-Za-z_][A-Za-z0-9_.]*\\s*\\(', // $obj.Method(
	'\\$ErrorActionPreference\\b',
	'\\[[A-Za-z0-9.]+\\]::', // [System.Text.Encoding]::
	'\\bAdd-Type\\b',
	'\\b[A-Z][A-Za-z]+-[A-Z][A-Za-z0-9]+\\b', // Cmdlet-Name
].join('|'));

/** ── helpers ────────────────────────────────────────────────────────── */

/**
 * Extracts `${...}` template interpolation tokens from a line,
 * tracking brace depth so nested braces stay inside one token.
 */
function findInterpolations(line) {
	const tokens = [];
	let cursor = 0;
	while (cursor < line.length) {
		const start = line.indexOf('${', cursor);
		if (start === -1) {
			break;
		}

		let depth = 0;
		let end = line.length;
		for (let i = start + 2; i < line.length; i++) {
			const ch = line[i];
			if (ch === '{') {
				depth += 1;
			} else if (ch === '}') {
				if (depth === 0) {
					end = i + 1;
					break;
				}

				depth -= 1;
			}
		}

		tokens.push(line.slice(start, end));
		cursor = end;
		if (end >= line.length) {
			break;
		}
	}

	return tokens;
}

function countChar(line, ch) {
	let count = 0;
	for (const c of line) {
		if (c === ch) {
			count += 1;
		}
	}

	return count;
}

function formatTokens(tokens) {
	const shown = tokens.slice(0, 3).map((t) => (t.length > 60 ? `${t.slice(0, 57)}…` : t));
	const suffix = tokens.length > 3 ? ` (+${tokens.length - 3} more)` : '';
	return shown.join(', ') + suffix;
}

/** Recursively lists .ts files under dir, in a deterministic order. */
function listTsFiles(dir) {
	const out = [];
	let entries;
	try {
		entries = readdirSync(dir, {withFileTypes: true});
	} catch {
		return out;
	}

	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...listTsFiles(full));
		} else if (entry.isFile() && entry.name.endsWith('.ts')) {
			out.push(full);
		}
	}

	return out;
}

/** True when a spawn-family call on this line opens a `powershell` command template. */
function isTemplateCommandInvocation(line) {
	const match = SPAWN_CALL_TEMPLATE_RE.exec(line);
	if (!match) {
		return false;
	}

	const afterBacktick = line.slice(match.index + match[0].length);
	const firstWord = /^[ \t]*([\w.-]+)/.exec(afterBacktick);
	return firstWord !== null && /^powershell(\.exe)?$/i.test(firstWord[1]);
}

/** ── per-file scan ──────────────────────────────────────────────────── */

function scanFile(file) {
	const findings = [];
	const relativePath = relative(repoRoot, file).split(sep).join('/');

	let source;
	try {
		source = readFileSync(file, 'utf8');
	} catch (err) {
		console.error(`check-ps-builders: cannot read ${relativePath}: ${err.message}`);
		process.exitCode = 2;
		return findings;
	}

	const lines = source.split(/\r?\n/);

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];

		// Rule 1: direct PowerShell invocation with an interpolated template.
		if (SPAWN_CALL_RE.test(line) && POWERSHELL_TOKEN_RE.test(line) && line.includes('`')) {
			let tokens = findInterpolations(line);
			if (isTemplateCommandInvocation(line) && countChar(line, '`') % 2 === 1) {
				// Command template continues on following lines; collect those too.
				for (let k = i + 1; k < lines.length && k <= i + 100; k++) {
					tokens = tokens.concat(findInterpolations(lines[k]));
					// eslint-disable-next-line max-depth -- line-by-line template-literal scan needs the nesting
					if (countChar(lines[k], '`') % 2 === 1) {
						break;
					}
				}
			}

			if (tokens.length > 0) {
				findings.push({
					file: relativePath,
					line: i + 1,
					message: `direct PowerShell invocation with interpolated command: ${formatTokens(tokens)}`,
				});
				continue;
			}
		}

		// Rule 2: dynamic values interpolated into PowerShell script text.
		if (line.includes('${') && PS_MARKER_RE.test(line)) {
			const dynamic = findInterpolations(line).filter((token) => !ALL_CAPS_INTERP_RE.test(token));
			if (dynamic.length > 0) {
				findings.push({
					file: relativePath,
					line: i + 1,
					message: `interpolated value inside PowerShell script template: ${formatTokens(dynamic)}`,
				});
			}
		}
	}

	return findings;
}

/** ── main ───────────────────────────────────────────────────────────── */

const files = listTsFiles(srcRoot);
if (files.length === 0) {
	console.error(`check-ps-builders: no .ts files found under ${srcRoot}`);
	process.exit(2);
}

const findings = [];
for (const file of files) {
	findings.push(...scanFile(file));
}

if (findings.length === 0) {
	console.log(`check-ps-builders: OK — no interpolated PowerShell builders found (${files.length} files scanned).`);
	process.exit(0);
}

for (const {file, line, message} of findings) {
	console.log(`warn ${file}:${line} ${message}`);
}

const fileCount = new Set(findings.map((f) => f.file)).size;
console.log(`check-ps-builders: ${findings.length} finding(s) across ${fileCount} file(s) (${files.length} files scanned).`);

if (strict) {
	console.log('check-ps-builders: failing due to --strict.');
	process.exit(1);
}
