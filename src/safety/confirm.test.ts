/**
 * M6 / WS6.1 expectations for the destructive-action consent broker:
 *
 * - the NARROW confirm set — process kill, file write, run_powershell,
 *   browser_eval, browser navigation — and nothing else (window close is
 *   deliberately outside it);
 * - `confirmMode`: `allow` never asks (v1 parity), `deny` refuses the set
 *   outright as `POLICY_DENIED`, `elicit` asks and fails closed on
 *   decline, cancel, unchecked approve, thrown/timed-out elicitation,
 *   unsupported client and missing surface — never allow on error;
 * - grants remembered for the server process, scoped to `tool:action` +
 *   verbatim target (pid 4242 never covers pid 9999, one path never
 *   covers another), with an allowed browser navigation auto-remembering
 *   its ORIGIN so only new origins ask;
 * - message/target extraction (command, expression, path, pid/name,
 *   origin) and the elicitation-surface unwrap.
 *
 * The surface is a scripted fake; the decision under test is the real
 * one from safety/confirm.ts, framework-light by design.
 */

import {describe, expect, it} from 'vitest';
import type {ClientCapabilities, ElicitRequestFormParams, ElicitResult} from '@modelcontextprotocol/sdk/types.js';
import type {ConfirmMode, PolicyConfig} from '../core/types.js';
import {
	type ConfirmCall, type ConfirmDenialCode, type ConfirmGrants, type ConfirmVerdict, confirm,
	confirmMessage, confirmTarget, createConfirmBroker, createConfirmGrants, type ElicitationSurface,
	elicitationSurfaceOf, isConfirmRequired,
} from './confirm.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Minimal policy literal; only the confirm mode under test varies. */
function makePolicy(confirmMode: ConfirmMode): PolicyConfig {
	return {
		profile: 'standard',
		toolsets: ['all'],
		allowedApps: [],
		blockedActions: [],
		enableShell: true,
		enableFs: true,
		enableBrowserEval: true,
		enableRecording: true,
		auditMode: 'best-effort',
		allowLocalUrls: false,
		allowPrivateHosts: false,
		confirmMode,
		warnings: [],
	};
}

/** What the scripted surface records for one elicitation call. */
type RecordedElicitation = {
	params: ElicitRequestFormParams;
	options: {timeout?: number} | undefined;
};

/**
 * A scripted elicitation surface: every call is recorded and answered
 * from `reply`; capabilities default to elicitation-capable unless the
 * `capabilities` override defuses them.
 */
function makeSurface(
	reply: () => ElicitResult | Promise<ElicitResult>,
	options?: {capabilities?: ClientCapabilities | undefined},
): {surface: ElicitationSurface; calls: RecordedElicitation[]} {
	const calls: RecordedElicitation[] = [];
	const surface: ElicitationSurface = {
		async elicitInput(params, elicitOptions) {
			calls.push({params, options: elicitOptions});
			return reply();
		},
		getClientCapabilities: () => options?.capabilities ?? {elicitation: {}},
	};

	return {surface, calls};
}

/** The canonical destructive call: run_powershell aiming at a command. */
function shellCall(policy: PolicyConfig, grants: ConfirmGrants, extra: Partial<ConfirmCall> = {}): ConfirmCall {
	return {
		server: undefined,
		tool: 'run_powershell',
		action: undefined,
		target: 'Get-Process',
		policy,
		grants,
		...extra,
	};
}

/** Assert a refusal carries exactly the expected code and reason. */
function expectDenial(verdict: ConfirmVerdict, code: ConfirmDenialCode, reason: string): void {
	expect(verdict).toEqual({allow: false, code, reason});
}

// ─── The confirm set ────────────────────────────────────────────────────────────

