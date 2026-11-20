import {describe, expect, it} from 'vitest';
import {isToolError, type ToolError, type ToolErrorCode} from '../core/errors.js';
import {CdpError, isCdpError, type CdpSession} from './cdpSession.js';
import {
	assignCdpRefs,
	CDP_HARD_CAP_MAX_ELEMENTS,
	TAKE_FRESH_CDP_SNAPSHOT_NEXT,
	type CdpElementIdentity,
	type CdpRefAssignment,
	type CdpRefEntry,
	type CdpResolveResult,
} from './cdpRefs.js';
import {
	cdpAct,
	cdpSnapshot,
	cdpWait,
	createCdpRefStore,
	CDP_WAIT_MAX_TIMEOUT_MS,
	sanitizeCdpUntrusted,
	type CdpActOptions,
	type CdpClock,
	type CdpRefStore,
	type CdpToolSession,
	type CdpWaitOptions,
} from './cdpTools.js';

// ─── Test doubles ───────────────────────────────────────────────────────────────

type PortCall = {method: string; params?: Record<string, unknown>};

/**
 * A scripted fake session: `send` is answered by the constructor
 * handler, the Input-domain helpers record their calls (and can
 * refuse like the real session would). Satisfies CdpToolSession.
 */
class FakeCdpSession {
	readonly calls: PortCall[] = [];
	readonly clicks: {x: number; y: number}[] = [];
	readonly typed: string[] = [];
	currentUrl: string | undefined;
	/** When set, the Input-domain helpers refuse like the real session's dialog gate. */
	failInput: CdpError | null = null;

	constructor(private readonly handler: (method: string, params: Record<string, unknown> | undefined) => unknown) {}

	async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
		this.calls.push(params !== undefined ? {method, params} : {method});
		return this.handler(method, params) as T;
	}

	async click(x: number, y: number): Promise<void> {
		if (this.failInput !== null) {
			throw this.failInput;
		}

		this.clicks.push({x, y});
	}

	async typeText(text: string): Promise<void> {
		if (this.failInput !== null) {
			throw this.failInput;
		}

		this.typed.push(text);
	}

	callsOf(method: string): PortCall[] {
		return this.calls.filter((call) => call.method === method);
	}
}

/** Mutable fake page state — the session answers everything from it. */
type FakePage = {
	title: string;
	url: string;
	/** The collect script's element list (selector → nodeId tables derive from it). */
	elements: readonly Record<string, unknown>[];
	/** CDP_FOCUS_FN outcome: did document.activeElement end up on the element? */
	focusOk: boolean;
	/** CDP_SET_VALUE_FN outcome, computed from the requested value. */
	setValueOutcome: (requested: string) => Record<string, unknown>;
	/** CDP_VERIFY_TEXT_FN readback (the wait conditions compare against it). */
	currentText: string;
	/** DOM.getBoxModel content quad; null = no box. */
	quad: number[] | null;
};

/** The three-element fixture page every snapshot test stands in for. */
function defaultPage(overrides: Partial<FakePage> = {}): FakePage {
	return {
		title: 'Example',
		url: 'https://current.example/page',
		elements: [
			{tag: 'button', text: 'Save', selector: 'button:nth-of-type(1)'},
			{tag: 'a', text: 'Docs', selector: 'a:nth-of-type(1)'},
			{
				tag: 'input', text: 'Password', selector: 'input:nth-of-type(1)', redacted: true, type: 'password',
			},
		],
		focusOk: true,
		setValueOutcome: (requested) => ({ok: true, value: requested}),
		currentText: 'Save',
		quad: [10, 20, 110, 20, 110, 70, 10, 70],
		...overrides,
	};
}

/**
 * A session that answers the whole adapter surface from one mutable
 * page: the header + collect evaluations, the DOM collect flow, the
 * re-match ladder's describeNode/resolveNode/isConnected, the in-page
 * focus/set/scroll/text functions and DOM.getBoxModel. Node ids
 * derive from the CURRENT elements list (11 + index), so elements
 * appended mid-test resolve too.
 */
