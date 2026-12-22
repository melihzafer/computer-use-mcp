/** The stdio server must not outlive its client. */
import {PassThrough} from 'node:stream';
import {
	afterEach, describe, expect, it, vi,
} from 'vitest';
import {exitWhenClientLeaves} from './main.js';

afterEach(() => {
	vi.useRealTimers();
});

describe('exitWhenClientLeaves', () => {
	it('cleans up once and exits when stdin ends', async () => {
		const stdin = new PassThrough();
		const cleanup = vi.fn(async () => undefined);
		const exit = vi.fn();
		exitWhenClientLeaves(stdin, cleanup, exit);
		stdin.resume();
		expect(exit).not.toHaveBeenCalled();

		stdin.end();
		await vi.waitFor(() => {
			expect(exit).toHaveBeenCalledWith(0);
		});
		stdin.destroy();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it('exits when stdin closes without ending', async () => {
		const stdin = new PassThrough();
		const exit = vi.fn();
		exitWhenClientLeaves(stdin, async () => undefined, exit);
		stdin.destroy();
		await vi.waitFor(() => {
			expect(exit).toHaveBeenCalledWith(0);
		});
	});

	it('still exits when cleanup fails or hangs', async () => {
		const failing = new PassThrough();
		const exitFailing = vi.fn();
		exitWhenClientLeaves(failing, async () => {
			throw new Error('cleanup failed');
		}, exitFailing);
		failing.destroy();
		await vi.waitFor(() => {
			expect(exitFailing).toHaveBeenCalledWith(0);
		});

		vi.useFakeTimers();
		const hanging = new PassThrough();
		const exitHanging = vi.fn();
		exitWhenClientLeaves(hanging, async () => new Promise<void>(() => {
			// Never settles.
		}), exitHanging);
		hanging.emit('end');
		await vi.advanceTimersByTimeAsync(2500);
		expect(exitHanging).toHaveBeenCalledWith(0);
	});
});
