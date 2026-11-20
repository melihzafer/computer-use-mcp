/**
 * FIFO input mutex (M3.3 / WS3.3).
 *
 * Every input action funnels through `runExclusive` so two concurrently
 * dispatched actions can never interleave their keystrokes/pointer moves.
 * The queue is strict FIFO: a task that arrives later waits for every earlier
 * waiter, even if the lock is currently free but a waiter has not been handed
 * it yet (there is no "barging").
 *
 * Abort contract:
 * - an already-aborted signal rejects before the task is entered;
 * - a signal that aborts *while queued* removes the waiter from the queue and
 *   rejects with `signal.reason`, so the task body never runs;
 * - a signal that aborts *after* acquisition is ignored. A running task is
 *   never pre-empted — it finishes and releases the lock in `finally`, so a
 *   held key/button is always cleaned up. Cooperative cancellation inside the
 *   task body remains the caller's responsibility.
 *
 * Reentrancy is opt-in and keyed by an identity token (`symbol` or object).
 * Nested calls that pass the *current holder's* token run immediately without
 * queueing (and without releasing the lock); the outer task still owns the
 * lock until its own `finally`. A different/missing token queues normally.
 *
 * Framework-free: imports nothing and uses only built-ins.
 */

/** Identity token used to opt into reentrant acquisition. */
export type LockOwner = object | symbol;

/** Options accepted by {@link InputLock.runExclusive}. */
export type RunExclusiveOptions = {
	/** Cancels a *queued* acquisition; see the abort contract above. */
	signal?: AbortSignal | undefined;
	/** Reentrant token; must match the current holder to take the fast path. */
	owner?: LockOwner | undefined;
};

type Waiter = {
	owner: LockOwner | undefined;
	signal: AbortSignal | undefined;
	resolve: () => void;
	reject: (reason: unknown) => void;
	onAbort: (() => void) | undefined;
	/** False once the waiter has been granted or cancelled. */
	active: boolean;
};

/** Read the abort reason defensively (Node always sets one, older hosts may not). */
function abortReason(signal: AbortSignal): unknown {
	const reason: unknown = signal.reason ?? new Error('The operation was aborted.');
	return reason;
}

export class InputLock {
	private locked = false;
	private owner: LockOwner | undefined;
	private readonly queue: Waiter[] = [];

	/** Number of tasks waiting for the lock; excludes the current holder. */
	get pendingCount(): number {
		return this.queue.length;
	}

	/**
	 * Run `task` while holding the lock exclusively. Returns the task's value
	 * (or rejects with its error); the lock is always released afterwards.
	 */
	async runExclusive<T>(task: () => T | Promise<T>, options: RunExclusiveOptions = {}): Promise<T> {
		const {signal, owner} = options;
		if (signal?.aborted === true) {
			throw abortReason(signal);
		}

		// Reentrant fast path: same identity as the holder, so no queueing and
		// no release — the outer task remains the owner.
		if (this.locked && owner !== undefined && owner === this.owner) {
			return task();
		}

		await this.acquire(owner, signal);
		try {
			this.owner = owner;
			return await task();
		} finally {
			this.release();
		}
	}

	/** Acquire the lock, queueing fairly when it is currently held. */
	private async acquire(owner: LockOwner | undefined, signal: AbortSignal | undefined): Promise<void> {
		if (!this.locked && this.queue.length === 0) {
			this.locked = true;
			this.owner = owner;
			return Promise.resolve();
		}

		return new Promise<void>((resolve, reject) => {
			const waiter: Waiter = {
				owner,
				signal,
				resolve,
				reject,
				onAbort: undefined,
				active: true,
			};

			const onAbort = (): void => {
				if (!waiter.active || signal === undefined) {
					return;
				}

				waiter.active = false;
				const index = this.queue.indexOf(waiter);
				if (index !== -1) {
					this.queue.splice(index, 1);
				}

				this.detach(waiter);
				// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
				reject(abortReason(signal));
			};

			waiter.onAbort = onAbort;
			this.queue.push(waiter);
			if (signal !== undefined) {
				signal.addEventListener('abort', onAbort, {once: true});
			}
		});
	}

	/** Hand the lock to the next live waiter, or unlock when the queue is empty. */
	private release(): void {
		while (this.queue.length > 0) {
			const waiter = this.queue.shift();
			if (waiter === undefined) {
				break;
			}

			if (!waiter.active) {
				continue;
			}

			waiter.active = false;
			this.detach(waiter);

			// A waiter whose signal fired just before hand-off is rejected here
			// instead of being allowed to enter its task.
			if (waiter.signal?.aborted === true) {
				waiter.reject(abortReason(waiter.signal));
				continue;
			}

			this.owner = waiter.owner;
			waiter.resolve();
			return;
		}

		this.locked = false;
		this.owner = undefined;
	}

	/** Stop listening for a waiter's abort once it is no longer cancellable. */
	private detach(waiter: Waiter): void {
		if (waiter.onAbort !== undefined) {
			waiter.signal?.removeEventListener('abort', waiter.onAbort);
			waiter.onAbort = undefined;
		}
	}
}