function makeFakeSession(page: FakePage): FakeCdpSession {
	const tagAt = (index: number): string => {
		const element = page.elements[index];
		return element !== undefined ? String(element.tag).toUpperCase() : '';
	};

	return new FakeCdpSession((method, params) => {
		if (method === 'Runtime.evaluate') {
			const expression = params?.expression as string;
			if (expression.includes('document.title')) {
				return {result: {type: 'string', value: JSON.stringify({title: page.title, url: page.url})}};
			}

			// Collect script: sayfa zarfı doğrudan döner (script çalışmaz).
			return {result: {type: 'string', value: JSON.stringify({elements: page.elements})}};
		}

		if (method === 'DOM.getDocument') {
			return {root: {nodeId: 1}};
		}

		if (method === 'DOM.querySelector') {
			const selector = String(params?.selector);
			const index = page.elements.findIndex((element) => String(element.selector) === selector);
			return {nodeId: index === -1 ? 0 : 11 + index};
		}

		if (method === 'DOM.describeNode') {
			if (params?.backendNodeId !== undefined) {
				const backendNodeId = params.backendNodeId as number;
				const nodeName = tagAt((backendNodeId / 10) - 11);
				return {node: {backendNodeId, nodeName: nodeName === '' ? 'BUTTON' : nodeName}};
			}

			const nodeId = params?.nodeId as number;
			return {node: {nodeId, backendNodeId: nodeId * 10, nodeName: tagAt(nodeId - 11)}};
		}

		if (method === 'DOM.resolveNode') {
			const backendNodeId = params?.backendNodeId;
			const nodeId = params?.nodeId;
			const numericKey = typeof backendNodeId === 'number' ? backendNodeId : nodeId;
			const key = typeof numericKey === 'number' ? String(numericKey) : '?';
			return {object: {objectId: `obj-${key}`}};
		}

		if (method === 'Runtime.callFunctionOn') {
			const declaration = String(params?.functionDeclaration);
			if (declaration.includes('isConnected')) {
				return {result: {type: 'boolean', value: true}};
			}

			if (declaration.includes('el.focus')) {
				return {result: {type: 'string', value: JSON.stringify({ok: page.focusOk})}};
			}

			if (declaration.includes('desc.set.call')) {
				const args = Array.isArray(params?.arguments) ? params.arguments : [];
				const first = args[0] as {value?: unknown} | undefined;
				const requested = typeof first?.value === 'string' ? first.value : '';
				return {result: {type: 'string', value: JSON.stringify(page.setValueOutcome(requested))}};
			}

			if (declaration.includes('innerText')) {
				return {result: {type: 'string', value: page.currentText}};
			}

			if (declaration.includes('scrollIntoView')) {
				return {result: {type: 'boolean', value: true}};
			}

			throw new Error(`unexpected callFunctionOn: ${declaration.slice(0, 50)}`);
		}

		if (method === 'DOM.getBoxModel') {
			return page.quad === null ? {} : {model: {content: page.quad}};
		}

		throw new Error(`unexpected method ${method}`);
	});
}

/** The recorded identity behind ref c1 in the fixture page. */
function okIdentity(overrides: Partial<CdpElementIdentity> = {}): CdpElementIdentity {
	return {
		backendNodeId: 110, selector: 'button:nth-of-type(1)', tag: 'button', text: 'Save', ...overrides,
	};
}

/** A scripted resolve hit for the fake refs store. */
function okResolve(overrides: Partial<CdpElementIdentity> = {}): CdpResolveResult {
	return {
		ok: true, backendNodeId: 110, matchedBy: 'backendNodeId', identity: okIdentity(overrides),
	};
}

/** A scripted stale miss carrying the frozen registry shape. */
function staleResolve(message: string, hint: string): CdpResolveResult {
	return {
		ok: false, code: 'STALE_REF', message, hint, suggestedNext: TAKE_FRESH_CDP_SNAPSHOT_NEXT,
	};
}

/**
 * A fake ref store: resolveRef replays the scripted outcomes (the last
 * one sticks for longer polls), record() keeps the assignments and
 * tracks the latest id like the real store does.
 */
function fakeRefs(outcomes: CdpResolveResult | readonly CdpResolveResult[], latestSnapshotId: string | null = 'cdp-1') {
	const script = Array.isArray(outcomes) ? [...outcomes] : [outcomes];
	const recorded: CdpRefAssignment[] = [];
	let resolves = 0;
	const store: CdpRefStore = {
		latestSnapshotId,
		record(assignment) {
			recorded.push(assignment);
			store.latestSnapshotId = assignment.snapshotId;
		},
		async resolveRef() {
			// İmleç ilerledikçe senaryo oynatılır; dizinin sonucu yapışkan kalır.
			const outcome = script[Math.min(resolves, script.length - 1)]!;
			resolves += 1;
			return outcome;
		},
	};

	return {store, recorded};
}

/** Deterministic clock: sleep() advances the fake time by exactly the requested delay. */
function fakeClock(): CdpClock {
	let now = 0;
	return {
		now: () => now,
		async sleep(ms) {
			now += ms;
		},
	};
}

/** Catch the rejection of `promise` and assert its ToolError code; return the error. */
async function expectToolError(promise: Promise<unknown>, code: ToolErrorCode): Promise<ToolError> {
	try {
		await promise;
	} catch (error) {
		expect(isToolError(error)).toBe(true);
		const toolFailure = error as ToolError;
		expect(toolFailure.code).toBe(code);
		return toolFailure;
	}

	throw new Error(`Expected a ToolError with code ${code}, but the promise resolved.`);
}

// ─── Untrusted text (CDP flavour) ───────────────────────────────────────────────