describe('isConfirmRequired', () => {
	it('classifies exactly the five M6 confirm-set members', () => {
		expect(isConfirmRequired('run_powershell', undefined)).toBe(true);
		expect(isConfirmRequired('browser_eval', undefined)).toBe(true);
		expect(isConfirmRequired('browser_navigate', undefined)).toBe(true);
		expect(isConfirmRequired('manage_process', 'kill')).toBe(true);
		expect(isConfirmRequired('file_system', 'write')).toBe(true);
	});

	it('keeps everything else outside the set — including window close', () => {
		expect(isConfirmRequired('manage_process', 'list')).toBe(false);
		expect(isConfirmRequired('file_system', 'read')).toBe(false);
		// Window close is deliberately NOT in the set (the M6 plan).
		expect(isConfirmRequired('manage_window', 'close')).toBe(false);
		expect(isConfirmRequired('clipboard_read', undefined)).toBe(false);
		expect(isConfirmRequired('never_heard_of_it', undefined)).toBe(false);
	});

	it('matches tool and action case-insensitively', () => {
		expect(isConfirmRequired('RUN_POWERSHELL', undefined)).toBe(true);
		expect(isConfirmRequired('Manage_Process', 'KILL')).toBe(true);
		expect(isConfirmRequired('File_System', 'Write')).toBe(true);
		expect(isConfirmRequired('Manage_Process', 'List')).toBe(false);
	});
});

// ─── Target extraction ──────────────────────────────────────────────────────────

describe('confirmTarget', () => {
	it('extracts what each confirm-set call aims at', () => {
		expect(confirmTarget('run_powershell', undefined, {command: 'Get-Process'})).toBe('Get-Process');
		expect(confirmTarget('browser_eval', undefined, {expression: 'document.title'})).toBe('document.title');
		expect(confirmTarget('file_system', 'write', {path: 'C:\\tmp\\a.txt'})).toBe('C:\\tmp\\a.txt');
		expect(confirmTarget('manage_process', 'kill', {pid: 4242})).toBe('4242');
		// A numeric pid wins over the name…
		expect(confirmTarget('manage_process', 'kill', {pid: 4242, name: 'chrome'})).toBe('4242');
		// …and the name is the fallback without one.
		expect(confirmTarget('manage_process', 'kill', {name: 'chrome'})).toBe('chrome');
	});

	it('reduces a navigation URL to its origin', () => {
		expect(confirmTarget('browser_navigate', undefined, {url: 'https://example.com/a/b?x=1'})).toBe('https://example.com');
		// Unparseable stays verbatim: a grant can only match the exact
		// same spelling — over-prompting, never over-allowing.
		expect(confirmTarget('browser_navigate', undefined, {url: 'not a url'})).toBe('not a url');
	});

	it('stays undefined outside the set or without the identifying argument', () => {
		expect(confirmTarget('manage_process', 'list', {pid: 4242})).toBeUndefined();
		expect(confirmTarget('file_system', 'read', {path: 'C:\\tmp\\a.txt'})).toBeUndefined();
		expect(confirmTarget('run_powershell', undefined, {})).toBeUndefined();
		expect(confirmTarget('run_powershell', undefined, {command: 42})).toBeUndefined();
		expect(confirmTarget('manage_process', 'kill', {})).toBeUndefined();
		// Window close is outside the set — nothing to scope.
		expect(confirmTarget('manage_window', 'close', {title: 'Notepad'})).toBeUndefined();
	});
});

// ─── Message extraction ──────────────────────────────────────────────────────────

describe('confirmMessage', () => {
	it('names the tool (and action) and appends the target on its own line', () => {
		expect(confirmMessage('run_powershell', undefined, 'Get-Process')).toBe('Allow computer-use-mcp to run \'run_powershell\'?\nTarget: Get-Process');
		expect(confirmMessage('file_system', 'write', 'C:\\tmp\\a.txt')).toBe('Allow computer-use-mcp to run \'file_system:write\'?\nTarget: C:\\tmp\\a.txt');
	});

	it('omits the target line when there is nothing to aim at', () => {
		expect(confirmMessage('browser_eval', undefined, undefined)).toBe('Allow computer-use-mcp to run \'browser_eval\'?');
	});

	it('caps a long target so a command cannot flood the dialog', () => {
		const long = 'x'.repeat(300);
		const message = confirmMessage('run_powershell', undefined, long);
		expect(message).toBe(`Allow computer-use-mcp to run 'run_powershell'?\nTarget: ${'x'.repeat(240)}…`);
	});
});

