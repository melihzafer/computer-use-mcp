import {describe, expect, it} from 'vitest';
import {
	assignCdpRefs,
	buildCdpCollectScript,
	collectCdpElements,
	CdpRefRegistry,
	CDP_DEFAULT_MAX_ELEMENTS,
	CDP_HARD_CAP_MAX_ELEMENTS,
	CDP_IS_CONNECTED_FN,
	CDP_VERIFY_TEXT_FN,
	DEFAULT_MAX_CDP_SNAPSHOTS,
	mintCdpSnapshotId,
	TAKE_FRESH_CDP_SNAPSHOT_NEXT,
	type CdpElementIdentity,
} from './cdpRefs.js';

// ─── Test doubles ───────────────────────────────────────────────────────────────

type PortCall = {method: string; params?: Record<string, unknown>};

/** Scripted per-method CDP command port; a thrown error rejects the send. */
class FakeCdpPort {
	readonly calls: PortCall[] = [];

	constructor(private readonly handler: (method: string, params: Record<string, unknown> | undefined) => unknown) {}

	async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
		this.calls.push(params !== undefined ? {method, params} : {method});
		return this.handler(method, params) as T;
	}

	callsOf(method: string): PortCall[] {
		return this.calls.filter((call) => call.method === method);
	}
}

/** Wrap page-authored elements in the collect script's JSON envelope. */
function pageEnvelope(elements: readonly Record<string, unknown>[]): Record<string, unknown> {
	return {result: {value: JSON.stringify({elements})}};
}

/** The three-element fixture page the collect tests stand in for. */
const PAGE_ELEMENTS: readonly Record<string, unknown>[] = [
	{tag: 'button', text: 'Save', selector: 'button:nth-of-type(1)'},
	{tag: 'a', text: 'Docs', selector: 'a:nth-of-type(1)'},
	{
		tag: 'input', text: 'Password', selector: 'input:nth-of-type(1)', redacted: true,
	},
];

/** nodeId/backendNodeId/nodeName tables matching PAGE_ELEMENTS. */
const NODE_IDS = new Map<string, number>([
	['button:nth-of-type(1)', 11],
	['a:nth-of-type(1)', 12],
	['input:nth-of-type(1)', 13],
]);

const BACKEND_IDS = new Map<number, number>([[11, 110], [12, 120], [13, 130]]);
const NODE_NAMES = new Map<number, string>([[11, 'BUTTON'], [12, 'A'], [13, 'INPUT']]);

/** A port that answers the collect flow for PAGE_ELEMENTS. */
function collectPort(extra: (method: string, params: Record<string, unknown> | undefined) => unknown = () => ({})): FakeCdpPort {
	return new FakeCdpPort((method, params) => {
		if (method === 'Runtime.evaluate') {
			return pageEnvelope(PAGE_ELEMENTS);
		}

		if (method === 'DOM.getDocument') {
			return {root: {nodeId: 1}};
		}

		if (method === 'DOM.querySelector') {
			const selector = params?.selector as string;
			return {nodeId: NODE_IDS.get(selector) ?? 0};
		}

		if (method === 'DOM.describeNode') {
			const nodeId = params?.nodeId as number;
			return {node: {nodeId, backendNodeId: BACKEND_IDS.get(nodeId) ?? 0, nodeName: NODE_NAMES.get(nodeId) ?? ''}};
		}

		return extra(method, params);
	});
}

/** One recorded identity, handy across the resolve tests. */
function buttonIdentity(overrides: Partial<CdpElementIdentity> = {}): CdpElementIdentity {
	return {
		backendNodeId: 110, selector: 'button:nth-of-type(1)', tag: 'button', text: 'Save', ...overrides,
	};
}

// ─── The collect script ─────────────────────────────────────────────────────────

