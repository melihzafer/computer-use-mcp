import {describe, expect, it} from 'vitest';
import {InputLock} from './inputLock.js';

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return {promise, resolve};
}

/** Drain a few microtask turns so queued continuations get a chance to run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 6; i += 1) {
		// eslint-disable-next-line no-await-in-loop
		await Promise.resolve();
	}
}

describe('InputLock', () => {
	it('runs queued tasks in strict FIFO order', async () => {
		const lock = new InputLock();
		const events: string[] = [];
		const gateA = deferred<void>();
		const gateB = deferred<void>();

		const first = lock.runExclusive(async () => {
			events.push('a:start');
			await gateA.promise;
			events.push('a:end');
		});
		const second = lock.runExclusive(async () => {
			events.push('b:start');
			await gateB.promise;
			events.push('b:end');
		});
		const third = lock.runExclusive(() => {
			events.push('c');
		});

		await flush();
		expect(events).toEqual(['a:start']);
		expect(lock.pendingCount).toBe(2);

		gateA.resolve();
		await flush();
		expect(events).toEqual(['a:start', 'a:end', 'b:start']);
		expect(lock.pendingCount).toBe(1);

		gateB.resolve();
		await Promise.all([first, second, third]);
		expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end', 'c']);
		expect(lock.pendingCount).toBe(0);
	});

	it('never lets two running tasks interleave', async () => {
		const lock = new InputLock();
		const events: string[] = [];

		const task = async (id: string): Promise<void> => {
			events.push(`${id}:1`);
			await flush();
			events.push(`${id}:2`);
			await flush();
			events.push(`${id}:3`);
		};

		await Promise.all([
			lock.runExclusive(async () => {
				await task('a');
			}),
			lock.runExclusive(async () => {
				await task('b');
			}),
			lock.runExclusive(async () => {
				await task('c');
			}),
		]);

		expect(events).toEqual([
			'a:1',
			'a:2',
			'a:3',
			'b:1',
			'b:2',
			'b:3',
			'c:1',
			'c:2',
			'c:3',
		]);
	});

	it('rejects a queued waiter on abort without entering its task', async () => {
		const lock = new InputLock();
		const gate = deferred<void>();
		const controller = new AbortController();
		let entered = false;

		const running = lock.runExclusive(async () => {
			await gate.promise;
		});
		const queued = lock.runExclusive(() => {
			entered = true;
		}, {signal: controller.signal});

		await flush();
		expect(lock.pendingCount).toBe(1);

		controller.abort('cancelled');
		await expect(queued).rejects.toBe('cancelled');
		expect(entered).toBe(false);
		expect(lock.pendingCount).toBe(0);

		gate.resolve();
		await running;
		await expect(lock.runExclusive(() => 'ok')).resolves.toBe('ok');
	});

	it('rejects an already-aborted call without entering its task', async () => {
		const lock = new InputLock();
		const controller = new AbortController();
		controller.abort('pre-aborted');
		let entered = false;

		const result = lock.runExclusive(() => {
			entered = true;
		}, {signal: controller.signal});

		await expect(result).rejects.toBe('pre-aborted');
		expect(entered).toBe(false);
		expect(lock.pendingCount).toBe(0);
	});

	it('ignores an abort that happens after acquisition and still releases the lock', async () => {
		const lock = new InputLock();
		const controller = new AbortController();
		const gate = deferred<void>();
		let finished = false;

		const running = lock.runExclusive(async () => {
			controller.abort('too-late');
			await gate.promise;
			finished = true;
			return 'done';
		}, {signal: controller.signal});

		await flush();
		expect(lock.pendingCount).toBe(0);
		gate.resolve();
		await expect(running).resolves.toBe('done');
		expect(finished).toBe(true);
		expect(controller.signal.aborted).toBe(true);
		await expect(lock.runExclusive(() => 'next')).resolves.toBe('next');
	});

	it('allows reentrant tasks keyed by the current owner token', async () => {
		const lock = new InputLock();
		const token = Symbol('owner');
		const events: string[] = [];
		const gate = deferred<void>();

		const outer = lock.runExclusive(async () => {
			events.push('outer:start');
			const inner = await lock.runExclusive(() => {
				events.push('inner');
				return 'inner-value';
			}, {owner: token});
			expect(inner).toBe('inner-value');
			events.push('outer:end');
			await gate.promise;
		}, {owner: token});

		const other = lock.runExclusive(() => {
			events.push('other');
		});

		await flush();
		expect(events).toEqual(['outer:start', 'inner', 'outer:end']);
		expect(lock.pendingCount).toBe(1);

		gate.resolve();
		await Promise.all([outer, other]);
		expect(events).toEqual(['outer:start', 'inner', 'outer:end', 'other']);
		expect(lock.pendingCount).toBe(0);
	});

	it('does not reenter for a different owner token', async () => {
		const lock = new InputLock();
		const holder = Symbol('holder');
		const other = Symbol('other');
		const events: string[] = [];
		const gate = deferred<void>();

		const running = lock.runExclusive(async () => {
			events.push('holder:start');
			await gate.promise;
			events.push('holder:end');
		}, {owner: holder});

		const queued = lock.runExclusive(() => {
			events.push('other');
		}, {owner: other});

		await flush();
		expect(events).toEqual(['holder:start']);
		expect(lock.pendingCount).toBe(1);

		gate.resolve();
		await Promise.all([running, queued]);
		expect(events).toEqual(['holder:start', 'holder:end', 'other']);
	});

	it('releases the lock when the task throws', async () => {
		const lock = new InputLock();
		await expect(lock.runExclusive(() => {
			throw new Error('boom');
		})).rejects.toThrow('boom');
		expect(lock.pendingCount).toBe(0);
		await expect(lock.runExclusive(() => 'recovered')).resolves.toBe('recovered');
	});
});
