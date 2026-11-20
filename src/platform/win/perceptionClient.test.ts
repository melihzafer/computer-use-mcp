/**
 * Unit tests for the perception layer over the native sidecar (M5a).
 *
 * The sidecar client is a plain scripted fake (no child process, no
 * timers): every try* helper is pinned against canned results and typed
 * SidecarError rejections, with the fallback rule — transport failures
 * only — as the centrepiece.
 */
import {describe, expect, it} from 'vitest';
import {
	PerceptionClient,
	isSidecarTransportFailure,
	type PerceptionSidecarClient,
} from './perceptionClient.js';
import {
	SidecarError,
	type SidecarDisplayInfo,
	type SidecarOcrResult,
	type SidecarUiaElement,
	type SidecarUiaFocusedResult,
	type SidecarUiaQuery,
	type SidecarUiaSnapshotOptions,
	type SidecarUiaSnapshotResult,
	type SidecarUiaWaitForResult,
	type SidecarWindowInfo,
} from './sidecarClient.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const DISPLAY_PRIMARY: SidecarDisplayInfo = {
	id: 1,
	name: 'Primary',
	x: 0,
	y: 0,
	width: 2_880,
	height: 1_620,
	scale: 1.5,
	primary: true,
};

const DISPLAY_SECONDARY: SidecarDisplayInfo = {
	id: 2,
	name: 'Secondary',
	x: 2_880,
	y: 0,
	width: 1_920,
	height: 1_080,
	scale: 1,
	primary: false,
};

const WINDOW: SidecarWindowInfo = {id: 4242, title: 'Untitled - Notepad', process: 'notepad.exe'};

// Real sidecar shape: runtimeId is the raw UIA int[] (e.g. [42,1234]).
const ELEMENT: SidecarUiaElement = {
	runtimeId: [42, 1234],
	name: 'Save',
	controlType: 'ControlType.Button',
	localizedControlType: 'button',
	automationId: 'btnSave',
	bounds: {
		x: 100, y: 200, width: 80, height: 30,
	},
	enabled: true,
	hwnd: 4242,
};

const SNAPSHOT: SidecarUiaSnapshotResult = {elements: [ELEMENT], hwnd: 4242, truncated: true};

const WAIT_FOR_FOUND: SidecarUiaWaitForResult = {found: true, matchName: 'Save', hwnd: 4242};

const OCR: SidecarOcrResult = {
	text: 'Hello world',
	language_used: 'en-US',
	available_languages: ['en-US'],
	lines: [{
		text: 'Hello world', x: 1, y: 2, width: 300, height: 20, words: [],
	}],
};

type ScriptedMethod = 'displays' | 'windows.list' | 'uia.snapshot' | 'uia.waitFor' | 'uia.focused' | 'ocr.recognize';

/**
 * Scripted sidecar: records every call, returns canned results, throws
 * canned SidecarErrors. Satisfies {@link PerceptionSidecarClient} without
 * a child process.
 */
class FakePerceptionSidecar implements PerceptionSidecarClient {
	readonly calls: {method: string; args: unknown[]}[] = [];
	displays: SidecarDisplayInfo[] = [DISPLAY_PRIMARY];
	windows: SidecarWindowInfo[] = [WINDOW];
	snapshot: SidecarUiaSnapshotResult = SNAPSHOT;
	waitFor: SidecarUiaWaitForResult = {found: false, matchName: null, hwnd: null};
	focused: SidecarUiaElement = ELEMENT;
	ocr: SidecarOcrResult = OCR;
	failures: Readonly<Partial<Record<ScriptedMethod, SidecarError | undefined>>> = {};

	async listDisplays(): Promise<SidecarDisplayInfo[]> {
		return this.step('displays', [], () => this.displays);
	}

	async listWindows(): Promise<SidecarWindowInfo[]> {
		return this.step('windows.list', [], () => this.windows);
	}

	async uiaSnapshot(options: SidecarUiaSnapshotOptions = {}): Promise<SidecarUiaSnapshotResult> {
		return this.step('uia.snapshot', [options], () => this.snapshot);
	}

	async uiaWaitFor(query: string | SidecarUiaQuery, timeoutMs: number): Promise<SidecarUiaWaitForResult> {
		return this.step('uia.waitFor', [query, timeoutMs], () => this.waitFor);
	}

	async uiaFocused(): Promise<SidecarUiaFocusedResult> {
		return this.step('uia.focused', [], () => ({element: this.focused}));
	}

	async ocrRecognize(pngBase64: string, language?: string): Promise<SidecarOcrResult> {
		return this.step('ocr.recognize', [pngBase64, language], () => this.ocr);
	}

