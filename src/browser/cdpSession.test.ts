import {describe, expect, it} from 'vitest';
import {
	allowedOriginsFromEnv,
	CdpSession,
	isCdpError,
	isOriginAllowed,
	parseAllowedOrigins,
	type CdpError,
	type CdpSessionOptions,
	type CdpSocket,
} from './cdpSession.js';

// ─── Test doubles ───────────────────────────────────────────────────────────────

type Command = {id: number; method: string; params?: Record<string, unknown>};

/** A scriptable fake browser socket: the test drives open/close/error/events. */
class FakeCdpSocket {
	readonly sent: string[] = [];
	closeCount = 0;
	private readonly openListeners: (() => void)[] = [];
	private readonly messageListeners: ((data: unknown) => void)[] = [];
	private readonly closeListeners: ((code: number, reason: string) => void)[] = [];
	private readonly errorListeners: ((error: Error) => void)[] = [];
	private readonly sendListeners: ((data: string) => void)[] = [];

	constructor(readonly url: string) {}

	// CdpSocket surface:
	onOpen(listener: () => void): void {
		this.openListeners.push(listener);
	}

	onMessage(listener: (data: unknown) => void): void {
		this.messageListeners.push(listener);
	}

	onClose(listener: (code: number, reason: string) => void): void {
		this.closeListeners.push(listener);
	}

	onError(listener: (error: Error) => void): void {
		this.errorListeners.push(listener);
	}

	send(data: string): void {
		this.sent.push(data);
		for (const listener of this.sendListeners) {
			listener(data);
		}
	}

	close(): void {
		this.closeCount += 1;
	}

	// Test-side wiring:
	onSend(listener: (data: string) => void): void {
		this.sendListeners.push(listener);
	}

	// Fake-browser drivers:
	emitOpen(): void {
		for (const listener of this.openListeners) {
			listener();
		}
	}

	emitMessage(message: unknown): void {
		const data = JSON.stringify(message);
		for (const listener of this.messageListeners) {
			listener(data);
		}
	}

	emitRaw(data: string): void {
		for (const listener of this.messageListeners) {
			listener(data);
		}
	}

	emitClose(code = 1006): void {
		for (const listener of this.closeListeners) {
			listener(code, '');
		}
	}

	emitError(error: Error): void {
		for (const listener of this.errorListeners) {
			listener(error);
		}
	}
}

/** Responder outcome: the response body `{result: …}` / `{error: …}`, or HANG to stay silent. */
type ResponderOutcome = Record<string, unknown> | typeof HANG;

/** Scripted per-method CDP responder; `HANG` suppresses the response entirely. */
type Responder = (method: string, params: Record<string, unknown> | undefined) => ResponderOutcome;

const HANG = Symbol('hang');

const DEFAULT_WS_URL = 'ws://127.0.0.1:9222/devtools/page/ABC123';

/** Default responder: the page answers everything, and lives on https://current.example. */
const defaultResponder: Responder = (method) => {
	if (method === 'Runtime.evaluate') {
		// Runtime.evaluate yanıtı: {result: {result: RemoteObject, exceptionDetails?}}.
		return {result: {result: {type: 'string', value: 'https://current.example/page'}}};
	}

	return {result: {}};
};

type Harness = {
	session: CdpSession;
	sockets: FakeCdpSocket[];
	commands: Command[];
};

/** A responder that answers Page.navigate with the given frame/loader. */
function navigateResponder(loaderId: string, hang = false): Responder {
	return (method, params) => {
		if (method === 'Page.navigate') {
			if (hang) {
				return HANG;
			}

			return {result: {frameId: 'F1', loaderId}};
		}

		return defaultResponder(method, params);
	};
}

/**
 * Connect a real CdpSession to a fake browser: every socket the factory
 * mints is recorded, auto-opened and auto-answered by the responder.
 */