describe('sanitizeCdpUntrusted', () => {
	it('neutralises c-ref lookalikes and keeps the shared guarantees', () => {
		expect(sanitizeCdpUntrusted('Bad [c9] and [C 4] tokens')).toBe('Bad ［c9］ and ［C 4］ tokens');
		expect(sanitizeCdpUntrusted('e-refs too: [e12]')).toBe('e-refs too: ［e12］');
		expect(sanitizeCdpUntrusted('multi\nline\ttext')).toBe('multi line text');
		expect(sanitizeCdpUntrusted('"quoted"')).toBe('\'quoted\'');
		expect(sanitizeCdpUntrusted('')).toBe('');
	});
});

// ─── The ref store ──────────────────────────────────────────────────────────────

describe('createCdpRefStore', () => {
	it('remembers the latest snapshot and fails safe on an empty store', async () => {
		const store = createCdpRefStore();
		expect(store.latestSnapshotId).toBeNull();

		const unusedPort = new FakeCdpSession(() => {
			throw new Error('the port must not be used');
		});

		const empty = await store.resolveRef(unusedPort, undefined, 'c1');
		expect(empty.ok).toBe(false);
		if (!empty.ok) {
			expect(empty.message).toContain('No CDP snapshot has been taken yet');
			expect(empty.suggestedNext).toBe(TAKE_FRESH_CDP_SNAPSHOT_NEXT);
		}

		store.record(assignCdpRefs([okIdentity()], {snapshotId: 'cdp-x'}));
		expect(store.latestSnapshotId).toBe('cdp-x');

		// Kayıtlı anlık görüntünün numaralandırmasına ait olmayan ref reddedilir.
		const borrowed = await store.resolveRef(unusedPort, undefined, 'c9');
		expect(borrowed.ok).toBe(false);
		if (!borrowed.ok) {
			expect(borrowed.message).toContain('not part of snapshot cdp-x');
		}

		expect(unusedPort.calls).toHaveLength(0);
	});
});

// ─── cdpSnapshot ────────────────────────────────────────────────────────────────

