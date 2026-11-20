import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {Platform, PolicyConfig} from '../core/types.js';
import {createPolicyAwareServer, LEGACY_DEFAULT_POLICY, type ToolRegistrar} from '../core/serverProxy.js';
import {registerComputer} from './computer.js';
import {registerWindowTools} from './window.js';
import {registerApps} from './apps.js';
import {registerClipboard} from './clipboard.js';
import {registerSystem} from './system.js';
import {registerBatch} from './batch.js';
import {registerUia} from './uia.js';
import {registerOcr} from './ocr.js';
import {registerDisplays} from './displays.js';
import {registerMacros} from './macros.js';
import {registerDesktopState} from './state.js';
import {registerWaitFor} from './waitfor.js';
import {registerAnnotatedScreenshot} from './annotate.js';
import {registerFormTools} from './forms.js';
import {registerVirtualDesktop} from './vdesktop.js';
import {registerShell} from './shell.js';
import {registerProcess} from './process.js';
import {registerNotify} from './notify.js';
import {registerRegistry} from './registry.js';
import {registerFileSystem} from './fs.js';
import {registerWebScrape} from './web.js';
import {registerBrowser} from './browser.js';
import {registerSnapshot} from './snapshot.js';
import {registerAct} from './act.js';
import {registerWait} from './wait.js';

/**
 * Registration options for {@link registerAll}.
 *
 * - `policy` supplied: the policy-aware proxy filters the surface —
 *   toolset membership, the run_powershell / file_system / browser_eval
 *   enable flags and the platform all apply (`registerCataloguedTool`).
 * - `policy` absent: the LEGACY default applies — the unrestricted
 *   {@link LEGACY_DEFAULT_POLICY} keeps the behaviour-parity surface
 *   (all 37 catalogued tools, platform permitting), NOT the loader's
 *   core-only standard default. The explicit-policy test in
 *   `tools/index.test.ts` documents the filtered surface.
 */
export type RegisterAllOptions = {
	policy?: PolicyConfig | undefined;
	/** Platform filter override; defaults to `process.platform`. */
	platform?: Platform | undefined;
};

export function registerAll(server: McpServer, options?: RegisterAllOptions): void {
	const registrar: ToolRegistrar = createPolicyAwareServer(server, {
		policy: options?.policy ?? LEGACY_DEFAULT_POLICY,
		platform: options?.platform ?? (process.platform as Platform),
	});

	// Registration bridge: the tool modules are typed against the SDK's
	// McpServer, and the proxy implements exactly the registerTool surface
	// they use — the widening is safe by construction and happens only
	// here, at the single seam between M2's call sites and the interceptor.
	const target = registrar as unknown as McpServer;

	registerComputer(target);
	registerWindowTools(target);
	registerApps(target);
	registerClipboard(target);
	registerSystem(target);
	registerBatch(target);
	registerUia(target);
	registerOcr(target);
	registerDisplays(target);
	registerMacros(target);
	registerDesktopState(target);
	registerWaitFor(target);
	registerAnnotatedScreenshot(target);
	registerFormTools(target);
	registerVirtualDesktop(target);
	registerShell(target);
	registerProcess(target);
	registerNotify(target);
	registerRegistry(target);
	registerFileSystem(target);
	registerWebScrape(target);
	registerBrowser(target);
	// M5b refs-first trio, after registerBrowser — the committed order is
	// TOOL_NAMES: …browser_eval, snapshot, act, wait. Win32-only per the
	// catalog; the policy-aware proxy skips them elsewhere.
	registerSnapshot(target);
	registerAct(target);
	registerWait(target);
}