	private async step<T>(method: ScriptedMethod, args: unknown[], produce: () => T): Promise<T> {
		this.calls.push({method, args});
		const failure = this.failures[method];
		if (failure !== undefined) {
			throw failure;
		}

		return produce();
	}
}

function createPerception(overrides: {fake?: Partial<FakePerceptionSidecar>; failures?: FakePerceptionSidecar['failures']} = {}): {
	client: PerceptionClient;
	fake: FakePerceptionSidecar;
} {
	const fake = new FakePerceptionSidecar();
	Object.assign(fake, overrides.fake ?? {});
	fake.failures = {...overrides.failures};
	const client = new PerceptionClient({createClient: () => fake});
	return {client, fake};
}

function call(fake: FakePerceptionSidecar, method: string): {method: string; args: unknown[]} | undefined {
	return fake.calls.find((entry) => entry.method === method);
}

// ─── isSidecarTransportFailure ────────────────────────────────────────────────

describe('isSidecarTransportFailure', () => {
	it('classifies every transport kind as fallback-eligible', () => {
		const cases: readonly [SidecarError['kind'], SidecarError['code']][] = [
			['spawn', 'BACKEND_UNAVAILABLE'],
			['timeout', 'BACKEND_UNAVAILABLE'],
			['exit', 'BACKEND_UNAVAILABLE'],
			['respawn-limit', 'BACKEND_UNAVAILABLE'],
			['sha256', 'BACKEND_UNAVAILABLE'],
			['platform', 'PLATFORM_UNSUPPORTED'],
		];
		for (const [kind, code] of cases) {
			const error = new SidecarError(kind, code, 'transport trouble');
			expect(error.code).toBe(code);
			expect(isSidecarTransportFailure(error)).toBe(true);
		}
	});

	it('never falls back on a protocol error even though its code is BACKEND_UNAVAILABLE', () => {
		const error = new SidecarError('protocol', 'BACKEND_UNAVAILABLE', 'the response is malformed');
		expect(error.code).toBe('BACKEND_UNAVAILABLE');
		expect(isSidecarTransportFailure(error)).toBe(false);
	});

	it('never falls back on a remote (sidecar answered ok:false) error', () => {
		const error = new SidecarError('remote', 'INVALID_INPUT', 'the sidecar rejected the request');
		expect(isSidecarTransportFailure(error)).toBe(false);
	});

	it('is false for non-sidecar errors', () => {
		expect(isSidecarTransportFailure(new Error('plain'))).toBe(false);
		expect(isSidecarTransportFailure(null)).toBe(false);
		expect(isSidecarTransportFailure(undefined)).toBe(false);
	});
});

// ─── tryWindowSnapshot ─────────────────────────────────────────────────────────

describe('tryWindowSnapshot — foreground mode', () => {
	it('resolves hwnd, window title, dpiScale and elements from the sidecar', async () => {
		const {client, fake} = createPerception();
		const attempt = await client.tryWindowSnapshot({maxElements: 50, controlTypes: ['Button']});

		expect(attempt).toEqual({
			ok: true,
			value: {
				found: true,
				hwnd: 4242,
				windowTitle: 'Untitled - Notepad',
				dpiScale: 1.5,
				elements: [ELEMENT],
				truncated: true,
			},
		});
		expect(fake.calls.map((entry) => entry.method)).toEqual(['displays', 'windows.list', 'uia.snapshot']);
	});

	it('snapshots without an hwnd and resolves the title by the returned hwnd', async () => {
		const {client, fake} = createPerception();
		await client.tryWindowSnapshot({maxElements: 60, controlTypes: []});
		const snapshot = call(fake, 'uia.snapshot')?.args[0] as Record<string, unknown> | undefined;
		expect(snapshot).toEqual({maxElements: 60, controlTypes: []});
		expect(snapshot?.hwnd).toBeUndefined();
	});

	it('reports a null title when the snapshot hwnd is not a listed window', async () => {
		const {client} = createPerception({fake: {snapshot: {elements: [], hwnd: 999, truncated: false}}});
		const attempt = await client.tryWindowSnapshot({maxElements: 10, controlTypes: []});
		expect(attempt.ok && attempt.value.found ? attempt.value.windowTitle : 'n/a').toBeNull();
	});

	it('falls back to dpiScale 1 when the display list is empty', async () => {
		const {client} = createPerception({fake: {displays: []}});
		const attempt = await client.tryWindowSnapshot({maxElements: 10, controlTypes: []});
		expect(attempt.ok && attempt.value.found ? attempt.value.dpiScale : 0).toBe(1);
	});

	it('uses the primary display scale, not the first entry', async () => {
		const {client} = createPerception({fake: {displays: [DISPLAY_SECONDARY, DISPLAY_PRIMARY]}});
		const attempt = await client.tryWindowSnapshot({maxElements: 10, controlTypes: []});
		expect(attempt.ok && attempt.value.found ? attempt.value.dpiScale : 0).toBe(1.5);
	});
});