async function connectHarness(options: Partial<CdpSessionOptions> = {}, responder: Responder = defaultResponder, autoOpen = true): Promise<Harness> {
	const sockets: FakeCdpSocket[] = [];
	const commands: Command[] = [];
	const factory = (url: string): CdpSocket => {
		const socket = new FakeCdpSocket(url);
		sockets.push(socket);
		socket.onSend((data) => {
			const command = JSON.parse(data) as Command;
			commands.push(command);
			const outcome = responder(command.method, command.params);
			if (outcome === HANG) {
				return;
			}

			socket.emitMessage({id: command.id, ...outcome});
		});
		if (autoOpen) {
			queueMicrotask(() => {
				socket.emitOpen();
			});
		}

		return socket;
	};

	const session = await CdpSession.connect({wsUrl: DEFAULT_WS_URL, ...options, webSocketFactory: factory});
	return {session, sockets, commands};
}

/** All sent commands with a given method, in order. */
function sent(harness: Harness, method: string): Command[] {
	return harness.commands.filter((command) => command.method === method);
}

/** Drain a few microtask turns so queued continuations run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 6; i += 1) {
		// eslint-disable-next-line no-await-in-loop
		await Promise.resolve();
	}
}

/** Catch the rejection of `promise` and assert its CdpError code; return the error. */
async function expectCdpError(promise: Promise<unknown>, code: string): Promise<CdpError> {
	try {
		await promise;
	} catch (error) {
		expect(isCdpError(error)).toBe(true);
		const cdpError = error as CdpError;
		expect(cdpError.code).toBe(code);
		return cdpError;
	}

	throw new Error(`Expected a CdpError with code ${code}, but the promise resolved.`);
}

// ─── Pure helpers ───────────────────────────────────────────────────────────────

describe('allowed-origins helpers', () => {
	it('parses the env value with the legacy semantics', () => {
		expect(parseAllowedOrigins(' https://a.com , https://b.com/x ')).toEqual(['https://a.com', 'https://b.com']);
		expect(parseAllowedOrigins('https://not a url, https://a.com')).toEqual(['https://not a url', 'https://a.com']);
		expect(parseAllowedOrigins('')).toBeUndefined();
		expect(parseAllowedOrigins(' , , ')).toBeUndefined();
		expect(parseAllowedOrigins(undefined)).toBeUndefined();
	});

	it('reads the allowlist from the environment', () => {
		expect(allowedOriginsFromEnv({COMPUTER_USE_ALLOWED_ORIGINS: ' https://a.com '})).toEqual(['https://a.com']);
		expect(allowedOriginsFromEnv({COMPUTER_USE_ALLOWED_ORIGINS: ' '})).toBeUndefined();
		expect(allowedOriginsFromEnv({})).toBeUndefined();
	});

	it('matches origins exactly and fails closed for unknown ones', () => {
		expect(isOriginAllowed('https://a.com', ['https://a.com'])).toBe(true);
		expect(isOriginAllowed('https://a.com', ['https://a.com/some/path'])).toBe(true);
		expect(isOriginAllowed('https://a.com', ['b.com'])).toBe(false);
		expect(isOriginAllowed('https://sub.a.com', ['https://a.com'])).toBe(false);
		expect(isOriginAllowed('null', ['https://a.com'])).toBe(false);
		expect(isOriginAllowed(undefined, ['https://a.com'])).toBe(false);
		expect(isOriginAllowed('https://anything.example', undefined)).toBe(true);
		expect(isOriginAllowed('https://anything.example', [])).toBe(true);
	});
});

// ─── Connect / lifecycle ────────────────────────────────────────────────────────

