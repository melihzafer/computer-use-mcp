/**
 * manifest.json: every user_config flag must be mapped into the server
 * process env (mcp_config.env); otherwise the desktop-extension settings
 * never reach the server and the toggles are silently ignored.
 */
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

type Manifest = {
	server: {mcp_config: {env?: Record<string, string>}};
	user_config: Record<string, unknown>;
};

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')) as Manifest;

describe('manifest.json user_config -> env mapping', () => {
	it('maps every user_config key to the env var of the same name', () => {
		const {env} = manifest.server.mcp_config;
		expect(env).toBeDefined();
		for (const key of Object.keys(manifest.user_config)) {
			expect(env?.[key], key).toBe(`\${user_config.${key}}`);
		}
	});

	it('maps COMPUTER_USE_ENABLE_RECORDING specifically', () => {
		expect(manifest.server.mcp_config.env?.COMPUTER_USE_ENABLE_RECORDING)
		// eslint-disable-next-line no-template-curly-in-string -- literal manifest placeholder
			.toBe('${user_config.COMPUTER_USE_ENABLE_RECORDING}');
	});
});