describe('cdpSnapshot', () => {
	it('collects, assigns c1..cN, records and renders the compact listing', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());
		const result = await cdpSnapshot({session, refs: refs.store});

		expect(result.snapshotId).toMatch(/^cdp-\d+$/u);
		expect(refs.recorded).toHaveLength(1);
		expect(refs.recorded[0]?.snapshotId).toBe(result.snapshotId);
		expect(refs.store.latestSnapshotId).toBe(result.snapshotId);

		expect(result.title).toBe('Example');
		expect(result.url).toBe('https://current.example/page');
		expect(result.elements.map((element) => element.ref)).toEqual(['c1', 'c2', 'c3']);
		expect(result.elements[0]).toEqual({ref: 'c1', tag: 'button', text: 'Save'});
		expect(result.elements[2]).toEqual({
			ref: 'c3', tag: 'input', type: 'password', text: 'Password', redacted: true,
		});

		// Tam ref tablosu sonuçla döner — bir sonraki `since` diff'inin girdisi.
		expect(result.entries[0]?.identity).toMatchObject({backendNodeId: 110, selector: 'button:nth-of-type(1)'});

		expect(result.text).toBe([
			`cdp snapshot ${result.snapshotId}: 3 elements — "Example" https://current.example/page`,
			'- button "Save" [c1]',
			'- a "Docs" [c2]',
			'- input type=password [secret — value redacted] "Password" [c3]',
		].join('\n'));

		// Akış: başlık + toplama evaluate, bir getDocument, eleman başına querySelector + describeNode.
		expect(session.callsOf('Runtime.evaluate')).toHaveLength(2);
		expect(session.callsOf('DOM.getDocument')).toHaveLength(1);
		expect(session.callsOf('DOM.querySelector')).toHaveLength(3);
		expect(session.callsOf('DOM.describeNode')).toHaveLength(3);
	});

	it('sanitises title, url and element text, neutralising [cN] lookalikes', async () => {
		const session = makeFakeSession(defaultPage({
			title: 'Bad [c9] title\u200bline\n"injection"',
			url: 'https://current.example/p?next=[c2]',
			elements: [{tag: 'button', text: 'Click [c3]\u200bnow', selector: 'button:nth-of-type(1)'}],
		}));

		const result = await cdpSnapshot({session, refs: fakeRefs(okResolve()).store});

		expect(result.title).toBe('Bad ［c9］ titleline \'injection\'');
		expect(result.url).toBe('https://current.example/p?next=［c2］');
		expect(result.elements[0]?.text).toBe('Click ［c3］now');
		// Render edilen metinde ASCII [cN] yalnızca gerçek ref'lerdir.
		expect(result.text).toContain('"Click ［c3］now" [c1]');
		expect(result.text).not.toContain('"Click [c3]');
	});

	it('caps the collected set at maxElements and rejects out-of-range values', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());

		const capped = await cdpSnapshot({session, refs: refs.store, maxElements: 2});
		expect(capped.elements).toHaveLength(2);
		expect(capped.elements.map((element) => element.ref)).toEqual(['c1', 'c2']);
		expect(capped.text).toContain('2 elements');

		await expectToolError(cdpSnapshot({session, refs: refs.store, maxElements: 0}), 'INVALID_INPUT');
		await expectToolError(cdpSnapshot({
			session, refs: refs.store, maxElements: CDP_HARD_CAP_MAX_ELEMENTS + 1,
		}), 'INVALID_INPUT');
		await expectToolError(cdpSnapshot({
			session, refs: refs.store, since: 'nope' as unknown as readonly CdpRefEntry[],
		}), 'INVALID_INPUT');
		await expectToolError(cdpSnapshot({session, refs: refs.store, snapshotId: ' '}), 'INVALID_INPUT');
		// Kısıtlı anlık görüntü 7 çağrı attı (başlık + toplama + akış);
		// reddedilenler porta hiç dokunmadı.
		expect(session.calls).toHaveLength(7);
	});

	it('renders Added/Removed/Changed sections against a since baseline', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());
		const first = await cdpSnapshot({session, refs: refs.store, snapshotId: 'cdp-before'});

		const after = makeFakeSession(defaultPage({
			title: 'Example v2',
			elements: [
				{tag: 'button', text: 'Save', selector: 'button:nth-of-type(1)'},
				{tag: 'a', text: 'Docs v2', selector: 'a:nth-of-type(1)'},
				{tag: 'button', text: 'Confirm', selector: 'button:nth-of-type(2)'},
			],
		}));

		const second = await cdpSnapshot({
			session: after, refs: fakeRefs(okResolve()).store, since: first.entries, snapshotId: 'cdp-after',
		});

		expect(second.text).toContain('Added (1):');
		expect(second.text).toContain('- button "Confirm" [c3]');
		expect(second.text).toContain('Removed (1):');
		expect(second.text).toContain('- input "Password" (gone)');
		expect(second.text).toContain('Changed (1):');
		expect(second.text).toContain('- a "Docs v2" [c2] changed: text "Docs" -> "Docs v2"');
		expect(second.text).toContain('Elements:');
		// Değişmeyen eleman diff'te yok, ama tam listede duruyor.
		expect(second.text).toContain('- button "Save" [c1]');
		expect(second.title).toBe('Example v2');
	});

	it('reports a quiet page when nothing changed', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());
		const first = await cdpSnapshot({session, refs: refs.store, snapshotId: 'cdp-q1'});
		const second = await cdpSnapshot({
			session, refs: refs.store, since: first.entries, snapshotId: 'cdp-q2',
		});
		expect(second.text).toContain('No elements added, removed or changed since the previous snapshot.');
		expect(second.elements).toHaveLength(3);
	});

	it('renders an empty page honestly', async () => {
		const session = makeFakeSession(defaultPage({elements: []}));
		const result = await cdpSnapshot({session, refs: fakeRefs(okResolve()).store});
		expect(result.elements).toEqual([]);
		expect(result.text).toContain('0 elements');
		expect(result.text).toContain('(no interactive elements found)');
	});

	it('refuses a page outside the injected allowlist before reading elements', async () => {
		const session = makeFakeSession(defaultPage({url: 'https://evil.example/now'}));
		const error = await expectToolError(cdpSnapshot({
			session, refs: fakeRefs(okResolve()).store, allowedOrigins: ['https://current.example'],
		}), 'POLICY_DENIED');

		expect(error.message).toContain('https://evil.example');
		expect(error.message).toContain('COMPUTER_USE_ALLOWED_ORIGINS');
		expect(error.suggestedNext).toBeDefined();
		// Yalnızca başlık okundu (kökeni belirlemek için); eleman toplamadı.
		expect(session.callsOf('Runtime.evaluate')).toHaveLength(1);
		expect(session.callsOf('DOM.getDocument')).toHaveLength(0);
	});

	it('fails closed when the page origin cannot be determined under an allowlist', async () => {
		const session = makeFakeSession(defaultPage({url: 'not a url at all'}));
		const error = await expectToolError(cdpSnapshot({
			session, refs: fakeRefs(okResolve()).store, allowedOrigins: ['https://current.example'],
		}), 'POLICY_DENIED');
		expect(error.message).toContain('cannot be determined');
	});

	it('reads the allowlist from the environment when none is injected', async () => {
		const envKey = 'COMPUTER_USE_ALLOWED_ORIGINS';
		const saved = process.env[envKey];
		process.env[envKey] = 'https://current.example';
		try {
			const blocked = makeFakeSession(defaultPage({url: 'https://evil.example/now'}));
			await expectToolError(cdpSnapshot({session: blocked, refs: fakeRefs(okResolve()).store}), 'POLICY_DENIED');

			// İzinli kökende liste aktifken de akış serbest.
			const allowed = makeFakeSession(defaultPage());
			const result = await cdpSnapshot({session: allowed, refs: fakeRefs(okResolve()).store});
			expect(result.elements).toHaveLength(3);
		} finally {
			if (saved === undefined) {
				Reflect.deleteProperty(process.env, envKey);
			} else {
				process.env[envKey] = saved;
			}
		}
	});

	it('wraps a broken page envelope as BACKEND_UNAVAILABLE', async () => {
		const session = new FakeCdpSession((method, params) => {
			if (method === 'Runtime.evaluate') {
				const expression = params?.expression as string;
				if (expression.includes('document.title')) {
					return {result: {type: 'string', value: JSON.stringify({title: 'X', url: 'https://current.example/'})}};
				}

				return {result: {type: 'string', value: JSON.stringify({error: 'page blew up', elements: []})}};
			}

			return {};
		});

		const error = await expectToolError(cdpSnapshot({session, refs: fakeRefs(okResolve()).store}), 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('page blew up');
	});

	it('wraps a header evaluation exception as BACKEND_UNAVAILABLE', async () => {
		const session = new FakeCdpSession((method, params) => {
			if (method === 'Runtime.evaluate') {
				const expression = params?.expression as string;
				if (expression.includes('document.title')) {
					return {result: {}, exceptionDetails: {text: 'Uncaught'}};
				}

				return {result: {type: 'string', value: JSON.stringify({elements: []})}};
			}

			return {};
		});

		const error = await expectToolError(cdpSnapshot({session, refs: fakeRefs(okResolve()).store}), 'BACKEND_UNAVAILABLE');
		expect(error.message).toContain('Reading the page header failed');
	});

	it('defaults to the process-wide ref store when none is injected', async () => {
		// Singleton yolu: kayıt varsayılan mağazaya düşer, ref'ler orada çözülür.
		const session = makeFakeSession(defaultPage());
		const result = await cdpSnapshot({session});
		const act = await cdpAct({session, ref: 'c1', action: 'focus'});
		expect(act.snapshot_id).toBe(result.snapshotId);
		expect(act.matched_by).toBe('backendNodeId');
	});
});