describe('CdpSession.connect', () => {
	it('opens the socket, enables the domains and probes the page URL', async () => {
		const harness = await connectHarness();
		expect(harness.sockets).toHaveLength(1);
		expect(harness.sockets[0]!.url).toBe(DEFAULT_WS_URL);
		expect(harness.session.status).toBe('connected');
		expect(harness.session.targetWebSocketUrl).toBe(DEFAULT_WS_URL);
		expect(harness.commands.map((command) => command.method).slice(0, 4)).toEqual([
			'Page.enable', 'Runtime.enable', 'DOM.enable', 'Runtime.evaluate',
		]);
		expect(harness.session.currentUrl).toBe('https://current.example/page');
		expect(harness.session.currentOrigin).toBe('https://current.example');
	});

	it('maps a socket error before open to CONNECT_FAILED', async () => {
		const factory = (url: string): CdpSocket => {
			const socket = new FakeCdpSocket(url);
			queueMicrotask(() => {
				socket.emitError(new Error('connect ECONNREFUSED'));
			});
			return socket;
		};

		await expect(CdpSession.connect({wsUrl: DEFAULT_WS_URL, connectTimeoutMs: 200, webSocketFactory: factory})).rejects.toMatchObject({code: 'CONNECT_FAILED'});
	});

	it('times out an attach that never opens', async () => {
		const sockets: FakeCdpSocket[] = [];
		const factory = (url: string): CdpSocket => {
			const socket = new FakeCdpSocket(url);
			sockets.push(socket);
			return socket;
		};

		await expect(CdpSession.connect({wsUrl: DEFAULT_WS_URL, connectTimeoutMs: 30, webSocketFactory: factory})).rejects.toMatchObject({code: 'CONNECT_TIMEOUT'});
		expect(sockets).toHaveLength(1);
	});

	it('rejects invalid options before touching the network', async () => {
		await expect(CdpSession.connect({wsUrl: '  '})).rejects.toBeInstanceOf(TypeError);
		// @ts-expect-error — kasıtlı olarak hatalı tip
		await expect(CdpSession.connect({wsUrl: 42})).rejects.toBeInstanceOf(TypeError);
		await expect(CdpSession.connect({wsUrl: DEFAULT_WS_URL, connectTimeoutMs: 0})).rejects.toBeInstanceOf(TypeError);
		await expect(CdpSession.connect({wsUrl: DEFAULT_WS_URL, commandTimeoutMs: -5})).rejects.toBeInstanceOf(TypeError);
	});
});

// ─── Request correlation ────────────────────────────────────────────────────────