describe('buildCdpCollectScript', () => {
	it('embeds the cap and the shared selector list', () => {
		const script = buildCdpCollectScript(50);
		expect(script).toContain('var MAX = 50;');
		expect(script).toContain('a[href]');
		// Seçici listesi JSON.stringify ile gömülür → tırnaklar kaçışlıdır:
		expect(script).toContain('[role=');
		expect(script).toContain('contenteditable');
		expect(script).toContain('nth-of-type');
		expect(script).toContain('redacted');
	});

	it('clamps the cap to the hard ceiling', () => {
		expect(buildCdpCollectScript(9_999)).toContain(`var MAX = ${CDP_HARD_CAP_MAX_ELEMENTS};`);
		expect(buildCdpCollectScript(0)).toContain('var MAX = 1;');
	});

	it('shares the text extractor between the script and the verify function', () => {
		expect(CDP_VERIFY_TEXT_FN).toContain('el.innerText || el.textContent');
		expect(CDP_VERIFY_TEXT_FN).toContain('t.length > 80');
		expect(CDP_IS_CONNECTED_FN).toContain('this.isConnected');
	});
});

// ─── Collection ────────────────────────────────────────────────────────────────

describe('collectCdpElements', () => {
	it('resolves every element to a backendNodeId identity', async () => {
		const port = collectPort();
		const identities = await collectCdpElements(port);

		expect(identities).toEqual([
			{
				backendNodeId: 110, selector: 'button:nth-of-type(1)', tag: 'button', text: 'Save',
			},
			{
				backendNodeId: 120, selector: 'a:nth-of-type(1)', tag: 'a', text: 'Docs',
			},
			{
				backendNodeId: 130, selector: 'input:nth-of-type(1)', tag: 'input', text: 'Password', redacted: true,
			},
		]);
		expect(identities[2]?.redacted).toBe(true);

		// Akış: bir evaluate, bir getDocument, eleman başına querySelector + describeNode.
		expect(port.callsOf('Runtime.evaluate')).toHaveLength(1);
		expect(port.callsOf('DOM.getDocument')).toHaveLength(1);
		expect(port.callsOf('DOM.querySelector')).toHaveLength(3);
		expect(port.callsOf('DOM.describeNode')).toHaveLength(3);
		expect(port.callsOf('DOM.querySelector')[0]?.params).toEqual({nodeId: 1, selector: 'button:nth-of-type(1)'});
	});

	it('sanitises untrusted text and role on the way in', async () => {
		const port = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return pageEnvelope([
					{
						tag: 'button', text: 'Multi\nline\u200btext [e9]', selector: 'button:nth-of-type(1)', role: ' role\ninjected ',
					},
				]);
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				return {nodeId: 11};
			}

			if (method === 'DOM.describeNode') {
				return {node: {nodeId: 11, backendNodeId: 110, nodeName: 'BUTTON'}};
			}

			return {};
		});

		const identities = await collectCdpElements(port);
		expect(identities[0]?.text).toBe('Multi linetext ［e9］');
		expect(identities[0]?.role).toBe('role injected');
	});

	it('caps the collected set in TypeScript too', async () => {
		const port = collectPort();
		const identities = await collectCdpElements(port, {maxElements: 2});
		expect(identities).toHaveLength(2);
		expect(identities[1]?.backendNodeId).toBe(120);
	});

	it('drops elements whose described node disagrees with the page tag', async () => {
		const port = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return pageEnvelope(PAGE_ELEMENTS);
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				return {nodeId: 11};
			}

			if (method === 'DOM.describeNode') {
				// Sayfa anlık değişti: tanımlanan düğüm artık bir DIV.
				return {node: {nodeId: 11, backendNodeId: 110, nodeName: 'DIV'}};
			}

			return {};
		});

		const identities = await collectCdpElements(port);
		expect(identities).toHaveLength(0);
	});

	it('drops elements the CSS path no longer finds', async () => {
		const port = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return pageEnvelope(PAGE_ELEMENTS);
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				return {nodeId: 0};
			}

			return {};
		});

		const identities = await collectCdpElements(port);
		expect(identities).toHaveLength(0);
		expect(port.callsOf('DOM.describeNode')).toHaveLength(0);
	});

	it('throws on a page error envelope, bad JSON and an evaluation exception', async () => {
		const errorEnvelopePort = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return {result: {value: JSON.stringify({error: 'page blew up', elements: []})}};
			}

			return {};
		});

		await expect(collectCdpElements(errorEnvelopePort)).rejects.toThrow('page blew up');

		const badJsonPort = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return {result: {value: 'not json at all'}};
			}

			return {};
		});

		await expect(collectCdpElements(badJsonPort)).rejects.toThrow('not valid JSON');

		const exceptionPort = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return {result: {}, exceptionDetails: {text: 'Uncaught'}};
			}

			return {};
		});

		await expect(collectCdpElements(exceptionPort)).rejects.toThrow('threw an exception');
	});

	it('throws when the DOM root is missing', async () => {
		const port = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return pageEnvelope(PAGE_ELEMENTS);
			}

			if (method === 'DOM.getDocument') {
				return {root: {}};
			}

			return {};
		});

		await expect(collectCdpElements(port)).rejects.toThrow('no root node id');
	});
});

