import {describe, expect, it} from 'vitest';
import {isPlatformBackend} from '../backend.js';
import {FakeBackend, type FakeTopology} from './backend.js';

const TOPOLOGIES: FakeTopology[] = [
	'single', 'dual-left', 'dual-right', 'scale-125', 'scale-150', 'scale-200',
];

describe('FakeBackend topologies', () => {
	it('builds one 1920x1080@1 display for the single topology', async () => {
		const displays = await new FakeBackend({topology: 'single'}).listDisplays();
		expect(displays).toEqual([{
			id: 0, name: 'Display 0', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true,
		}]);
	});

	it('places the secondary to the left in dual-left', async () => {
		const displays = await new FakeBackend({topology: 'dual-left'}).listDisplays();
		expect(displays).toHaveLength(2);
		expect(displays[0]).toMatchObject({
			id: 0, x: 0, y: 0, primary: true,
		});
		expect(displays[1]).toMatchObject({
			id: 1, x: -1920, y: 0, primary: false,
		});
	});

	it('places the secondary to the right in dual-right', async () => {
		const displays = await new FakeBackend({topology: 'dual-right'}).listDisplays();
		expect(displays).toHaveLength(2);
		expect(displays[1]).toMatchObject({
			id: 1, x: 1920, y: 0, primary: false,
		});
	});

	it.each([
		['scale-125', 1.25, 2400, 1350],
		['scale-150', 1.5, 2880, 1620],
		['scale-200', 2, 3840, 2160],
	] as const)('reports the %s DPI scale and physical bounds', async (topology, scale, width, height) => {
		const displays = await new FakeBackend({topology}).listDisplays();
		expect(displays).toHaveLength(1);
		expect(displays[0]).toMatchObject({
			scale, width, height, x: 0, y: 0, primary: true,
		});
	});

	it('defaults to the single topology', () => {
		expect(new FakeBackend().selectedTopology).toBe('single');
	});

	it('returns defensive copies of the display list', async () => {
		const backend = new FakeBackend({topology: 'dual-left'});
		const first = await backend.listDisplays();
		first[0]!.width = 1;
		const second = await backend.listDisplays();
		expect(second[0]!.width).toBe(1920);
	});
});

describe('FakeBackend.capture', () => {
	it('captures the primary display by default with a deterministic buffer', async () => {
		const backend = new FakeBackend();
		const result = await backend.capture();
		expect(result).toMatchObject({
			width: 1920, height: 1080, origin: {x: 0, y: 0}, scale: 1, displayId: 0,
		});
		expect(Buffer.isBuffer(result.data)).toBe(true);
		expect(result.data.subarray(0, 7).toString('utf8')).toBe('CUFAKE|');
		expect(result.data).toEqual((await backend.capture()).data);
	});

	it('captures the requested display in a dual topology', async () => {
		const backend = new FakeBackend({topology: 'dual-right'});
		const result = await backend.capture({displayId: 1});
		expect(result).toMatchObject({
			origin: {x: 1920, y: 0}, displayId: 1, width: 1920, height: 1080,
		});
	});

	it('honours a region override for origin and dimensions', async () => {
		const backend = new FakeBackend();
		const result = await backend.capture({
			region: {
				x: 10, y: 20, width: 100, height: 50,
			},
		});
		expect(result).toMatchObject({
			origin: {x: 10, y: 20}, width: 100, height: 50, displayId: 0,
		});
	});

	it('rejects unknown display ids and non-positive regions', async () => {
		const backend = new FakeBackend();
		await expect(backend.capture({displayId: 9})).rejects.toThrow(/no display with id 9/);
		await expect(backend.capture({
			region: {
				x: 0, y: 0, width: 0, height: 10,
			},
		})).rejects.toThrow(RangeError);
	});

	it('returns distinct buffers for concurrent captures', async () => {
		const backend = new FakeBackend();
		const [first, second] = await Promise.all([backend.capture(), backend.capture()]);
		expect(first.data).not.toBe(second.data);
		expect(first.data.equals(second.data)).toBe(true);
	});
});

