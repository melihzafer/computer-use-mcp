import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import WebSocket from 'ws';
import {
	assertActionAllowed, assertActiveAppAllowed, auditLog, hasAppAllowlist,
} from '../utils/guard.js';
import {getForegroundProcessExe} from '../utils/foreground.js';
import {jsonResult} from '../utils/response.js';
import {toolError, errorMessage} from '../core/errors.js';
import {fenceUntrusted} from '../safety/untrusted.js';
import {
	buildSnapshotScript,
	buildClickScript,
	buildTypeScript,
	formatSnapshot,
	sanitizeSnapshotResult,
	validateBrowserUrl,
	DEFAULT_MAX_ELEMENTS,
	HARD_CAP_MAX_ELEMENTS,
	type SnapshotResult,
} from './browser.helpers.js';

// ─── CDP helpers ──────────────────────────────────────────────────────────────

function cdpBaseUrl(): string {
	const port = process.env.COMPUTER_USE_CDP_PORT ?? '9222';
	return `http://127.0.0.1:${port}`;
}

const CONNECTION_REFUSED_MSG
	= 'No browser with CDP debugging found on port 9222. '
		+ 'Launch one first, e.g. use open_application with '
		+ '`msedge --remote-debugging-port=9222` or `chrome --remote-debugging-port=9222`, then retry.';

const CDP_UNAVAILABLE_HINT = 'Set COMPUTER_USE_CDP_PORT if the browser listens on a different port; browser_snapshot and browser_tabs need a running CDP endpoint.';

type CdpTarget = {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl: string;
	devtoolsFrontendUrl?: string;
};

type CdpCommand = {
	method: string;
	params?: Record<string, unknown>;
};

type CdpResult = {
	result?: Record<string, unknown>;
	error?: {message: string; code: number};
};

type CdpRawMessage = {
	id?: number;
	result?: Record<string, unknown>;
	error?: {message: string; code: number};
};

/**
 * Open a WebSocket to wsUrl, send commands, collect all responses, return results.
 * Closes after all responses (or timeout/error).
 */
async function cdpSend(wsUrl: string, commands: CdpCommand[]): Promise<CdpResult[]> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const results: CdpResult[] = new Array(commands.length) as CdpResult[];
		let nextId = 1;
		const idToIndex = new Map<number, number>();
		let received = 0;
		let settled = false;

		const finish = (err?: Error): void => {
			if (settled) {
				return;
			}

			settled = true;
			try {
				ws.close();
			} catch {/* ignore */}

			if (err) {
				reject(err);
			} else {
				resolve(results);
			}
		};

		const timeoutHandle = setTimeout(() => {
			finish(new Error('CDP command timed out after 10s'));
		}, 10_000);

		ws.on('error', (err) => {
			clearTimeout(timeoutHandle);
			finish(err);
		});

		ws.on('open', () => {
			for (let i = 0; i < commands.length; i += 1) {
				const id = nextId;
				nextId += 1;
				idToIndex.set(id, i);
				ws.send(JSON.stringify({id, ...commands[i]}));
			}
		});

		ws.on('message', (rawData: Buffer | ArrayBuffer | Buffer[]) => {
			let msg: CdpRawMessage;
			try {
				const text = Buffer.isBuffer(rawData)
					? rawData.toString('utf8')
					: Buffer.from(rawData as ArrayBuffer).toString('utf8');
				msg = JSON.parse(text) as CdpRawMessage;
			} catch {
				return; // ignore non-JSON CDP events
			}

			if (typeof msg.id === 'number' && idToIndex.has(msg.id)) {
				const idx = idToIndex.get(msg.id)!;
				const cdpResult: CdpResult = {};
				if (msg.result !== undefined) {
					cdpResult.result = msg.result;
				}

				if (msg.error !== undefined) {
					cdpResult.error = msg.error;
				}

				results[idx] = cdpResult;
				received += 1;
				if (received === commands.length) {
					clearTimeout(timeoutHandle);
					finish();
				}
			}
		});
	});
}

