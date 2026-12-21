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
import {makeWorkflowEvaluator} from './workflow.evaluate.js';
import {registerBrowser} from './browser.js';
import {registerSnapshot} from './snapshot.js';
import {registerAct} from './act.js';
import {registerWait} from './wait.js';
import {registerWorkflowTools} from './workflow.js';
import {registerCdpTools} from '../browser/cdpTools.js';
import {
	compatModeFromEnv,
	registerConsolidatedV2,
	recordHandlers,
	visibleV1Aliases,
} from './v2/consolidated.js';
import {toolError} from '../core/errors.js';
import type {CatalogToolHandler} from '../core/register.js';
import {assertActionAllowed} from '../utils/guard.js';
import type {WorkflowToolExecutor} from '../workflows/runner.js';
import {resolveTarget, type TargetRungs} from '../workflows/targets.js';

// ─── The workflow step executor (M8.1) ──────────────────────────────────────────

/**
 * The target ladder {@link makeWorkflowExecutor} wires: the coord rung
 * ONLY. A recorded coord spec IS the screen point, so that rung cannot
 * fail; uia / cdp / ocr specs fail closed as "no resolver wired" —
 * replaying them against the live UIA/CDP/OCR backends is future
 * wiring, and a target this executor cannot resolve fails the step
 * instead of guessing.
 */
const COORD_ONLY_RUNGS: TargetRungs = {
	coord: async (spec) => ({point: {x: spec.x, y: spec.y}, detail: 'the recorded screen point'}),
};

/**
 * Build the {@link WorkflowToolExecutor} that routes workflow_run steps
 * onto the CAPTURED v1 handlers ({@link recordHandlers}'s map) — the same
 * routing property the consolidated v2 adapters rely on: every platform,
 * policy and guard fix inside a v1 handler lands in workflow replay
 * unchanged. Per step, in order:
 *
 * - `assertActionAllowed(tool, action)` first: one step is one real tool
 *   call, so the effective policy gates it exactly as a direct call
 *   (blockedActions, the observe profile, the capability tiers) — and a
 *   denial throws before anything is touched.
 * - Fail closed on a missing capture: a step naming a tool whose module
 *   never registered (a workflow_* / cdp_* / v2 name, drift, an
 *   unregistered alias) is host wiring damage, never a silent skip.
 * - Merge `action` into the forwarded args, so the v1 handler sees the
 *   same flat arguments a direct caller would pass.
 * - Resolve `target` through the coord-only ladder: the resolved point
 *   is forwarded as `coordinate: [x, y]` — the pixel vocabulary every
 *   input tool already speaks. A target with no usable coord spec throws
 *   a typed INVALID_INPUT error carrying the ladder's per-rung reasons.
 * - Dispatch `handler(forward, {})`: the captured handlers own their own
 *   audit records, platform dispatch and fencing; their resolved value
 *   becomes the run's last result for expect/if predicates.
 *
 * Every executor failure is a typed {@link ToolError} thrown in the tool
 * layer's voice (the runner converts a rejection into the step's typed
 * STEP_FAILED detail); a dispatched handler's own throws propagate
 * unchanged.
 */
export function makeWorkflowExecutor(handlers: ReadonlyMap<string, CatalogToolHandler>): WorkflowToolExecutor {
	return async (call) => {
		assertActionAllowed(call.tool, call.action);

		const handler = handlers.get(call.tool);
		if (handler === undefined) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError(
				'INTERNAL',
				`The '${call.tool}' handler behind this workflow step is unavailable.`,
				{hint: `Workflow steps dispatch to the registered v1 tool names (e.g. computer, clipboard_write, clipboard_read, manage_window, list_windows, open_application, system_info, computer_batch), not the consolidated v2 names (window, app, clipboard, system, batch). Use one of those instead of '${call.tool}'.`},
			);
		}

		// The v1 handlers take one flat argument object; the step's action
		// merges in exactly where a direct caller would put it.
		const forward: Record<string, unknown> = {...call.args};
		if (call.action !== undefined) {
			forward.action = call.action;
		}

		if (call.target !== undefined) {
			const resolved = await resolveTarget(call.target, COORD_ONLY_RUNGS);
			if (!resolved.ok) {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'INVALID_INPUT',
					`The step target could not be resolved: ${resolved.error.message}`,
					{hint: resolved.error.hint},
				);
			}

			// Only the coord rung is wired, so every success carries a
			// screen point; the rung check is the type-level witness of
			// that (a different rung here would be wiring drift, never
			// step data).
			if (resolved.target.rung !== 'coord') {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'INTERNAL',
					`The target ladder resolved a workflow step target through an unexpected rung ('${resolved.target.rung}'); only 'coord' is wired.`,
				);
			}

			forward.coordinate = [resolved.target.point.x, resolved.target.point.y];
		}

		// Dispatch: the captured handler owns the audit record, platform
		// dispatch and fencing; its resolved value becomes the run's last
		// result for expect/if predicates.
		return handler(forward, {});
	};
}

/**
 * Registration options for {@link registerAll}.
 *
 * - `policy` supplied: the policy-aware proxy filters the surface —
 *   toolset membership, the run_powershell / file_system / browser_eval
 *   enable flags and the platform all apply (`registerCataloguedTool`).
 *   The five M7.2 consolidated v2 tools and the seven M8 workflow/CDP
 *   tools filter by the same rule; the v1 aliases of an enabled v2 tool
 *   stay registered (nothing is deleted).
 * - `policy` absent: the LEGACY default applies — the unrestricted
 *   {@link LEGACY_DEFAULT_POLICY} keeps the behaviour-parity surface
 *   (all 49 catalogued tools, platform permitting), NOT the loader's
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

	// M8.1: the four workflow_* tools, after the consolidated v2 tools
	// exactly as TOOL_NAMES commits. workflow_run's executor is the
	// bridge above — every step is one policy-checked dispatch onto a
	// captured v1 handler. The adapter registers through the same
	// policy-aware registrar (the single-seam widening the v1 bridge
	// above documents), so catalog metadata, platform/toolset filtering,
	// the M6 confirm broker and the optional rate limiter apply
	// unchanged; its handler is NOT captured, so workflow steps stay on
	// the v1 surface (a step naming workflow_run fails closed, never
	// recurses).
	registerWorkflowTools(
		registrar as unknown as McpServer,
		{executor: makeWorkflowExecutor(recording.handlers), evaluate: makeWorkflowEvaluator(recording.handlers)},
	);

	// M8.3: the three win32-only cdp_* tools close the committed order.
	// Same policy-aware registrar, same not-captured rule — the policy
	// proxy skips them off-Windows exactly as it does every other
	// platform-declared catalog entry.
	registerCdpTools(registrar as unknown as McpServer);

	// M7.3 / M8.5: the v1 alias count at startup — the operator-visible
	// sign of which compatibility surface is on. The count mirrors what the
	// proxy actually registered for the alias set under this policy, on
	// this platform and in this compat mode (stderr, not stdout: stdio
	// transport owns stdout).
	const aliasCount = visibleV1Aliases(policy, platform, compat).length;
	console.error(`computer-use-mcp: registered ${aliasCount} v1 aliases (compat=${compat})`);
}