// ─── Ref assignment ─────────────────────────────────────────────────────────────

describe('assignCdpRefs', () => {
	it('assigns c1..cN in document order and mints cdp-<n> ids', () => {
		expect(mintCdpSnapshotId()).toMatch(/^cdp-\d+$/u);
		const assignment = assignCdpRefs([buttonIdentity(), {...buttonIdentity(), tag: 'a', text: 'Docs'}], {snapshotId: 'cdp-explicit'});
		expect(assignment.snapshotId).toBe('cdp-explicit');
		expect(assignment.entries.map((entry) => entry.ref)).toEqual(['c1', 'c2']);
		expect(assignment.entries[1]?.identity.tag).toBe('a');
	});

	it('rejects an invalid explicit snapshot id', () => {
		expect(() => assignCdpRefs([], {snapshotId: ' '})).toThrow(TypeError);
	});
});

// ─── The registry and the re-match ladder ───────────────────────────────────────

describe('CdpRefRegistry.resolveRef', () => {
	it('matches by backendNodeId while the recorded node stays connected', async () => {
		const registry = new CdpRefRegistry();
		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-live'}));

		const port = new FakeCdpPort((method) => {
			if (method === 'DOM.describeNode') {
				return {node: {nodeId: 11, backendNodeId: 110, nodeName: 'BUTTON'}};
			}

			if (method === 'DOM.resolveNode') {
				return {object: {objectId: 'obj-110'}};
			}

			if (method === 'Runtime.callFunctionOn') {
				return {result: {type: 'boolean', value: true}};
			}

			throw new Error(`unexpected method ${method}`);
		});

		const result = await registry.resolveRef(port, 'cdp-live', 'c1');
		expect(result).toMatchObject({ok: true, matchedBy: 'backendNodeId', backendNodeId: 110});
		expect(port.callsOf('DOM.describeNode')[0]?.params).toEqual({backendNodeId: 110});
		expect(port.callsOf('DOM.resolveNode')[0]?.params).toEqual({backendNodeId: 110});
		expect(port.callsOf('Runtime.callFunctionOn')[0]?.params).toMatchObject({objectId: 'obj-110', returnByValue: true});
		expect(port.callsOf('Runtime.callFunctionOn')[0]?.params?.functionDeclaration).toContain('isConnected');
	});

	it('falls to the selector rung when the node detached, verifying tag and text', async () => {
		const registry = new CdpRefRegistry();
		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-rebuilt'}));

		const port = new FakeCdpPort((method, params) => {
			if (method === 'DOM.describeNode') {
				return params?.backendNodeId !== undefined
					? {node: {backendNodeId: 110, nodeName: 'BUTTON'}}
					: {node: {nodeId: 55, backendNodeId: 900, nodeName: 'BUTTON'}};
			}

			if (method === 'DOM.resolveNode') {
				return {object: {objectId: 'obj-x'}};
			}

			if (method === 'Runtime.callFunctionOn') {
				const declaration = params?.functionDeclaration as string;
				return declaration.includes('isConnected')
					? {result: {type: 'boolean', value: false}}
					: {result: {type: 'string', value: 'Save'}};
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				return {nodeId: 55};
			}

			throw new Error(`unexpected method ${method}`);
		});

		const result = await registry.resolveRef(port, 'cdp-rebuilt', 'c1');
		expect(result).toMatchObject({ok: true, matchedBy: 'selector', backendNodeId: 900});
		expect(port.callsOf('DOM.querySelector')[0]?.params).toEqual({nodeId: 1, selector: 'button:nth-of-type(1)'});
		expect(port.callsOf('Runtime.callFunctionOn')[1]?.params?.functionDeclaration).toContain('innerText');
	});

	it('falls to the text rung when the selector no longer matches', async () => {
		const registry = new CdpRefRegistry();
		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-moved'}));

		const port = new FakeCdpPort((method, params) => {
			if (method === 'Runtime.evaluate') {
				return pageEnvelope([{tag: 'button', text: 'Save', selector: 'div:nth-of-type(2) > button:nth-of-type(1)'}]);
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				const selector = params?.selector as string;
				return {nodeId: selector === 'button:nth-of-type(1)' ? 0 : 77};
			}

			if (method === 'DOM.describeNode') {
				return params?.backendNodeId !== undefined
					? {node: {backendNodeId: 110, nodeName: 'BUTTON'}}
					: {node: {nodeId: 77, backendNodeId: 999, nodeName: 'BUTTON'}};
			}

			if (method === 'DOM.resolveNode') {
				return {object: {objectId: 'obj-y'}};
			}

			if (method === 'Runtime.callFunctionOn') {
				return {result: {type: 'boolean', value: false}};
			}

			throw new Error(`unexpected method ${method}`);
		});

		const result = await registry.resolveRef(port, 'cdp-moved', 'c1');
		expect(result).toMatchObject({ok: true, matchedBy: 'text', backendNodeId: 999});
		if (result.ok) {
			expect(result.identity.selector).toBe('div:nth-of-type(2) > button:nth-of-type(1)');
		}
	});

	it('refuses a redacted element match without reading its text', async () => {
		const registry = new CdpRefRegistry();
		registry.record(assignCdpRefs([buttonIdentity({tag: 'input', text: 'Password', redacted: true})], {snapshotId: 'cdp-secret'}));

		const port = new FakeCdpPort((method, params) => {
			if (method === 'DOM.describeNode') {
				return params?.backendNodeId !== undefined
					? {node: {backendNodeId: 130, nodeName: 'INPUT'}}
					: {node: {nodeId: 55, backendNodeId: 900, nodeName: 'INPUT'}};
			}

			if (method === 'DOM.resolveNode') {
				return {object: {objectId: 'obj-z'}};
			}

			if (method === 'Runtime.callFunctionOn') {
				return {result: {type: 'boolean', value: false}};
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				return {nodeId: 55};
			}

			throw new Error(`unexpected method ${method}`);
		});

		const result = await registry.resolveRef(port, 'cdp-secret', 'c1');
		expect(result).toMatchObject({ok: true, matchedBy: 'selector', backendNodeId: 900});
		// Yalnızca isConnected çağrısı yapıldı — metin asla okunmadı:
		expect(port.callsOf('Runtime.callFunctionOn')).toHaveLength(1);
	});

	it('reports an ambiguous text match as stale', async () => {
		const registry = new CdpRefRegistry();
		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-twins'}));

		const lookalikes = [
			{tag: 'button', text: 'Save', selector: 'button:nth-of-type(2)'},
			{tag: 'button', text: 'Save', selector: 'button:nth-of-type(3)'},
		];
		const port = new FakeCdpPort((method, params) => {
			if (method === 'Runtime.evaluate') {
				return pageEnvelope(lookalikes);
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				const selector = params?.selector as string;
				if (selector === 'button:nth-of-type(2)') {
					return {nodeId: 21};
				}

				if (selector === 'button:nth-of-type(3)') {
					return {nodeId: 22};
				}

				// Kayıtlı eski seçici artık buluşmaz:
				return {nodeId: 0};
			}

			if (method === 'DOM.describeNode') {
				if (params?.backendNodeId !== undefined) {
					return {node: {backendNodeId: 110, nodeName: 'BUTTON'}};
				}

				const nodeId = params?.nodeId as number;
				return {node: {nodeId, backendNodeId: nodeId === 21 ? 210 : 220, nodeName: 'BUTTON'}};
			}

			if (method === 'DOM.resolveNode') {
				return {object: {objectId: 'obj-amb'}};
			}

			if (method === 'Runtime.callFunctionOn') {
				return {result: {type: 'boolean', value: false}};
			}

			throw new Error(`unexpected method ${method}`);
		});

		const result = await registry.resolveRef(port, 'cdp-twins', 'c1');
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe('STALE_REF');
			expect(result.message).toContain('matched 2 current elements ambiguously');
			expect(result.suggestedNext).toBe(TAKE_FRESH_CDP_SNAPSHOT_NEXT);
		}
	});

	it('reports a fully stale ref after every rung misses', async () => {
		const registry = new CdpRefRegistry();
		registry.record(assignCdpRefs([buttonIdentity({text: 'Removed'})], {snapshotId: 'cdp-gone'}));

		const port = new FakeCdpPort((method) => {
			if (method === 'Runtime.evaluate') {
				return pageEnvelope([{tag: 'button', text: 'Something else', selector: 'button:nth-of-type(1)'}]);
			}

			if (method === 'DOM.getDocument') {
				return {root: {nodeId: 1}};
			}

			if (method === 'DOM.querySelector') {
				return {nodeId: 0};
			}

			if (method === 'DOM.describeNode') {
				throw new Error('Could not find node with given id');
			}

			return {};
		});

		const result = await registry.resolveRef(port, 'cdp-gone', 'c1');
		expect(result).toEqual({
			ok: false,
			code: 'STALE_REF',
			message: 'Element "Removed" (ref c1, snapshot cdp-gone) is no longer present on the page.',
			hint: 'The re-match ladder (backendNodeId, selector, text) found no counterpart.',
			suggestedNext: TAKE_FRESH_CDP_SNAPSHOT_NEXT,
		});
	});

	it('rejects an unknown snapshot or a borrowed ref without touching the port', async () => {
		const registry = new CdpRefRegistry();
		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-known'}));

		const port = new FakeCdpPort(() => {
			throw new Error('the port must not be used');
		});

		const missing = await registry.resolveRef(port, 'cdp-missing', 'c1');
		expect(missing.ok).toBe(false);
		if (!missing.ok) {
			expect(missing.message).toContain('not in the CDP ref registry');
		}

		const borrowed = await registry.resolveRef(port, 'cdp-known', 'c9');
		expect(borrowed.ok).toBe(false);
		if (!borrowed.ok) {
			expect(borrowed.message).toContain('not part of snapshot cdp-known');
		}

		expect(port.calls).toHaveLength(0);
	});

	it('evicts the oldest snapshot beyond the configured capacity', async () => {
		const registry = new CdpRefRegistry({maxSnapshots: 2});
		const port = new FakeCdpPort(() => {
			throw new Error('the port must not be used');
		});

		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-1'}));
		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-2'}));
		registry.record(assignCdpRefs([buttonIdentity()], {snapshotId: 'cdp-3'}));

		const evicted = await registry.resolveRef(port, 'cdp-1', 'c1');
		expect(evicted.ok).toBe(false);

		const kept = await registry.resolveRef(port, 'cdp-3', 'c1');
		expect(kept.ok).toBe(false);
		if (!kept.ok) {
			// Kayıt duruyor ama port cevap vermiyor → ladder tükendi:
			expect(kept.message).toContain('no longer present');
		}

		expect(() => new CdpRefRegistry({maxSnapshots: 0})).toThrow(TypeError);
		expect(DEFAULT_MAX_CDP_SNAPSHOTS).toBe(8);
		expect(CDP_DEFAULT_MAX_ELEMENTS).toBe(80);
	});
});