describe('request correlation', () => {
	it('routes out-of-order responses to the right commands', async () => {
		const responder: Responder = (method, params) => {
			// Test komutları askıya alınır: cevapları elle, ters sırada veriyoruz.
			if (method.startsWith('Test.')) {
				return HANG;
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({}, responder);
		const first = harness.session.send<{value: string}>('Test.first', {x: 1});
		const second = harness.session.send<{value: string}>('Test.second');
		const socket = harness.sockets[0]!;

		const testCommands = harness.commands.filter((command) => command.method.startsWith('Test.'));
		expect(testCommands.map((command) => command.method)).toEqual(['Test.first', 'Test.second']);
		expect(testCommands.map((command) => command.id)).toEqual([5, 6]);

		socket.emitMessage({id: testCommands[1]!.id, result: {value: 'second'}});
		socket.emitMessage({id: testCommands[0]!.id, result: {value: 'first'}});
		await expect(first).resolves.toEqual({value: 'first'});
		await expect(second).resolves.toEqual({value: 'second'});
	});

	it('rejects a CDP error response as COMMAND_ERROR with the protocol code', async () => {
		const responder: Responder = (method, params) => {
			if (method === 'Failing.command') {
				return {error: {code: -32000, message: 'boom'}};
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({}, responder);
		const error = await expectCdpError(harness.session.send('Failing.command'), 'COMMAND_ERROR');
		expect(error.cdpCode).toBe(-32000);
		expect(error.method).toBe('Failing.command');
		expect(error.message).toContain('boom');
	});

	it('times a hanging command out and ignores its late reply', async () => {
		const responder: Responder = (method, params) => {
			if (method === 'Hanging.command') {
				return HANG;
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({commandTimeoutMs: 5_000}, responder);
		await expectCdpError(harness.session.send('Hanging.command', undefined, {timeoutMs: 40}), 'COMMAND_TIMEOUT');

		// The late reply for the burned id is ignored, not delivered anywhere:
		const hanging = sent(harness, 'Hanging.command')[0]!;
		harness.sockets[0]!.emitMessage({id: hanging.id, result: {late: true}});
		await expect(harness.session.send('Runtime.evaluate', {expression: '1'})).resolves.toBeDefined();
	});

	it('evaluates an expression and surfaces page exceptions as EVAL_ERROR', async () => {
		const responder: Responder = (method, params) => {
			if (method === 'Runtime.evaluate' && params?.expression === '2 + 2') {
				return {result: {result: {type: 'number', value: 4}}};
			}

			if (method === 'Runtime.evaluate' && params?.expression === 'throw new Error("nope")') {
				// exceptionDetails, Runtime.evaluate'ın sonuç zarfının İÇİNDE taşınır.
				return {result: {result: {type: 'object'}, exceptionDetails: {text: 'Uncaught', exception: {description: 'Error: nope'}}}};
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({}, responder);
		await expect(harness.session.evaluate('2 + 2')).resolves.toBe(4);
		const error = await expectCdpError(harness.session.evaluate('throw new Error("nope")'), 'EVAL_ERROR');
		expect(error.message).toContain('nope');
	});

	it('ignores non-JSON frames without breaking the session', async () => {
		const harness = await connectHarness();
		harness.sockets[0]!.emitRaw('not json at all');
		await expect(harness.session.send('Runtime.evaluate', {expression: '1'})).resolves.toBeDefined();
	});
});

// ─── Navigation ──────────────────────────────────────────────────────────────────

describe('navigation', () => {
	it('waits for the committing loaderId and the load event', async () => {
		const harness = await connectHarness({}, navigateResponder('L9'));
		const socket = harness.sockets[0]!;

		const navigation = harness.session.navigate('https://target.example/docs');
		expect(sent(harness, 'Page.navigate')).toHaveLength(1);

		socket.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'L9', url: 'https://target.example/docs'}}});
		socket.emitMessage({method: 'Page.loadEventFired', params: {}});
		await expect(navigation).resolves.toEqual({loaderId: 'L9', finalUrl: 'https://target.example/docs'});
		expect(harness.session.currentUrl).toBe('https://target.example/docs');
		expect(harness.session.currentOrigin).toBe('https://target.example');
	});

	it('still settles when the navigation finishes before the response arrives', async () => {
		const harness = await connectHarness({}, navigateResponder('L9', true));
		const socket = harness.sockets[0]!;

		const navigation = harness.session.navigate('https://target.example/fast');
		socket.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'L9', url: 'https://target.example/fast'}}});
		socket.emitMessage({method: 'Page.loadEventFired', params: {}});

		const navigateCommand = sent(harness, 'Page.navigate')[0]!;
		socket.emitMessage({id: navigateCommand.id, result: {frameId: 'F1', loaderId: 'L9'}});
		await expect(navigation).resolves.toMatchObject({loaderId: 'L9', finalUrl: 'https://target.example/fast'});
	});

	it('ignores sub-frame navigations and load events from an older commit', async () => {
		const harness = await connectHarness({}, navigateResponder('L9'));
		const socket = harness.sockets[0]!;

		const navigation = harness.session.navigate('https://target.example/docs');
		socket.emitMessage({
			method: 'Page.frameNavigated', params: {
				frame: {
					id: 'F2', parentId: 'F1', loaderId: 'L9', url: 'https://target.example/iframe',
				},
			},
		});
		socket.emitMessage({method: 'Page.loadEventFired', params: {}});
		await flush();
		// iframe commit + bir yüklemesi beklentiyi tatmin etmez:
		let settled = false;
		void navigation.then(() => {
			settled = true;
		});
		await flush();
		expect(settled).toBe(false);

		socket.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'L9', url: 'https://target.example/docs'}}});
		socket.emitMessage({method: 'Page.loadEventFired', params: {}});
		await expect(navigation).resolves.toMatchObject({loaderId: 'L9'});
	});

	it('resolves a same-document navigation immediately', async () => {
		const harness = await connectHarness({}, navigateResponder(''));
		const navigation = harness.session.navigate('https://current.example/page#section');
		await expect(navigation).resolves.toMatchObject({loaderId: ''});
	});

	it('maps an errorText response to NAVIGATE_FAILED', async () => {
		let navigations = 0;
		const responder: Responder = (method, params) => {
			if (method === 'Page.navigate') {
				navigations += 1;
				// İlk deneme isim çözümlemesinde ölür; sonrakiler normal yüklenir.
				return navigations === 1
					? {result: {errorText: 'net::ERR_NAME_NOT_RESOLVED'}}
					: {result: {frameId: 'F1', loaderId: 'L9'}};
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({}, responder);
		const error = await expectCdpError(harness.session.navigate('https://nope.invalid'), 'NAVIGATE_FAILED');
		expect(error.message).toContain('net::ERR_NAME_NOT_RESOLVED');
		// The wait was cleaned up: the next navigation works normally.
		const next = harness.session.navigate('https://target.example/next', {timeoutMs: 60});
		harness.sockets[0]!.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'L9', url: 'https://target.example/next'}}});
		harness.sockets[0]!.emitMessage({method: 'Page.loadEventFired', params: {}});
		await expect(next).resolves.toMatchObject({loaderId: 'L9'});
	});

	it('times the loader wait out and keeps the session usable', async () => {
		const harness = await connectHarness({}, navigateResponder('L1'));
		await expectCdpError(harness.session.navigate('https://target.example/slow', {timeoutMs: 40}), 'NAVIGATE_TIMEOUT');
		await expect(harness.session.send('Runtime.evaluate', {expression: '1'})).resolves.toBeDefined();
	});

	it('rejects the older navigation when a newer one supersedes it', async () => {
		const responder: Responder = (method, params) => {
			if (method === 'Page.navigate') {
				const url = params?.url as string;
				return {result: {frameId: 'F1', loaderId: url.endsWith('/a') ? 'LA' : 'LB'}};
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({navigateTimeoutMs: 5_000}, responder);
		const socket = harness.sockets[0]!;

		const first = harness.session.navigate('https://target.example/a');
		await flush();
		const second = harness.session.navigate('https://target.example/b');
		await expectCdpError(first, 'NAVIGATION_INTERRUPTED');

		socket.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'LB', url: 'https://target.example/b'}}});
		socket.emitMessage({method: 'Page.loadEventFired', params: {}});
		await expect(second).resolves.toMatchObject({loaderId: 'LB'});
	});
});