describe('tryWindowSnapshot — title mode', () => {
	it('resolves the window by case-insensitive substring and passes its hwnd', async () => {
		const {client, fake} = createPerception();
		const attempt = await client.tryWindowSnapshot({title: 'NOTEPAD', maxElements: 25, controlTypes: ['Button', 'Edit']});

		expect(attempt).toEqual({
			ok: true,
			value: {
				found: true,
				hwnd: 4242,
				windowTitle: 'Untitled - Notepad',
				dpiScale: 1.5,
				elements: [ELEMENT],
				truncated: true,
			},
		});
		expect(call(fake, 'uia.snapshot')?.args[0]).toEqual({
			hwnd: 4242,
			maxElements: 25,
			controlTypes: ['Button', 'Edit'],
		});
	});

	it('treats an empty title as foreground mode (M1 script parity)', async () => {
		const {client, fake} = createPerception();
		await client.tryWindowSnapshot({title: '', maxElements: 10, controlTypes: []});
		const snapshot = call(fake, 'uia.snapshot')?.args[0] as Record<string, unknown> | undefined;
		expect(snapshot).toEqual({maxElements: 10, controlTypes: []});
		expect(snapshot?.hwnd).toBeUndefined();
	});

	it('returns the soft not-found value when no window matches the title', async () => {
		const {client, fake} = createPerception();
		const attempt = await client.tryWindowSnapshot({title: 'zzz-no-such-window', maxElements: 10, controlTypes: []});
		expect(attempt).toEqual({
			ok: true,
			value: {found: false, error: 'No window found matching title: zzz-no-such-window'},
		});
		expect(call(fake, 'uia.snapshot')).toBeUndefined();
	});
});

describe('tryWindowSnapshot — failures', () => {
	it('wraps transport failures without falling back on the data inside them', async () => {
		const cases: readonly [SidecarError['kind'], SidecarError['code']][] = [
			['spawn', 'BACKEND_UNAVAILABLE'],
			['timeout', 'BACKEND_UNAVAILABLE'],
			['exit', 'BACKEND_UNAVAILABLE'],
			['platform', 'PLATFORM_UNSUPPORTED'],
		];
		for (const [kind, code] of cases) {
			const {client} = createPerception({failures: {'uia.snapshot': new SidecarError(kind, code, 'no sidecar')}});
			// eslint-disable-next-line no-await-in-loop -- her durum sırayla, izole fake ile doğrulanır
			const attempt = await client.tryWindowSnapshot({maxElements: 10, controlTypes: []});
			expect(attempt.ok).toBe(false);
			if (!attempt.ok) {
				expect(attempt.error.kind).toBe(kind);
				expect(attempt.error.code).toBe(code);
				expect(isSidecarTransportFailure(attempt.error)).toBe(true);
			}
		}
	});

	it('propagates a displays transport failure as fallback-eligible', async () => {
		const {client} = createPerception({failures: {displays: new SidecarError('timeout', 'BACKEND_UNAVAILABLE', 'displays timed out')}});
		const attempt = await client.tryWindowSnapshot({maxElements: 10, controlTypes: []});
		expect(attempt.ok).toBe(false);
		if (!attempt.ok) {
			expect(isSidecarTransportFailure(attempt.error)).toBe(true);
		}
	});

	it('reports a sidecar protocol error as NOT fallback-eligible (code is BACKEND_UNAVAILABLE)', async () => {
		const {client} = createPerception({failures: {'uia.snapshot': new SidecarError('protocol', 'BACKEND_UNAVAILABLE', 'malformed snapshot')}});
		const attempt = await client.tryWindowSnapshot({maxElements: 10, controlTypes: []});
		expect(attempt.ok).toBe(false);
		if (!attempt.ok) {
			expect(attempt.error.code).toBe('BACKEND_UNAVAILABLE');
			expect(isSidecarTransportFailure(attempt.error)).toBe(false);
		}
	});

	it('reports a sidecar remote error as NOT fallback-eligible', async () => {
		const {client} = createPerception({failures: {'windows.list': new SidecarError('remote', 'INVALID_INPUT', 'bad params')}});
		const attempt = await client.tryWindowSnapshot({title: 'x', maxElements: 10, controlTypes: []});
		expect(attempt.ok).toBe(false);
		if (!attempt.ok) {
			expect(attempt.error.kind).toBe('remote');
			expect(isSidecarTransportFailure(attempt.error)).toBe(false);
		}
	});
});

// ─── tryUiaWaitFor ─────────────────────────────────────────────────────────────