// ─── Grant store ─────────────────────────────────────────────────────────────────

describe('createConfirmGrants', () => {
	it('matches tool and action case-insensitively but the target verbatim', () => {
		const grants = createConfirmGrants();
		grants.remember('File_System', 'Write', 'C:\\data\\report.txt');
		expect(grants.has('file_system', 'write', 'C:\\data\\report.txt')).toBe(true);
		expect(grants.has('FILE_SYSTEM', 'WRITE', 'C:\\data\\report.txt')).toBe(true);
		// Verbatim target: another spelling is another grant.
		expect(grants.has('file_system', 'write', 'c:\\data\\report.txt')).toBe(false);
		expect(grants.has('file_system', 'write', 'C:\\data\\other.txt')).toBe(false);
	});

	it('never matches an undefined target against a concrete one — no wildcards', () => {
		const grants = createConfirmGrants();
		grants.remember('run_powershell', undefined, undefined);
		expect(grants.has('run_powershell', undefined, undefined)).toBe(true);
		expect(grants.has('run_powershell', undefined, 'Get-Process')).toBe(false);

		grants.remember('manage_process', 'kill', '4242');
		expect(grants.has('manage_process', 'kill', undefined)).toBe(false);
		expect(grants.has('manage_process', 'list', '4242')).toBe(false);
	});

	it('counts distinct grants', () => {
		const grants = createConfirmGrants();
		expect(grants.size()).toBe(0);
		grants.remember('run_powershell', undefined, 'Get-Process');
		grants.remember('run_powershell', undefined, 'Get-Process');
		expect(grants.size()).toBe(1);
		grants.remember('run_powershell', undefined, 'whoami');
		expect(grants.size()).toBe(2);
	});
});

// ─── Elicitation-surface unwrap ──────────────────────────────────────────────────

describe('elicitationSurfaceOf', () => {
	const surface: ElicitationSurface = {
		elicitInput: async () => ({action: 'accept'}),
		getClientCapabilities: () => undefined,
	};

	it('unwraps the inner Server of an McpServer', () => {
		const mcpServerLike = {registerTool: () => undefined, server: surface};
		expect(elicitationSurfaceOf(mcpServerLike)).toBe(surface);
	});

	it('takes a bare server as its own surface', () => {
		expect(elicitationSurfaceOf(surface)).toBe(surface);
	});

	it('yields undefined for a fake with neither shape', () => {
		// A recording fake has no inner .server and no elicitation
		// methods: the broker must treat it as "cannot elicit".
		expect(elicitationSurfaceOf({registerTool: () => undefined})).toBeUndefined();
		expect(elicitationSurfaceOf({server: {elicitInput: surface.elicitInput}})).toBeUndefined();
		expect(elicitationSurfaceOf({server: {}})).toBeUndefined();
		expect(elicitationSurfaceOf(undefined)).toBeUndefined();
		expect(elicitationSurfaceOf(null)).toBeUndefined();
	});
});

// ─── The decision: set membership and the allow/deny modes ────────────────────────

describe('confirm outside the elicit path', () => {
	it('allows calls outside the confirm set without asking, whatever the mode', async () => {
		const grants = createConfirmGrants();
		// Under 'deny' with no elicitation surface at all: outside the
		// set there is nothing to ask about.
		const read = await confirm(shellCall(makePolicy('deny'), grants, {tool: 'clipboard_read', target: undefined}));
		expect(read).toEqual({allow: true});
		const close = await confirm(shellCall(makePolicy('deny'), grants, {tool: 'manage_window', action: 'close', target: 'Untitled - Notepad'}));
		expect(close).toEqual({allow: true});
		expect(grants.size()).toBe(0);
	});

	it('confirmMode allow never asks (v1 parity)', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('allow'), grants, {server: surface}));
		expect(verdict).toEqual({allow: true});
		expect(calls).toHaveLength(0);
		expect(grants.size()).toBe(0);
	});

	it('confirmMode deny refuses the set outright as POLICY_DENIED', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('deny'), grants, {server: surface}));
		expectDenial(
			verdict,
			'POLICY_DENIED',
			'the effective policy sets confirmMode \'deny\', which refuses this destructive action without asking.'
			+ ' Enable it via the policy file (confirmMode elicit on an elicitation-capable client), or run a profile that permits it.',
		);
		expect(calls).toHaveLength(0);

		// A remembered grant never overrides an explicit deny.
		grants.remember('run_powershell', undefined, 'Get-Process');
		const remembered = await confirm(shellCall(makePolicy('deny'), grants, {server: surface}));
		expect(remembered.allow).toBe(false);
		expect(remembered.code).toBe('POLICY_DENIED');
		expect(calls).toHaveLength(0);
	});
});