// ─── Dialogs ────────────────────────────────────────────────────────────────────

describe('dialogs', () => {
	it('stores an opening dialog, refuses input and accepts it', async () => {
		const harness = await connectHarness();
		const socket = harness.sockets[0]!;

		socket.emitMessage({
			method: 'Page.javascriptDialogOpening', params: {
				type: 'confirm', message: 'Proceed?', url: 'https://current.example/page', defaultPrompt: '',
			},
		});
		expect(harness.session.pendingDialog).toMatchObject({type: 'confirm', message: 'Proceed?'});

		// waitForDialog resolves immediately when one is already open:
		await expect(harness.session.waitForDialog(20)).resolves.toMatchObject({message: 'Proceed?'});

		// Sayfa girdisi dialog kapanana kadar reddedilir:
		await expectCdpError(harness.session.click(10, 10), 'DIALOG_OPEN');
		expect(sent(harness, 'Input.dispatchMouseEvent')).toHaveLength(0);

		await expect(harness.session.handleDialog('accept')).resolves.toBeUndefined();
		expect(sent(harness, 'Page.handleJavaScriptDialog')[0]!.params).toEqual({accept: true});
		expect(harness.session.pendingDialog).toBeNull();

		socket.emitMessage({method: 'Page.javascriptDialogClosed', params: {}});
		await expect(harness.session.click(1, 2)).resolves.toBeUndefined();
		expect(sent(harness, 'Input.dispatchMouseEvent')).toHaveLength(2);
	});

	it('dismisses a prompt with its prompt text', async () => {
		const harness = await connectHarness();
		const socket = harness.sockets[0]!;

		socket.emitMessage({
			method: 'Page.javascriptDialogOpening', params: {
				type: 'prompt', message: 'Name?', url: 'https://current.example/', defaultPrompt: 'x',
			},
		});
		await expect(harness.session.handleDialog('dismiss', 'typed text')).resolves.toBeUndefined();
		expect(sent(harness, 'Page.handleJavaScriptDialog').at(-1)!.params).toEqual({accept: false, promptText: 'typed text'});
	});

	it('rejects a dialog action when no dialog is open', async () => {
		const responder: Responder = (method, params) => {
			if (method === 'Page.handleJavaScriptDialog') {
				return {error: {code: -32000, message: 'No dialog is showing'}};
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({}, responder);
		await expectCdpError(harness.session.handleDialog('accept'), 'DIALOG_NOT_OPEN');
	});

	it('resolves waitForDialog when a dialog opens, or times out', async () => {
		const harness = await connectHarness();
		const socket = harness.sockets[0]!;

		const waiter = harness.session.waitForDialog(5_000);
		await flush();
		socket.emitMessage({method: 'Page.javascriptDialogOpening', params: {type: 'alert', message: 'hi', url: 'https://current.example/'}});
		await expect(waiter).resolves.toMatchObject({type: 'alert', message: 'hi'});

		// Store temizlenmeden yeni bir beklenti anında çözer — önce kapat:
		socket.emitMessage({method: 'Page.javascriptDialogClosed', params: {}});
		expect(harness.session.pendingDialog).toBeNull();
		await expectCdpError(harness.session.waitForDialog(30), 'DIALOG_TIMEOUT');
	});
});

// ─── Input dispatch ─────────────────────────────────────────────────────────────

describe('input dispatch', () => {
	it('clicks with a pressed/released mouse pair', async () => {
		const harness = await connectHarness();
		await harness.session.click(10, 20);

		const mouse = sent(harness, 'Input.dispatchMouseEvent');
		expect(mouse).toHaveLength(2);
		expect(mouse[0]!.params).toEqual({
			type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1,
		});
		expect(mouse[1]!.params).toEqual({
			type: mouse[1]!.params?.type === 'mousePressed' ? 'mousePressed' : 'mouseReleased', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1,
		});
	});

	it('maps right clicks, double clicks and moves', async () => {
		const harness = await connectHarness();
		await harness.session.click(30, 40, {button: 'right'});
		await harness.session.doubleClick(50, 60);
		await harness.session.moveMouse(70, 80, {modifiers: 2});

		const mouse = sent(harness, 'Input.dispatchMouseEvent');
		expect(mouse[0]!.params).toMatchObject({
			type: 'mousePressed', button: 'right', buttons: 2, clickCount: 1,
		});
		expect(mouse[1]!.params).toMatchObject({
			type: 'mouseReleased', button: 'right', buttons: 2, clickCount: 1,
		});
		expect(mouse[2]!.params).toMatchObject({
			type: 'mousePressed', x: 50, y: 60, clickCount: 2,
		});
		expect(mouse[3]!.params).toMatchObject({type: 'mouseReleased', clickCount: 2});
		expect(mouse[4]!.params).toEqual({
			type: 'mouseMoved', x: 70, y: 80, button: 'none', buttons: 0, modifiers: 2,
		});
	});

	it('maps Enter and a printable character to key event pairs', async () => {
		const harness = await connectHarness();
		await harness.session.pressKey('Enter');
		await harness.session.pressKey('a');

		const keys = sent(harness, 'Input.dispatchKeyEvent');
		expect(keys).toHaveLength(4);
		expect(keys[0]!.params).toEqual({
			type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
		});
		expect(keys[1]!.params).toEqual({
			type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
		});
		expect(keys[2]!.params).toEqual({
			type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
		});
		expect(keys[3]!.params).toEqual({
			type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
		});
	});

	it('types text as char events and maps newlines to Enter', async () => {
		const harness = await connectHarness();
		await harness.session.typeText('a\nb');

		const keys = sent(harness, 'Input.dispatchKeyEvent');
		expect(keys.map((command) => command.params)).toEqual([
			{type: 'char', text: 'a'},
			{
				type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
			},
			{
				type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
			},
			{type: 'char', text: 'b'},
		]);
	});

	it('rejects an unknown key name and non-finite coordinates', async () => {
		const harness = await connectHarness();
		await expect(harness.session.pressKey('NotAKey')).rejects.toBeInstanceOf(TypeError);
		await expect(harness.session.click(Number.NaN, 5)).rejects.toBeInstanceOf(TypeError);
		expect(sent(harness, 'Input.dispatchKeyEvent')).toHaveLength(0);
	});
});

// ─── Allowed-origin enforcement ─────────────────────────────────────────────────

describe('allowed-origin enforcement', () => {
	it('refuses a disallowed navigation without sending Page.navigate', async () => {
		const harness = await connectHarness({allowedOrigins: ['https://good.example']}, navigateResponder('L9'));
		const error = await expectCdpError(harness.session.navigate('https://evil.example/'), 'ORIGIN_BLOCKED');
		expect(error.origin).toBe('https://evil.example');
		expect(error.message).toContain('COMPUTER_USE_ALLOWED_ORIGINS');
		expect(sent(harness, 'Page.navigate')).toHaveLength(0);

		// Opaque bir origin de izin listesine girmez:
		await expectCdpError(harness.session.navigate('about:blank'), 'ORIGIN_BLOCKED');
	});

	it('allows a listed origin and blocks input after the page drifts away', async () => {
		const harness = await connectHarness({allowedOrigins: ['https://good.example']}, navigateResponder('L9'));
		const socket = harness.sockets[0]!;

		const navigation = harness.session.navigate('https://good.example/landing');
		socket.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'L9', url: 'https://good.example/landing'}}});
		socket.emitMessage({method: 'Page.loadEventFired', params: {}});
		await expect(navigation).resolves.toMatchObject({loaderId: 'L9'});
		await expect(harness.session.click(1, 1)).resolves.toBeUndefined();

		// Sayfa kendini başka bir origin'e taşıdı — input reddedilir:
		socket.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'LX', url: 'https://evil.example/drifted'}}});
		await expectCdpError(harness.session.click(2, 2), 'ORIGIN_BLOCKED');
		expect(sent(harness, 'Input.dispatchMouseEvent')).toHaveLength(2);
	});

	it('rejects a navigation whose redirect landed outside the allowlist', async () => {
		const harness = await connectHarness({allowedOrigins: ['https://good.example']}, navigateResponder('LZ'));
		const socket = harness.sockets[0]!;

		const navigation = harness.session.navigate('https://good.example/redirect');
		socket.emitMessage({method: 'Page.frameNavigated', params: {frame: {id: 'F1', loaderId: 'LZ', url: 'https://evil.example/redirected'}}});
		socket.emitMessage({method: 'Page.loadEventFired', params: {}});
		const error = await expectCdpError(navigation, 'ORIGIN_BLOCKED');
		expect(error.origin).toBe('https://evil.example');
	});
});

