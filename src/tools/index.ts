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
import {
	compatModeFromEnv,
	registerConsolidatedV2,
	recordHandlers,
	visibleV1Aliases,
} from './v2/consolidated.js';

/**
 * Registration options for {@link registerAll}.
 *
 * - `policy` supplied: the policy-aware proxy filters the surface —
 *   toolset membership, the run_powershell / file_system / browser_eval
 *   enable flags and the platform all apply (`registerCataloguedTool`).
 *   The five M7.2 consolidated v2 tools filter by the same rule; the
 *   v1 aliases of an enabled v2 tool stay registered (nothing is
 *   deleted).
 * - `policy` absent: the LEGACY default applies — the unrestricted
 *   {@link LEGACY_DEFAULT_POLICY} keeps the behaviour-parity surface
 *   (all 42 catalogued tools, platform permitting), NOT the loader's
 *   core-only standard default. The explicit-policy test in
 *   `tools/index.test.ts` documents the filtered surface.
 * - `COMPUTER_USE_COMPAT`: M8.5 off switch. `v1` (the 2.0.x default)
 *   registers the seven deprecated v1 aliases; `off` / `none` / `0`
 *   hides them from tools/list while the five v2 tools always stay.
 *   Handlers are still captured for the v2 adapters either way, and the
 *   catalog is never mutated.
 */
export type RegisterAllOptions = {
	policy?: PolicyConfig | undefined;
	/** Platform filter override; defaults to `process.platform`. */
	platform?: Platform | undefined;
};

export function registerAll(server: McpServer, options?: RegisterAllOptions): void {
	const policy: PolicyConfig = options?.policy ?? LEGACY_DEFAULT_POLICY;
	const platform: Platform = options?.platform ?? (process.platform as Platform);

	const registrar: ToolRegistrar = createPolicyAwareServer(server, {policy, platform});

	// M8.5: read COMPUTER_USE_COMPAT once per registration. `v1` (the 2.0.x
	// default) keeps the aliases; `off`/`none`/`0` hides them at the single
	// recording seam below (handlers are still captured for v2 routing).
	const compat = compatModeFromEnv();

	// M7.2 handler capture: the v1 modules register through a recording
	// proxy that forwards every call to the policy-aware proxy untouched
	// (platform/toolset/flag visibility, catalog metadata and the M6
	// guards all stay downstream) while storing the handler by name —
	// before any filtering, so the v2 adapters can always reach them.
	const recording = recordHandlers(registrar, compat);

	// Registration bridge: the tool modules are typed against the SDK's
	// McpServer, and the recording proxy implements exactly the
	// registerTool surface they use — the widening is safe by
	// construction and happens only here, at the single seam between
	// M2's call sites and the interceptor.
	const target = recording as unknown as McpServer;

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

	// M7.2: the five consolidated v2 tools, after every v1 tool exactly
	// as TOOL_NAMES commits. They route onto the captured v1 handlers
	// through the same policy-aware registrar, so catalog metadata, the
	// M6 confirm broker and the optional rate limiter apply unchanged.
	registerConsolidatedV2(registrar, recording.handlers);

	// M7.3 / M8.5: the v1 alias count at startup — the operator-visible
	// sign of which compatibility surface is on. The count mirrors what the
	// proxy actually registered for the alias set under this policy, on
	// this platform and in this compat mode (stderr, not stdout: stdio
	// transport owns stdout).
	const aliasCount = visibleV1Aliases(policy, platform, compat).length;
	console.error(`computer-use-mcp: registered ${aliasCount} v1 aliases (compat=${compat})`);
}