// ─── The decision: elicit mode ───────────────────────────────────────────────────

describe('confirmMode elicit', () => {
	it('elicits the frozen approve/remember form', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'decline'}));
		await confirm(shellCall(makePolicy('elicit'), createConfirmGrants(), {server: surface}));
		expect(calls).toHaveLength(1);
		expect(calls[0]?.params.requestedSchema).toEqual({
			type: 'object',
			properties: {
				approve: {
					type: 'boolean',
					title: 'Approve',
					description: 'Allow this action to run.',
					default: true,
				},
				remember: {
					type: 'boolean',
					title: 'Remember this grant',
					description: 'Do not ask again for this tool and target in this server process.',
					default: false,
				},
			},
			required: ['approve'],
		});
	});

	it('uses the default message naming the tool and the target', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'decline'}));
		await confirm(shellCall(makePolicy('elicit'), createConfirmGrants(), {server: surface}));
		expect(calls[0]?.params.message).toBe('Allow computer-use-mcp to run \'run_powershell\'?\nTarget: Get-Process');
	});

	it('uses a caller-supplied message verbatim', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'decline'}));
		await confirm(shellCall(makePolicy('elicit'), createConfirmGrants(), {server: surface, message: 'Approve this shell command?'}));
		expect(calls[0]?.params.message).toBe('Approve this shell command?');
	});

	it('allows on accept and remembers the grant when the user ticks remember', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true, remember: true}}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expect(verdict).toEqual({allow: true});
		expect(grants.size()).toBe(1);

		// The remembered grant short-circuits the identical second call.
		const again = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expect(again).toEqual({allow: true});
		expect(calls).toHaveLength(1);
	});

	it('allows on accept without a remember tick but remembers nothing', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true, remember: false}}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expect(verdict).toEqual({allow: true});
		expect(grants.size()).toBe(0);

		// No grant: the identical call asks again.
		await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expect(calls).toHaveLength(2);
	});

	it('honors a caller-level remember opt-in', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface, remember: true}));
		expect(verdict).toEqual({allow: true});
		expect(grants.size()).toBe(1);

		const again = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expect(again).toEqual({allow: true});
		expect(calls).toHaveLength(1);
	});

	it('maps an accept without content as approved (Accept/Decline-only clients)', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept'}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expect(verdict).toEqual({allow: true});
		expect(calls).toHaveLength(1);
		expect(grants.size()).toBe(0);
	});

	it('fails closed on decline', async () => {
		const {surface} = makeSurface(() => ({action: 'decline'}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expectDenial(verdict, 'CONFIRM_REQUIRED', 'the user declined the confirmation.');
		expect(grants.size()).toBe(0);
	});

	it('fails closed on cancel', async () => {
		const {surface} = makeSurface(() => ({action: 'cancel'}));
		const verdict = await confirm(shellCall(makePolicy('elicit'), createConfirmGrants(), {server: surface}));
		expectDenial(verdict, 'CONFIRM_REQUIRED', 'the user dismissed the confirmation without deciding.');
	});

	it('fails closed on an unchecked approve', async () => {
		const {surface} = makeSurface(() => ({action: 'accept', content: {approve: false}}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expectDenial(verdict, 'CONFIRM_REQUIRED', 'the user left the approval unchecked.');
		expect(grants.size()).toBe(0);
	});

	it('fails closed when the elicitation throws or times out', async () => {
		const {surface, calls} = makeSurface(() => {
			throw new Error('Request timed out');
		});
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expectDenial(verdict, 'CONFIRM_REQUIRED', 'the confirmation request failed or timed out; consent was not granted, so the action is refused.');
		expect(grants.size()).toBe(0);
		expect(calls).toHaveLength(1);
	});

	it('fails closed when the client cannot elicit, without asking', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}), {capabilities: {}});
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface}));
		expectDenial(
			verdict,
			'CONFIRM_REQUIRED',
			'the connected client cannot be asked for confirmation (no elicitation support), and confirmMode \'elicit\' denies instead of assuming consent.'
			+ ' Use an elicitation-capable client, or set confirmMode \'allow\' only if unattended destructive actions are acceptable.',
		);
		expect(calls).toHaveLength(0);
		expect(grants.size()).toBe(0);
	});

	it('fails closed with no elicitation surface at all', async () => {
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: undefined}));
		expectDenial(
			verdict,
			'CONFIRM_REQUIRED',
			'the connected client cannot be asked for confirmation (no elicitation support), and confirmMode \'elicit\' denies instead of assuming consent.'
			+ ' Use an elicitation-capable client, or set confirmMode \'allow\' only if unattended destructive actions are acceptable.',
		);
	});
});