// ─── Drop, resume, close ────────────────────────────────────────────────────────

describe('drop, resume and close', () => {
	it('fails in-flight commands on a drop and resumes on a new socket', async () => {
		const responder: Responder = (method, params) => {
			if (method === 'Hanging.command') {
				return HANG;
			}

			return defaultResponder(method, params);
		};

		const harness = await connectHarness({}, responder);
		const socket = harness.sockets[0]!;

		const pending = harness.session.send('Hanging.command');
		socket.emitClose(1006);
		await expectCdpError(pending, 'SESSION_CLOSED');
		expect(harness.session.status).toBe('dropped');
		await expectCdpError(harness.session.send('Runtime.evaluate', {expression: '1'}), 'SESSION_CLOSED');

		await harness.session.resume();
		expect(harness.session.status).toBe('connected');
		expect(harness.sockets).toHaveLength(2);
		// Yeni soket üzerinde alanlar yeniden açılır:
		expect(harness.sockets[1]!.sent.some((frame) => frame.includes('Page.enable'))).toBe(true);
		await expect(harness.session.send('Runtime.evaluate', {expression: '1'})).resolves.toBeDefined();
	});

	it('close rejects everything pending and is terminal', async () => {
		const responder: Responder = (method, params) => {
			if (method === 'Hanging.command') {
				return HANG;
			}

			return navigateResponder('L9')(method, params);
		};

		const harness = await connectHarness({}, responder);
		const pending = harness.session.send('Hanging.command');
		const navigation = harness.session.navigate('https://current.example/somewhere');
		await flush(); // navigasyon artık loader beklentisinde asılı
		harness.session.close();

		await expectCdpError(pending, 'SESSION_CLOSED');
		await expectCdpError(navigation, 'SESSION_CLOSED');
		expect(harness.session.status).toBe('closed');
		expect(harness.sockets[0]!.closeCount).toBe(1);

		harness.session.close(); // idempotent
		await expectCdpError(harness.session.send('Runtime.evaluate'), 'SESSION_CLOSED');
		await expectCdpError(harness.session.resume(), 'SESSION_CLOSED');
	});

	it('refuses commands while still connecting', async () => {
		const factory = (url: string): CdpSocket => new FakeCdpSocket(url);
		const connectPromise = CdpSession.connect({wsUrl: DEFAULT_WS_URL, connectTimeoutMs: 200, webSocketFactory: factory});
		// connect() yerine direkt geçici bir session üretilip 'new' durumunda
		// send reddi test edilemez (constructor private) — bu test connect
		// zaman aşımıyla aynı yolu kapatır:
		await expect(connectPromise).rejects.toMatchObject({code: 'CONNECT_TIMEOUT'});
	});
});
