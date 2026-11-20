import {spawn} from 'node:child_process';

const run = (command, args, options = {}) => new Promise((resolve, reject) => {
	const child = spawn(command, args, {stdio: 'inherit', ...options});
	child.on('error', reject);
	child.on('exit', (code, signal) => resolve({code, signal}));
});

// npm is a .cmd shim on Windows, so it needs shell resolution there.
const build = await run('npm', ['run', 'build'], {
	shell: process.platform === 'win32',
});
if (build.code !== 0) {
	process.exit(build.code ?? 1);
}

const server = await run(process.execPath, ['dist/main.js'], {
	env: {...process.env, MCP_TRANSPORT: 'http'},
});
process.exit(server.code ?? 1);