/**
 * GET /json/list from CDP endpoint, filtered to type='page'.
 */
async function listPageTargets(): Promise<CdpTarget[]> {
	let resp: Response;
	try {
		resp = await fetch(`${cdpBaseUrl()}/json/list`, {signal: AbortSignal.timeout(5_000)});
	} catch (err: unknown) {
		const msg = errorMessage(err);
		if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed') || msg.includes('ENOENT')) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('BACKEND_UNAVAILABLE', CONNECTION_REFUSED_MSG, {hint: CDP_UNAVAILABLE_HINT});
		}

		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', `${CONNECTION_REFUSED_MSG} (${msg})`, {hint: CDP_UNAVAILABLE_HINT});
	}

	const all = await resp.json() as CdpTarget[];
	return all.filter((t) => t.type === 'page');
}

/**
 * Resolve a tab_id to a page target. If tab_id omitted, returns the first page.
 */
async function resolveTarget(tabId?: string): Promise<CdpTarget> {
	const pages = await listPageTargets();
	if (pages.length === 0) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', 'No open browser page found. Open a tab first.', {hint: CDP_UNAVAILABLE_HINT});
	}

	if (!tabId) {
		return pages[0]!;
	}

	const found = pages.find((p) => p.id === tabId);
	if (!found) {
		throw new Error(`Tab '${tabId}' not found. Use browser_tabs action='list' to see available tabs.`);
	}

	return found;
}

/**
 * App allowlist gate for browser writes (COMPUTER_USE_ALLOWED_APPS).
 * The "window" a browser write acts on is the CDP tab, so the tab title is the
 * matched title. When an allowlist is configured the FOREGROUND executable is
 * also resolved (M1 F1) so `exe:`/bare entries match the real process
 * identity — focus the browser window for those entries to pass; `title:`
 * entries still match the tab title. Unknown/blank identities fail closed
 * inside assertActiveAppAllowed.
 */
async function assertTabAllowed(tool: string, action: string | undefined, tabTitle: string | null | undefined): Promise<void> {
	const exe = hasAppAllowlist() ? await getForegroundProcessExe() : undefined;
	assertActiveAppAllowed(tool, action, tabTitle, exe);
}

/** Coerce unknown to string safely. */
function toStr(v: unknown, fallback = ''): string {
	if (v === null || v === undefined) {
		return fallback;
	}

	return typeof v === 'string' ? v : JSON.stringify(v);
}

/**
 * Run a single Runtime.evaluate call and return the parsed value or throw.
 */
async function pageEval(wsUrl: string, expression: string): Promise<unknown> {
	const [res] = await cdpSend(wsUrl, [{
		method: 'Runtime.evaluate',
		params: {expression, returnByValue: true, awaitPromise: true},
	}]);

	if (res?.error) {
		throw new Error(`CDP error: ${res.error.message}`);
	}

	const evalResult = res?.result?.result as {value?: unknown; type?: string; description?: string} | undefined;
	return evalResult?.value;
}

/**
 * Poll document.readyState until 'complete' or 10s elapsed.
 * Uses recursive setTimeout to avoid no-await-in-loop.
 */
async function waitForLoad(wsUrl: string): Promise<void> {
	const deadline = Date.now() + 10_000;

	const poll = async (): Promise<void> => {
		const state = await pageEval(wsUrl, 'document.readyState');
		if (state === 'complete' || Date.now() >= deadline) {
			return;
		}

		await new Promise<void>((r) => {
			setTimeout(r, 250);
		});
		return poll();
	};

	return poll();
}

// ─── Tool registration ────────────────────────────────────────────────────────