describe('tryUiaWaitFor', () => {
	it('maps the M1 substring onto the native nameContains field and resolves a found result', async () => {
		const {client, fake} = createPerception({fake: {waitFor: WAIT_FOR_FOUND}});
		const attempt = await client.tryUiaWaitFor({query: 'save', timeoutMs: 7_500});
		expect(attempt).toEqual({ok: true, value: WAIT_FOR_FOUND});
		// M1 semantics: alt dizi → nameContains (düz string {name} = tam eşleşme olurdu).
		expect(call(fake, 'uia.waitFor')?.args).toEqual([{nameContains: 'save'}, 7_500]);
	});

	it('resolves a not-found result as a value, never an error', async () => {
		const {client} = createPerception();
		const attempt = await client.tryUiaWaitFor({query: 'zzz', timeoutMs: 0});
		expect(attempt).toEqual({ok: true, value: {found: false, matchName: null, hwnd: null}});
	});

	it('classifies transport vs data failures by the fallback rule', async () => {
		const transport = createPerception({failures: {'uia.waitFor': new SidecarError('spawn', 'BACKEND_UNAVAILABLE', 'ENOENT')}});
		const transportAttempt = await transport.client.tryUiaWaitFor({query: 'q', timeoutMs: 100});
		expect(transportAttempt.ok).toBe(false);
		if (!transportAttempt.ok) {
			expect(isSidecarTransportFailure(transportAttempt.error)).toBe(true);
		}

		const data = createPerception({failures: {'uia.waitFor': new SidecarError('protocol', 'BACKEND_UNAVAILABLE', 'malformed')}});
		const dataAttempt = await data.client.tryUiaWaitFor({query: 'q', timeoutMs: 100});
		expect(dataAttempt.ok).toBe(false);
		if (!dataAttempt.ok) {
			expect(dataAttempt.error.code).toBe('BACKEND_UNAVAILABLE');
			expect(isSidecarTransportFailure(dataAttempt.error)).toBe(false);
		}
	});
});

// ─── tryUiaFocused ─────────────────────────────────────────────────────────────

describe('tryUiaFocused', () => {
	it('resolves the focused element', async () => {
		const {client} = createPerception();
		const attempt = await client.tryUiaFocused();
		expect(attempt).toEqual({ok: true, value: {element: ELEMENT}});
	});

	it('wraps failures by kind', async () => {
		const {client} = createPerception({failures: {'uia.focused': new SidecarError('exit', 'BACKEND_UNAVAILABLE', 'died')}});
		const attempt = await client.tryUiaFocused();
		expect(attempt.ok).toBe(false);
		if (!attempt.ok) {
			expect(isSidecarTransportFailure(attempt.error)).toBe(true);
		}
	});
});

// ─── tryOcrRecognize ───────────────────────────────────────────────────────────

describe('tryOcrRecognize', () => {
	it('passes the base64 PNG and language through and resolves the result', async () => {
		const {client, fake} = createPerception();
		const pngBase64 = Buffer.from('PNGDATA').toString('base64');
		const attempt = await client.tryOcrRecognize({pngBase64, language: 'tr-TR'});
		expect(attempt).toEqual({ok: true, value: OCR});
		expect(call(fake, 'ocr.recognize')?.args).toEqual([pngBase64, 'tr-TR']);
	});

	it('forwards an undefined language as the user-profile default', async () => {
		const {client, fake} = createPerception();
		const pngBase64 = Buffer.from('PNGDATA').toString('base64');
		await client.tryOcrRecognize({pngBase64});
		expect(call(fake, 'ocr.recognize')?.args).toEqual([pngBase64, undefined]);
	});

	it('never falls back on a sidecar data error', async () => {
		const {client} = createPerception({failures: {'ocr.recognize': new SidecarError('remote', 'OCR_LANGUAGE_UNAVAILABLE', 'no such language')}});
		const attempt = await client.tryOcrRecognize({pngBase64: 'aGk='});
		expect(attempt.ok).toBe(false);
		if (!attempt.ok) {
			expect(attempt.error.code).toBe('OCR_LANGUAGE_UNAVAILABLE');
			expect(isSidecarTransportFailure(attempt.error)).toBe(false);
		}
	});

	it('falls back only on a transport failure', async () => {
		const {client} = createPerception({failures: {'ocr.recognize': new SidecarError('respawn-limit', 'BACKEND_UNAVAILABLE', 'too many respawns')}});
		const attempt = await client.tryOcrRecognize({pngBase64: 'aGk='});
		expect(attempt.ok).toBe(false);
		if (!attempt.ok) {
			expect(isSidecarTransportFailure(attempt.error)).toBe(true);
		}
	});
});