// ─── cdpAct ─────────────────────────────────────────────────────────────────────

describe('cdpAct', () => {
	it('the persistent CdpSession satisfies the adapter session surface (compile-time)', () => {
		// Yapısal uyum burada derleme zamanında kanıtlanır: CdpSession,
		// CdpToolSession'in her üyesini (send, currentUrl, click, typeText) sağlar.
		const sessionAsAdapter: CdpToolSession = null as unknown as CdpSession;
		expect(sessionAsAdapter).toBeNull();
	});

	it('click scrolls, looks up the box and clicks the center coordinates', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());

		const result = await cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'click',
		});

		expect(result).toMatchObject({
			ok: true, action: 'click', ref: 'c1', snapshot_id: 'cdp-1', matched_by: 'backendNodeId',
		});
		expect(result.detail).toBe('clicked (60, 45)');
		expect(session.clicks).toEqual([{x: 60, y: 45}]);

		// Akış: tanıtıcı çözümü → scroll → kutu → tıklama.
		expect(session.callsOf('DOM.resolveNode')[0]?.params).toEqual({backendNodeId: 110});
		const functionCalls = session.callsOf('Runtime.callFunctionOn');
		expect(functionCalls[0]?.params?.functionDeclaration).toContain('scrollIntoView');
		expect(functionCalls[0]?.params?.objectId).toBe('obj-110');
		expect(session.callsOf('DOM.getBoxModel')[0]?.params).toEqual({backendNodeId: 110});
	});

	it('click refuses an element with no on-screen box', async () => {
		const session = makeFakeSession(defaultPage({quad: null}));
		const refs = fakeRefs(okResolve());
		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'click',
		}), 'INVALID_INPUT');
		expect(error.message).toContain('no on-screen box to click');
		expect(session.clicks).toHaveLength(0);
	});

	it('type focuses (verified) then types the value as keyboard events', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());

		const result = await cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'type', value: 'hello',
		});

		expect(result.value).toBe('hello');
		expect(session.typed).toEqual(['hello']);
		expect(session.clicks).toEqual([]);
		const functionCalls = session.callsOf('Runtime.callFunctionOn');
		expect(functionCalls[0]?.params?.functionDeclaration).toContain('el.focus');
		expect(functionCalls[0]?.params?.returnByValue).toBe(true);
	});

	it('type fails when the page refuses the focus change', async () => {
		const session = makeFakeSession(defaultPage({focusOk: false}));
		const refs = fakeRefs(okResolve());
		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'type', value: 'x',
		}), 'INVALID_INPUT');
		expect(error.message).toContain('refused the focus change');
		expect(session.typed).toEqual([]);
	});

	it('set_value sends the value as a call argument and echoes the verified readback', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());

		const result = await cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'set_value', value: 'melih@example.com',
		});

		expect(result.value).toBe('melih@example.com');
		const call = session.callsOf('Runtime.callFunctionOn')[0];
		expect(call?.params?.arguments).toEqual([{value: 'melih@example.com'}]);
		expect(call?.params?.functionDeclaration).toContain('desc.set.call');
	});

	it('set_value fails on a mismatched readback', async () => {
		const session = makeFakeSession(defaultPage({setValueOutcome: () => ({ok: true, value: 'COERCED'})}));
		const refs = fakeRefs(okResolve());
		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'set_value', value: 'x',
		}), 'INVALID_INPUT');
		expect(error.message).toContain('COERCED');
	});

	it('set_value fails when the element refuses a programmatic value', async () => {
		const session = makeFakeSession(defaultPage({setValueOutcome: () => ({ok: false, error: 'the element is not an input, textarea or contenteditable host'})}));
		const refs = fakeRefs(okResolve());
		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'set_value', value: 'x',
		}), 'INVALID_INPUT');
		expect(error.message).toContain('not an input, textarea or contenteditable host');
	});

	it('set_value on a redacted field verifies but never echoes the value', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve({
			backendNodeId: 130, selector: 'input:nth-of-type(1)', tag: 'input', text: 'Password', redacted: true,
		}));

		const result = await cdpAct({
			session, refs: refs.store, ref: 'c3', action: 'set_value', value: 'hunter2',
		});

		expect(result.value).toBeUndefined();
		expect(result.detail).toContain('not echoed');
		// Değer portu geçti (yazma!), ama sonuç asla taşımaz.
		expect(JSON.stringify(result)).not.toContain('hunter2');
	});

	it('focus dispatches the verified focus function', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());
		const result = await cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'focus',
		});
		expect(result.ok).toBe(true);
		const functionCalls = session.callsOf('Runtime.callFunctionOn');
		expect(functionCalls).toHaveLength(1);
		expect(functionCalls[0]?.params?.functionDeclaration).toContain('el.focus');
	});

	it('throws the frozen STALE_REF shape when the ladder misses', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(staleResolve(
			'Element "Save" (ref c1, snapshot cdp-1) is no longer present on the page.',
			'The re-match ladder (backendNodeId, selector, text) found no counterpart.',
		));

		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'click',
		}), 'STALE_REF');
		expect(error.message).toContain('no longer present');
		expect(error.hint).toContain('re-match ladder');
		expect(error.suggestedNext).toBe(TAKE_FRESH_CDP_SNAPSHOT_NEXT);
		// Çözüm hiç başarısız olmadı: porta hiç dokunulmadı.
		expect(session.calls).toHaveLength(0);
	});

	it('reports an ambiguous ladder match as STALE_REF', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(staleResolve(
			'Ref c1 (snapshot cdp-1) matched 3 current elements ambiguously by text.',
			'The page now contains several lookalike elements; acting on a guess would be unsafe.',
		));

		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'focus',
		}), 'STALE_REF');
		expect(error.message).toContain('matched 3 current elements ambiguously');
		expect(error.suggestedNext).toBe(TAKE_FRESH_CDP_SNAPSHOT_NEXT);
	});

	it('resolves an empty store as a stale ref without touching the session', async () => {
		const session = makeFakeSession(defaultPage());
		const store = createCdpRefStore();
		const error = await expectToolError(cdpAct({
			session, refs: store, ref: 'c1', action: 'focus',
		}), 'STALE_REF');
		expect(error.message).toContain('No CDP snapshot has been taken yet');
		expect(session.calls).toHaveLength(0);
	});

	it('refuses a disallowed origin before resolving or dispatching anything', async () => {
		const session = makeFakeSession(defaultPage());
		session.currentUrl = 'https://evil.example/other';
		const refs = fakeRefs(okResolve());

		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'click', allowedOrigins: ['https://current.example'],
		}), 'POLICY_DENIED');

		expect(error.message).toContain('https://evil.example');
		expect(session.calls).toHaveLength(0);
		expect(session.clicks).toHaveLength(0);
	});

	it('fails closed when the tracked origin is unknown under an allowlist', async () => {
		const session = makeFakeSession(defaultPage());
		session.currentUrl = undefined;
		const refs = fakeRefs(okResolve());
		const error = await expectToolError(cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'type', value: 'x', allowedOrigins: ['https://current.example'],
		}), 'POLICY_DENIED');
		expect(error.message).toContain('cannot be determined');
	});

	it('propagates a session input refusal (CdpError) unchanged', async () => {
		const session = makeFakeSession(defaultPage());
		session.currentUrl = 'https://current.example/page';
		session.failInput = new CdpError('DIALOG_OPEN', 'A JavaScript dialog is open on the page — input is refused until it is handled.', {
			suggestedNext: 'Call handleDialog(\'accept\' or \'dismiss\') first.',
		});

		const refs = fakeRefs(okResolve());
		let caught: unknown;
		try {
			await cdpAct({
				session, refs: refs.store, ref: 'c1', action: 'click',
			});
		} catch (error) {
			caught = error;
		}

		expect(isCdpError(caught)).toBe(true);
		const cdpFailure = caught as CdpError;
		expect(cdpFailure.code).toBe('DIALOG_OPEN');
		expect(cdpFailure.suggestedNext).toContain('handleDialog');
		expect(session.clicks).toHaveLength(0);
	});

	it('rejects malformed act arguments', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());
		const base = {session, refs: refs.store};

		await expectToolError(cdpAct({...base, ref: 'nope', action: 'click'} as CdpActOptions), 'INVALID_INPUT');
		await expectToolError(cdpAct({...base, ref: 'c01', action: 'click'} as CdpActOptions), 'INVALID_INPUT');
		await expectToolError(cdpAct({...base, ref: 'c1', action: 'jump'} as unknown as CdpActOptions), 'INVALID_INPUT');
		await expectToolError(cdpAct({
			...base, ref: 'c1', action: 'click', value: 'x',
		}), 'INVALID_INPUT');
		await expectToolError(cdpAct({
			...base, ref: 'c1', action: 'focus', value: 'x',
		}), 'INVALID_INPUT');
		await expectToolError(cdpAct({...base, ref: 'c1', action: 'type'}), 'INVALID_INPUT');
		await expectToolError(cdpAct({...base, ref: 'c1', action: 'set_value'}), 'INVALID_INPUT');
		await expectToolError(cdpAct({
			...base, ref: 'c1', action: 'click', timeout_ms: 100,
		}), 'INVALID_INPUT');
		await expectToolError(cdpAct({
			...base, ref: 'c1', action: 'wait', timeout_ms: CDP_WAIT_MAX_TIMEOUT_MS + 1,
		}), 'INVALID_INPUT');

		// Doğrulama porta hiç dokunmadan reddeder.
		expect(session.calls).toHaveLength(0);
		expect(refs.recorded).toHaveLength(0);
	});

	it('wait polls the element until it shows the awaited text', async () => {
		const session = makeFakeSession(defaultPage({currentText: 'Saved ✓'}));
		const refs = fakeRefs([staleResolve('gone', 'ladder miss'), staleResolve('gone', 'ladder miss'), okResolve()]);

		const result = await cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'wait', value: 'Saved', timeout_ms: 1500, clock: fakeClock(),
		});

		expect(result.found).toBe(true);
		expect(result.attempts).toBe(3);
		expect(result.matched_text).toBe('Saved ✓');
		expect(result.matched_by).toBe('backendNodeId');
		// Yalnızca isabet yoklamasında metin okundu.
		expect(session.callsOf('Runtime.callFunctionOn')).toHaveLength(1);
	});

	it('wait without a value resolves on the first re-match, without reading text', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs([staleResolve('gone', 'ladder miss'), okResolve()]);

		const result = await cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'wait', timeout_ms: 1500, clock: fakeClock(),
		});

		expect(result.found).toBe(true);
		expect(result.attempts).toBe(2);
		expect(result.matched_text).toBeUndefined();
		expect(session.callsOf('Runtime.callFunctionOn')).toHaveLength(0);
	});

	it('wait reports found:false with a hint when the budget runs out', async () => {
		const session = makeFakeSession(defaultPage({currentText: 'Still saving'}));
		const refs = fakeRefs(staleResolve('gone', 'ladder miss'));

		const result = await cdpAct({
			session, refs: refs.store, ref: 'c1', action: 'wait', value: 'Saved', timeout_ms: 1500, clock: fakeClock(),
		});

		expect(result.found).toBe(false);
		expect(result.attempts).toBe(3);
		expect(result.hint).toContain('did not show text containing "Saved"');
	});

	it('drives the full ladder through a real store end to end', async () => {
		const session = makeFakeSession(defaultPage());
		const store = createCdpRefStore();
		const snap = await cdpSnapshot({session, refs: store});
		expect(store.latestSnapshotId).toBe(snap.snapshotId);

		// Gerçek kayıt defteri: basamak 1 (backendNodeId) elemanı canlı kanıtlar.
		const result = await cdpAct({
			session, refs: store, ref: 'c1', action: 'click',
		});
		expect(result).toMatchObject({
			ok: true, action: 'click', snapshot_id: snap.snapshotId, matched_by: 'backendNodeId',
		});
		expect(session.clicks).toEqual([{x: 60, y: 45}]);

		const describedByBackend = session.callsOf('DOM.describeNode')
			.filter((call) => call.params?.backendNodeId !== undefined);
		expect(describedByBackend).toHaveLength(1);
		expect(describedByBackend[0]?.params).toEqual({backendNodeId: 110});

		const sawConnected = session.callsOf('Runtime.callFunctionOn')
			.some((call) => String(call.params?.functionDeclaration).includes('isConnected'));
		expect(sawConnected).toBe(true);
	});
});