// ─── The decision: grant scoping ──────────────────────────────────────────────────

describe('confirm grants', () => {
	it('honors a remembered grant even when the client cannot be asked', async () => {
		const grants = createConfirmGrants();
		grants.remember('run_powershell', undefined, 'Get-Process');
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: undefined}));
		expect(verdict).toEqual({allow: true});
	});

	it('scopes grants to the exact tool:action + target', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true, remember: true}}));
		const grants = createConfirmGrants();
		const policy = makePolicy('elicit');
		const fileCall = {
			tool: 'file_system',
			action: 'write',
		} as const;

		// Remember one path…
		await confirm(shellCall(policy, grants, {server: surface, ...fileCall, target: 'C:\\tmp\\a.txt'}));
		// …so the same path is granted again without asking (any casing of
		// the tool:action; the target is verbatim).
		const again = await confirm(shellCall(policy, grants, {
			server: surface, tool: 'FILE_SYSTEM', action: 'Write', target: 'C:\\tmp\\a.txt',
		}));
		expect(again).toEqual({allow: true});
		expect(calls).toHaveLength(1);

		// …but another path — or another spelling of the same one — asks.
		await confirm(shellCall(policy, grants, {server: surface, ...fileCall, target: 'C:\\tmp\\b.txt'}));
		await confirm(shellCall(policy, grants, {server: surface, ...fileCall, target: 'c:\\tmp\\a.txt'}));
		expect(calls).toHaveLength(3);
		expect(grants.size()).toBe(3);

		// A grant remembered without a target never covers a concrete one.
		grants.remember('run_powershell', undefined, undefined);
		const concrete = await confirm(shellCall(policy, grants, {server: surface, target: 'whoami'}));
		expect(concrete).toEqual({allow: true});
		expect(calls).toHaveLength(4);
		// The wildcard-style grant never matched; the concrete call
		// elicited and remembered its own exact target (5 grants now:
		// three paths, the targetless one, 'whoami').
		expect(grants.size()).toBe(5);
	});

	it('auto-remembers the origin of an allowed browser navigation', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const grants = createConfirmGrants();
		const verdict = await confirm(shellCall(makePolicy('elicit'), grants, {server: surface, tool: 'browser_navigate', target: 'https://example.com'}));
		expect(verdict).toEqual({allow: true});
		expect(grants.has('browser_navigate', undefined, 'https://example.com')).toBe(true);
		expect(calls).toHaveLength(1);
	});
});

// ─── The broker adapter ──────────────────────────────────────────────────────────