describe('FakeBackend call recording', () => {
	it('records every operation with its arguments and a monotonic seq', async () => {
		const backend = new FakeBackend();
		await backend.move(12, 34);
		await backend.click();
		await backend.down('right');
		await backend.up('right');
		await backend.scroll('down', 250);
		await backend.typeText('hello');
		await backend.pressKey(['ctrl', 's']);
		await backend.focusWindow('Editor');
		await backend.closeWindow('Editor');

		expect(backend.getCalls()).toEqual([
			{seq: 1, method: 'move', args: [12, 34]},
			{seq: 2, method: 'click', args: ['left']},
			{seq: 3, method: 'down', args: ['right']},
			{seq: 4, method: 'up', args: ['right']},
			{seq: 5, method: 'scroll', args: ['down', 250]},
			{seq: 6, method: 'typeText', args: ['hello']},
			{seq: 7, method: 'pressKey', args: [['ctrl', 's']]},
			{seq: 8, method: 'focusWindow', args: ['Editor']},
			{seq: 9, method: 'closeWindow', args: ['Editor']},
		]);
	});

	it('records capture options and listDisplays', async () => {
		const backend = new FakeBackend({topology: 'dual-left'});
		await backend.capture({
			displayId: 1, region: {
				x: -5, y: 0, width: 8, height: 9,
			},
		});
		await backend.listDisplays();
		expect(backend.getCalls()).toEqual([
			{
				seq: 1, method: 'capture',
				args: [{
					displayId: 1, region: {
						x: -5, y: 0, width: 8, height: 9,
					},
				}],
			},
			{seq: 2, method: 'listDisplays', args: []},
		]);
	});

	it('clears the log and returns snapshots that cannot mutate it', async () => {
		const backend = new FakeBackend();
		await backend.move(1, 1);
		const snapshot = backend.getCalls();
		snapshot[0]!.args[0] = 999;
		expect(backend.getCalls()[0]!.args[0]).toBe(1);
		backend.clearCalls();
		expect(backend.getCalls()).toEqual([]);
	});

	it('tracks pointer position and held buttons', async () => {
		const backend = new FakeBackend();
		await backend.move(42, 7);
		await backend.down('middle');
		await backend.down('left');
		await backend.up('middle');
		expect(backend.getPosition()).toEqual({x: 42, y: 7});
		expect(backend.getHeldButtons()).toEqual(['left']);
	});
});

describe('FakeBackend concurrency', () => {
	it('records invocation order without assuming completion order', async () => {
		const backend = new FakeBackend();
		const settle = async (ms: number): Promise<void> => new Promise((resolve) => {
			setTimeout(resolve, ms);
		});

		const finished: string[] = [];
		const run = async (ms: number, op: () => Promise<void>, label: string): Promise<void> => {
			await op(); // records synchronously at invocation time
			await settle(ms); // completion is deliberately out of order
			finished.push(label);
		};

		await Promise.all([
			run(30, async () => backend.move(1, 2), 'move'),
			run(5, async () => backend.click('right'), 'click'),
			run(15, async () => backend.pressKey(['a']), 'pressKey'),
		]);

		// Track actual completion order (Promise.all itself preserves input order).
		expect(finished).toEqual(['click', 'pressKey', 'move']);
		expect(backend.getCalls().map((call) => call.method)).toEqual(['move', 'click', 'pressKey']);
		expect(backend.getCalls().map((call) => call.seq)).toEqual([1, 2, 3]);
		expect(backend.getCalls().map((call) => call.args)).toEqual([
			[1, 2], ['right'], [['a']],
		]);
	});
});

describe('FakeBackend interface conformance', () => {
	it('satisfies PlatformBackend for every topology', () => {
		for (const topology of TOPOLOGIES) {
			expect(isPlatformBackend(new FakeBackend({topology}))).toBe(true);
		}
	});
});