// ─── cdpWait ────────────────────────────────────────────────────────────────────

describe('cdpWait', () => {
	it('ref: polls the ladder until the ref re-matches', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs([staleResolve('gone', 'ladder miss'), {
			ok: true, backendNodeId: 900, matchedBy: 'selector', identity: okIdentity({backendNodeId: 900}),
		}]);

		const result = await cdpWait({
			session, refs: refs.store, condition: 'ref', value: 'c1', timeout_ms: 1500, clock: fakeClock(),
		});

		expect(result).toEqual({found: true, attempts: 2, matched_by: 'selector'});
	});

	it('ref: a deadline is an answer with a hint, not an error', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(staleResolve('gone', 'ladder miss'));

		const result = await cdpWait({
			session, refs: refs.store, condition: 'ref', value: 'c1', timeout_ms: 1500, clock: fakeClock(),
		});

		expect(result.found).toBe(false);
		expect(result.attempts).toBe(3);
		expect(result.hint).toContain('did not re-match any live element within 1500 ms');
	});

	it('ref: an empty store is found:false without touching the session', async () => {
		const session = makeFakeSession(defaultPage());
		const result = await cdpWait({
			session, refs: createCdpRefStore(), condition: 'ref', value: 'c1', timeout_ms: 0, clock: fakeClock(),
		});

		expect(result.found).toBe(false);
		expect(result.attempts).toBe(0);
		expect(result.hint).toContain('did not re-match');
		expect(session.calls).toHaveLength(0);
	});

	it('name: polls fresh collections until an element text contains the value', async () => {
		const page = defaultPage({elements: [{tag: 'button', text: 'Save', selector: 'button:nth-of-type(1)'}]});
		const session = makeFakeSession(page);

		// İlk yoklamada yok; ilk uyku sırasında sayfa yeni elemanı 'ekler'.
		let now = 0;
		const clock: CdpClock = {
			now: () => now,
			async sleep(ms) {
				now += ms;
				page.elements = [
					...page.elements,
					{tag: 'a', text: 'Saved ✓', selector: 'a:nth-of-type(2)'},
				];
			},
		};

		const result = await cdpWait({
			session, condition: 'name', value: 'saved', timeout_ms: 1500, clock,
		});

		expect(result.found).toBe(true);
		expect(result.attempts).toBe(2);
		expect(result.matched).toBe('Saved ✓');
	});

	it('name: a deadline is an answer with a hint', async () => {
		const session = makeFakeSession(defaultPage());

		const result = await cdpWait({
			session, condition: 'name', value: 'absent', timeout_ms: 1000, clock: fakeClock(),
		});

		expect(result.found).toBe(false);
		expect(result.attempts).toBe(2);
		expect(result.hint).toContain('No element text containing "absent" appeared within 1000 ms');
	});

	it('name: a broken collect envelope is a typed BACKEND_UNAVAILABLE, not found:false', async () => {
		const session = new FakeCdpSession((method, params) => {
			if (method === 'Runtime.evaluate') {
				const expression = params?.expression as string;
				return expression.includes('document.title')
					? {result: {type: 'string', value: JSON.stringify({title: '', url: 'https://current.example/'})}}
					: {result: {type: 'string', value: 'not json at all'}};
			}

			return {};
		});

		const error = await expectToolError(cdpWait({
			session, condition: 'name', value: 'x', timeout_ms: 1500, clock: fakeClock(),
		}), 'BACKEND_UNAVAILABLE');

		expect(error.message).toContain('not valid JSON');
	});

	it('refuses to poll a page outside the allowlist', async () => {
		const session = makeFakeSession(defaultPage());
		session.currentUrl = 'https://evil.example/';
		const refs = fakeRefs(okResolve());

		const error = await expectToolError(cdpWait({
			session, refs: refs.store, condition: 'ref', value: 'c1', timeout_ms: 1500, clock: fakeClock(), allowedOrigins: ['https://current.example'],
		}), 'POLICY_DENIED');

		expect(error.message).toContain('https://evil.example');
		expect(session.calls).toHaveLength(0);
	});

	it('rejects malformed wait arguments', async () => {
		const session = makeFakeSession(defaultPage());
		const refs = fakeRefs(okResolve());
		const base = {session, refs: refs.store};

		await expectToolError(cdpWait({...base, condition: 'text', value: 'x'} as unknown as CdpWaitOptions), 'INVALID_INPUT');
		await expectToolError(cdpWait({...base, condition: 'ref', value: 'nope'}), 'INVALID_INPUT');
		await expectToolError(cdpWait({...base, condition: 'ref'}), 'INVALID_INPUT');
		await expectToolError(cdpWait({...base, condition: 'name', value: ''}), 'INVALID_INPUT');
		await expectToolError(cdpWait({
			...base, condition: 'name', value: 'x', timeout_ms: -1,
		}), 'INVALID_INPUT');
		await expectToolError(cdpWait({
			...base, condition: 'name', value: 'x', timeout_ms: CDP_WAIT_MAX_TIMEOUT_MS + 1,
		}), 'INVALID_INPUT');

		expect(session.calls).toHaveLength(0);
	});
});