describe('createConfirmBroker', () => {
	it('derives the target from the raw call args for the message', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const broker = createConfirmBroker({server: surface, policy: makePolicy('elicit')});

		const verdict = await broker({tool: 'run_powershell', args: {command: 'Remove-Item C:\\tmp'}});
		expect(verdict).toEqual({allow: true});
		expect(calls[0]?.params.message).toBe('Allow computer-use-mcp to run \'run_powershell\'?\nTarget: Remove-Item C:\\tmp');
	});

	it('forwards a caller-level remember opt-in from the raw args', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const grants = createConfirmGrants();
		const broker = createConfirmBroker({server: surface, policy: makePolicy('elicit'), grants});

		await broker({tool: 'run_powershell', args: {command: 'Get-Process', remember: true}});
		expect(calls).toHaveLength(1);

		const again = await broker({tool: 'run_powershell', args: {command: 'Get-Process'}});
		expect(again).toEqual({allow: true});
		expect(calls).toHaveLength(1);
	});

	it('forwards the configured elicitation timeout', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const broker = createConfirmBroker({server: surface, policy: makePolicy('elicit'), timeoutMs: 1_500});
		await broker({tool: 'run_powershell', args: {command: 'Get-Process'}});
		expect(calls[0]?.options).toEqual({timeout: 1_500});
	});

	it('leaves the SDK default timeout in place when none is configured', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const broker = createConfirmBroker({server: surface, policy: makePolicy('elicit')});
		await broker({tool: 'run_powershell', args: {command: 'Get-Process'}});
		expect(calls[0]?.options).toBeUndefined();
	});

	it('remembers navigation origins so only NEW origins ask', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}));
		const broker = createConfirmBroker({server: surface, policy: makePolicy('elicit')});

		// The first navigation to an origin asks…
		const first = await broker({tool: 'browser_navigate', args: {url: 'https://example.com/deep/path'}});
		expect(first).toEqual({allow: true});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.params.message).toBe('Allow computer-use-mcp to run \'browser_navigate\'?\nTarget: https://example.com');

		// …and remembers the ORIGIN, so any other path on it never asks.
		const deeper = await broker({tool: 'browser_navigate', args: {url: 'https://example.com/other/page'}});
		expect(deeper).toEqual({allow: true});
		expect(calls).toHaveLength(1);

		// A genuinely new origin asks again.
		const elsewhere = await broker({tool: 'browser_navigate', args: {url: 'https://other.example.net/'}});
		expect(elsewhere).toEqual({allow: true});
		expect(calls).toHaveLength(2);
	});

	it('fails closed when the client cannot elicit', async () => {
		const {surface, calls} = makeSurface(() => ({action: 'accept', content: {approve: true}}), {capabilities: {}});
		const broker = createConfirmBroker({server: surface, policy: makePolicy('elicit')});
		const verdict = await broker({tool: 'run_powershell', args: {command: 'Get-Process'}});
		expect(verdict.allow).toBe(false);
		expect(verdict.code).toBe('CONFIRM_REQUIRED');
		expect(calls).toHaveLength(0);
	});

	it('shares grants across brokers given one store', async () => {
		const accepting = makeSurface(() => ({action: 'accept', content: {approve: true, remember: true}}));
		const declining = makeSurface(() => ({action: 'decline'}));
		const grants = createConfirmGrants();

		const first = createConfirmBroker({server: accepting.surface, policy: makePolicy('elicit'), grants});
		await first({tool: 'run_powershell', args: {command: 'Get-Process'}});

		// The second broker on the same store honors the grant; the
		// declining surface never even gets asked.
		const second = createConfirmBroker({server: declining.surface, policy: makePolicy('elicit'), grants});
		const verdict = await second({tool: 'run_powershell', args: {command: 'Get-Process'}});
		expect(verdict).toEqual({allow: true});
		expect(declining.calls).toHaveLength(0);
	});

	it('defaults to a fresh grant store per broker', async () => {
		const first = makeSurface(() => ({action: 'accept', content: {approve: true, remember: true}}));
		const second = makeSurface(() => ({action: 'accept', content: {approve: true, remember: true}}));
		const brokerA = createConfirmBroker({server: first.surface, policy: makePolicy('elicit')});
		const brokerB = createConfirmBroker({server: second.surface, policy: makePolicy('elicit')});

		await brokerA({tool: 'run_powershell', args: {command: 'Get-Process'}});
		const verdict = await brokerB({tool: 'run_powershell', args: {command: 'Get-Process'}});
		expect(verdict).toEqual({allow: true});
		// Separate stores: broker B had to ask for itself.
		expect(second.calls).toHaveLength(1);
	});
});
