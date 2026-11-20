/**
 * Run control for multi-step tool execution (M3.5 / WS3.5).
 *
 * A batch (or any multi-step run) needs two cooperative stop signals that
 * unit tests must be able to drive deterministically:
 *
 * - an `AbortSignal` — cancelled by the host (the MCP client cancelled the
 *   request, the transport dropped, an operator hit the e-stop);
 * - a deadline — a total millisecond budget for the whole run, so a batch
 *   can never wedge the input mutex for minutes on a slow desktop.
 *
 * `createRunControl` bundles both into one small checkpoint object. The
 * loop contract is deliberately cooperative: the runner calls
 * `throwIfAborted()` between steps (never mid-step — a started step is
 * allowed to finish so held keys/buttons are always released by the
 * executor's own `finally` blocks), and may consult `remainingMs()` to
 * skip steps it knows cannot fit the budget. Time comes from an injectable
 * `clock` so tests never depend on real timers.
 *
 * M6 adds the operator's e-stop as a THIRD stop source: an optional
 * `checkpoint` hook that `throwIfAborted()` runs FIRST — before the
 * signal and the deadline — so an engaged e-stop is always the reported
 * stop cause instead of losing a classification race.
 *
 * Framework-free: imports nothing.
 */

/** Options accepted by {@link createRunControl}. */
export type RunControlOptions = {
	/**
	 * Total budget in milliseconds, measured from control creation. Zero
	 * expires the run immediately; undefined means no deadline.
	 */
	deadlineMs?: number | undefined;
	/** Cancels the run between steps; already-aborted stops before step 1. */
	signal?: AbortSignal | undefined;
	/** Millisecond clock for the deadline; defaults to `Date.now`. */
	clock?: (() => number) | undefined;
	/**
	 * E-stop checkpoint (M6): called FIRST inside
	 * {@link RunControl.throwIfAborted}, before the abort signal and the
	 * deadline, so an engaged operator stop is always the reported cause.
	 * A checkpoint that throws (an EstopError from the process e-stop)
	 * stops the run before any later check can race it; absent = no
	 * e-stop hook, the historical two-signal behaviour.
	 */
	checkpoint?: (() => void) | undefined;
};

/** The cooperative stop/checkpoint surface handed to a multi-step runner. */
export type RunControl = {
	/** The abort signal this run watches, when one was given. */
	readonly signal: AbortSignal | undefined;
	/** Clock reading at control creation. */
	readonly startedAt: number;
	/** Clock reading the deadline expires at; undefined when there is none. */
	readonly deadlineAt: number | undefined;
	/**
	 * Stop check. Throws when the run must not continue:
	 * - the e-stop checkpoint, if any, ran FIRST and may throw its own
	 *   stop error (an engaged operator halt wins every race);
	 * - the signal aborted → the signal's reason (a defensive default
	 *   when the host never set one);
	 * - the deadline, if any, expired → {@link DeadlineExceededError}.
	 */
	throwIfAborted(): void;
	/**
	 * Milliseconds left before the deadline; `Infinity` with no deadline.
	 * Never negative — an expired run reports 0, not a negative budget.
	 */
	remainingMs(): number;
	/** True when the deadline, if any, has passed. */
	expired(): boolean;
};

/** Thrown by {@link RunControl.throwIfAborted} when the deadline is gone. */
export class DeadlineExceededError extends Error {
	/** The total budget that was exceeded, in milliseconds. */
	readonly budgetMs: number;
	/** How much of the budget had actually elapsed, in milliseconds. */
	readonly elapsedMs: number;

	constructor(budgetMs: number, elapsedMs: number) {
		super(`The run exceeded its deadline: ${budgetMs} ms were budgeted and ${elapsedMs} ms have elapsed. `
			+ 'No further steps will start; retry the remaining steps as a new call.');
		this.name = 'DeadlineExceededError';
		this.budgetMs = budgetMs;
		this.elapsedMs = elapsedMs;
	}
}

/** Read the abort reason defensively (Node always sets one, older hosts may not). */
function abortReason(signal: AbortSignal): unknown {
	const reason: unknown = signal.reason ?? new Error('The operation was aborted.');
	return reason;
}

/**
 * Create the run control for one multi-step run. Throws `TypeError` on a
 * degenerate `deadlineMs` (non-finite or negative) instead of silently
 * minting a run that never expires or expires in the past by accident.
 */
export function createRunControl(options: RunControlOptions = {}): RunControl {
	const clock = options.clock ?? Date.now;
	const {deadlineMs, checkpoint} = options;
	if (deadlineMs !== undefined && (!Number.isFinite(deadlineMs) || deadlineMs < 0)) {
		throw new TypeError(`createRunControl: deadlineMs must be a finite number of at least zero, got ${String(deadlineMs)}`);
	}

	const {signal} = options;
	const startedAt = clock();
	const deadlineAt = deadlineMs === undefined ? undefined : startedAt + deadlineMs;

	return {
		signal,
		startedAt,
		deadlineAt,
		throwIfAborted(): void {
			// The e-stop checkpoint runs FIRST: an engaged operator stop
			// must be the reported cause, never a racing host abort or a
			// deadline. A throwing checkpoint ends the run right here.
			checkpoint?.();

			if (signal?.aborted === true) {
				throw abortReason(signal);
			}

			if (deadlineAt !== undefined && clock() >= deadlineAt) {
				throw new DeadlineExceededError(deadlineMs!, Math.max(0, clock() - startedAt));
			}
		},
		remainingMs(): number {
			if (deadlineAt === undefined) {
				return Number.POSITIVE_INFINITY;
			}

			return Math.max(0, deadlineAt - clock());
		},
		expired(): boolean {
			return deadlineAt !== undefined && clock() >= deadlineAt;
		},
	};
}