export function registerBrowser(server: McpServer): void {
	// ── browser_tabs ────────────────────────────────────────────────────────────
	server.registerTool(
		'browser_tabs',
		{
			title: 'Browser Tabs',
			description:
				'List, activate, or open browser tabs in a Chrome/Edge browser running with '
				+ '`--remote-debugging-port=9222`. '
				+ 'action=\'list\': returns all open page tabs. '
				+ 'action=\'activate\': brings the given tab_id to front. '
				+ 'action=\'new\': opens a new tab at url (or about:blank).',
			inputSchema: z.object({
				action: z.enum(['list', 'activate', 'new']).describe('\'list\', \'activate\', or \'new\''),
				tab_id: z.string().optional().describe('Required for \'activate\''),
				url: z.string().optional().describe('URL for \'new\' (default about:blank)'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {action, tab_id, url} = args as {action: 'list' | 'activate' | 'new'; tab_id?: string; url?: string};
			assertActionAllowed('browser_tabs', action);

			if (action === 'list') {
				const pages = await listPageTargets();
				const tabs = pages.map((p, i) => ({
					tab_id: p.id,
					title: p.title,
					url: p.url,
					active: i === 0,
				}));
				auditLog({tool: 'browser_tabs', action, outcome: 'allowed'});
				return jsonResult({tabs});
			}

			if (action === 'activate') {
				if (!tab_id) {
					throw new Error('tab_id is required for action=\'activate\'');
				}

				// Allowlist: etkinleştirilen sekmenin başlığı biliniyor — kontrol et
				const pages = await listPageTargets();
				const found = pages.find((p) => p.id === tab_id);
				if (!found) {
					throw new Error(`Tab '${tab_id}' not found. Use browser_tabs action='list' to see available tabs.`);
				}

				await assertTabAllowed('browser_tabs', action, found.title);

				const resp = await fetch(`${cdpBaseUrl()}/json/activate/${tab_id}`, {signal: AbortSignal.timeout(5_000)});
				if (!resp.ok) {
					throw new Error(`Failed to activate tab ${tab_id}: ${resp.status}`);
				}

				auditLog({
					tool: 'browser_tabs', action, outcome: 'allowed', detail: tab_id,
				});
				return jsonResult({ok: true, tab_id});
			}

			// action === 'new'
			const safeUrl = validateBrowserUrl(url ?? 'about:blank');
			const targetUrl = safeUrl.toString();

			// Allowlist: yeni sekmenin başlığı henüz yok — fail-closed
			await assertTabAllowed('browser_tabs', action, null);

			const encoded = encodeURIComponent(targetUrl);
			let resp: Response | undefined;
			try {
				resp = await fetch(`${cdpBaseUrl()}/json/new?${encoded}`, {method: 'PUT', signal: AbortSignal.timeout(5_000)});
			} catch {
				// Ağ hatası — GET fallback aşağıda
			}

			// fetch 4xx/5xx'te throw ETMEZ: eski Chrome PUT'a 405 döner — GET fallback
			if (!resp?.ok) {
				resp = await fetch(`${cdpBaseUrl()}/json/new?${encoded}`, {signal: AbortSignal.timeout(5_000)});
			}

			if (!resp.ok) {
				throw new Error(`Failed to open a new tab: HTTP ${resp.status}`);
			}

			const newTarget = await resp.json() as CdpTarget;
			auditLog({
				tool: 'browser_tabs', action, outcome: 'allowed', detail: targetUrl,
			});
			return jsonResult({tab_id: newTarget.id, url: newTarget.url, title: newTarget.title});
		},
	);

	// ── browser_navigate ────────────────────────────────────────────────────────
	server.registerTool(
		'browser_navigate',
		{
			title: 'Browser Navigate',
			description:
				'Navigate the browser to a URL. Waits for the page to finish loading (up to 10s). '
				+ 'Requires a browser launched with `--remote-debugging-port=9222`.',
			inputSchema: z.object({
				url: z.string().describe('URL to navigate to'),
				tab_id: z.string().optional().describe('Tab to navigate (default: first open tab)'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {url, tab_id} = args as {url: string; tab_id?: string};
			assertActionAllowed('browser_navigate');

			// URL scheme/host allowlist (http/https; file:// opt-in; private hostlar kapalı)
			const safeUrl = validateBrowserUrl(url);

			const target = await resolveTarget(tab_id);
			await assertTabAllowed('browser_navigate', undefined, target.title);

			await cdpSend(target.webSocketDebuggerUrl, [{
				method: 'Page.navigate',
				params: {url: safeUrl.toString()},
			}]);

			await waitForLoad(target.webSocketDebuggerUrl);

			const title = await pageEval(target.webSocketDebuggerUrl, 'document.title');
			const finalUrl = await pageEval(target.webSocketDebuggerUrl, 'location.href');

			auditLog({tool: 'browser_navigate', outcome: 'allowed', detail: safeUrl.toString()});
			return jsonResult({url: toStr(finalUrl, url), title: toStr(title)});
		},
	);

	// ── browser_snapshot ────────────────────────────────────────────────────────
	server.registerTool(
		'browser_snapshot',
		{
			title: 'Browser Snapshot',
			description:
				'Capture an indexed list of interactive elements on the current browser page '
				+ '(links, buttons, inputs, etc.). Returned indexes stay valid until the page navigates — '
				+ 'use them with browser_click and browser_type. '
				+ 'Requires a browser launched with `--remote-debugging-port=9222`.',
			inputSchema: z.object({
				tab_id: z.string().optional().describe('Tab to snapshot (default: first open tab)'),
				max_elements: z
					.number()
					.int()
					.min(1)
					.max(HARD_CAP_MAX_ELEMENTS)
					.optional()
					.describe(`Max interactive elements to return (default ${DEFAULT_MAX_ELEMENTS}, cap ${HARD_CAP_MAX_ELEMENTS})`),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {tab_id, max_elements} = args as {tab_id?: string; max_elements?: number};
			assertActionAllowed('browser_snapshot');

			const maxEl = max_elements ?? DEFAULT_MAX_ELEMENTS;
			const target = await resolveTarget(tab_id);
			const script = buildSnapshotScript(maxEl);
			const raw = await pageEval(target.webSocketDebuggerUrl, script);
			const parsed = JSON.parse(toStr(raw, '{}')) as SnapshotResult & {error?: string};

			if (parsed.error) {
				throw new Error(`Snapshot error: ${parsed.error}`);
			}

			// M6: sayfa bu dizgilerin hepsini yazdı — listing fence içinde döner,
			// structuredContent kopyası sanitise edilir; şema aynı kalır.
			const sanitized = sanitizeSnapshotResult(parsed);
			const formatted = formatSnapshot(sanitized);
			auditLog({tool: 'browser_snapshot', outcome: 'allowed', detail: target.url});

			return {
				content: [{type: 'text' as const, text: fenceUntrusted(formatted, 'browser_snapshot')}],
				structuredContent: sanitized,
			};
		},
	);

	// ── browser_click ────────────────────────────────────────────────────────────
	server.registerTool(
		'browser_click',
		{
			title: 'Browser Click',
			description:
				'Click an interactive element by its index from the last browser_snapshot. '
				+ 'The element is scrolled into view first. '
				+ 'Run browser_snapshot again after navigation to refresh indexes.',
			inputSchema: z.object({
				index: z.number().int().min(0).describe('Element index from browser_snapshot'),
				tab_id: z.string().optional().describe('Tab (default: first open tab)'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {index, tab_id} = args as {index: number; tab_id?: string};
			assertActionAllowed('browser_click');

			const target = await resolveTarget(tab_id);
			await assertTabAllowed('browser_click', undefined, target.title);

			const script = buildClickScript(index);
			const raw = await pageEval(target.webSocketDebuggerUrl, script);
			const result = JSON.parse(toStr(raw, '{}')) as {ok?: boolean; error?: string};

			if (result.error) {
				throw new Error(result.error);
			}

			// After click, page may navigate — get updated title/url
			await new Promise<void>((r) => {
				setTimeout(r, 300);
			});
			const title = await pageEval(target.webSocketDebuggerUrl, 'document.title').catch(() => '');
			const finalUrl = await pageEval(target.webSocketDebuggerUrl, 'location.href').catch(() => '');

			auditLog({tool: 'browser_click', outcome: 'allowed', detail: `index=${index}`});
			return jsonResult({ok: true, title: toStr(title), url: toStr(finalUrl)});
		},
	);

	// ── browser_type ─────────────────────────────────────────────────────────────
	server.registerTool(
		'browser_type',
		{
			title: 'Browser Type',
			description:
				'Type text into an interactive element by its index from the last browser_snapshot. '
				+ 'By default clears the field first (clear=true). Set submit=true to submit the form / press Enter.',
			inputSchema: z.object({
				index: z.number().int().min(0).describe('Element index from browser_snapshot'),
				text: z.string().describe('Text to type'),
				clear: z.boolean().optional().describe('Clear field before typing (default true)'),
				submit: z.boolean().optional().describe('Submit after typing (default false)'),
				tab_id: z.string().optional().describe('Tab (default: first open tab)'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {index, text, clear, submit, tab_id} = args as {
				index: number;
				text: string;
				clear?: boolean;
				submit?: boolean;
				tab_id?: string;
			};
			assertActionAllowed('browser_type');

			const doClear = clear !== false; // default true
			const doSubmit = submit === true;

			const target = await resolveTarget(tab_id);
			await assertTabAllowed('browser_type', undefined, target.title);

			const script = buildTypeScript(index, text, doClear, doSubmit);
			const raw = await pageEval(target.webSocketDebuggerUrl, script);
			const result = JSON.parse(toStr(raw, '{}')) as {ok?: boolean; error?: string};

			if (result.error) {
				throw new Error(result.error);
			}

			auditLog({tool: 'browser_type', outcome: 'allowed', detail: `index=${index} submit=${doSubmit}`});
			return jsonResult({ok: true});
		},
	);

	// ── browser_eval ──────────────────────────────────────────────────────────────
	server.registerTool(
		'browser_eval',
		{
			title: 'Browser Eval',
			description:
				'Execute arbitrary JavaScript in the browser page and return the result. '
				+ 'HARD GATE: only enabled when COMPUTER_USE_ENABLE_BROWSER_EVAL=1. '
				+ 'Set that environment variable on the server to unlock this tool.',
			inputSchema: z.object({
				expression: z.string().describe('JavaScript expression to evaluate'),
				tab_id: z.string().optional().describe('Tab (default: first open tab)'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {expression, tab_id} = args as {expression: string; tab_id?: string};
			assertActionAllowed('browser_eval');

			if (process.env.COMPUTER_USE_ENABLE_BROWSER_EVAL !== '1' && process.env.COMPUTER_USE_ENABLE_BROWSER_EVAL !== 'true') {
				auditLog({tool: 'browser_eval', outcome: 'blocked', detail: 'COMPUTER_USE_ENABLE_BROWSER_EVAL not set'});
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'POLICY_DENIED',
					'browser_eval is disabled. To enable it, set the environment variable '
					+ 'COMPUTER_USE_ENABLE_BROWSER_EVAL=1 on the MCP server process and restart.',
					{hint: 'browser_eval also needs a profile that permits browser control (unrestricted).'},
				);
			}

			const target = await resolveTarget(tab_id);
			await assertTabAllowed('browser_eval', undefined, target.title);

			const [res] = await cdpSend(target.webSocketDebuggerUrl, [{
				method: 'Runtime.evaluate',
				params: {expression, returnByValue: true, awaitPromise: true},
			}]);

			if (res?.error) {
				throw new Error(`CDP error: ${res.error.message}`);
			}

			const evalResult = res?.result?.result as {value?: unknown; type?: string; description?: string} | undefined;
			let output: string;
			if (evalResult?.value === undefined) {
				output = evalResult?.description ?? '(undefined)';
			} else {
				output = JSON.stringify(evalResult.value, null, 2);
			}

			const capped = output.length > 20_000 ? `${output.slice(0, 20_000)}\n…[truncated]` : output;

			auditLog({tool: 'browser_eval', outcome: 'allowed'});
			return jsonResult({result: capped});
		},
	);
}
