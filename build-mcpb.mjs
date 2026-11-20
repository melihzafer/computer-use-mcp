import {spawnSync} from 'node:child_process';
import {
	existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';

const SHARP_PACKAGES = [
	'@img/sharp-darwin-arm64',
	'@img/sharp-libvips-darwin-arm64',
	'@img/sharp-darwin-x64',
	'@img/sharp-libvips-darwin-x64',
	'@img/sharp-linux-x64',
	'@img/sharp-libvips-linux-x64',
	'@img/sharp-win32-x64',
];

const ARCHIVE_ENTRIES = [
	'manifest.json',
	'icon.png',
	'dist/',
	'node_modules/',
	'package.json',
	'README.md',
	'LICENSE',
];

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {stdio: 'inherit', ...options});
	if (result.error) {
		throw result.error;
	}

	if (result.status !== 0) {
		throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`);
	}
}

function npm(args) {
	// npm is a .cmd shim on Windows, so it needs shell resolution there.
	run('npm', args, {shell: process.platform === 'win32'});
}

function deleteTypeScriptFiles(directory) {
	if (!existsSync(directory)) {
		return;
	}

	for (const entry of readdirSync(directory, {withFileTypes: true})) {
		const entryPath = `${directory}/${entry.name}`;
		if (entry.isDirectory()) {
			deleteTypeScriptFiles(entryPath);
		} else if (entry.isFile() && entry.name.endsWith('.ts')) {
			rmSync(entryPath, {force: true});
		}
	}
}

function createArchive() {
	rmSync('computer-use-mcp.mcpb', {force: true});

	if (process.platform !== 'win32') {
		// Matches the proven shell path exactly, including --no-dir-entries.
		run('zip', ['--recurse-paths', '--no-dir-entries', 'computer-use-mcp.mcpb', ...ARCHIVE_ENTRIES]);
		return;
	}

	// Windows GitHub runners have no zip; Compress-Archive ships with PowerShell.
	// Literal paths keep the same root-level layout as the zip (no wrapping folder).
	// Compress-Archive only accepts .zip, so write that and rename to .mcpb afterwards.
	const zipPath = 'computer-use-mcp.zip';
	rmSync(zipPath, {force: true});
	const paths = ARCHIVE_ENTRIES.map((entry) => `'${entry.replace(/\/$/, '')}'`).join(', ');
	try {
		run('powershell.exe', [
			'-NoProfile',
			'-NonInteractive',
			'-Command',
			`$ErrorActionPreference = 'Stop'; Compress-Archive -LiteralPath @(${paths}) -DestinationPath '${zipPath}' -Force`,
		]);
		renameSync(zipPath, 'computer-use-mcp.mcpb');
	} finally {
		rmSync(zipPath, {force: true});
	}
}

let version;
let manifestChanged = false;
let productionDependencies = false;

try {
	console.log('Building project...');
	npm(['run', 'build']);

	console.log('Updating manifest version...');
	version = JSON.parse(readFileSync('package.json', 'utf8')).version;
	const manifest = readFileSync('manifest.json', 'utf8');
	writeFileSync('manifest.json', manifest.replaceAll('{{VERSION}}', version));
	manifestChanged = true;

	console.log('Removing devDependencies and types from node_modules...');
	rmSync('node_modules', {recursive: true, force: true});
	npm(['ci', '--omit=dev', '--audit', 'false', '--fund', 'false']);
	productionDependencies = true;

	// sharp uses optional deps that only install for the current platform.
	// --force bypasses platform checks so every platform's binary is bundled.
	console.log('Installing cross-platform sharp binaries...');
	npm([
		'install',
		'--no-save',
		'--force',
		'--audit',
		'false',
		'--fund',
		'false',
		...SHARP_PACKAGES,
	]);

	deleteTypeScriptFiles('node_modules');

	console.log('Creating MCPB package...');
	createArchive();
} finally {
	if (manifestChanged) {
		console.log('Restoring manifest template...');
		writeFileSync('manifest.json', readFileSync('manifest.json', 'utf8').replaceAll(version, '{{VERSION}}'));
	}

	if (productionDependencies) {
		console.log('Restoring node_modules...');
		npm(['ci', '--audit', 'false', '--fund', 'false']);
	}
}

const {size} = statSync('computer-use-mcp.mcpb');
console.log(`\nMCPB package created: computer-use-mcp.mcpb (${(size / 1024 / 1024).toFixed(1)} MB)`);
