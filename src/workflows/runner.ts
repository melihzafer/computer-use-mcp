/**
 * The workflows-v2 runner (M8.1 / WS8.1).
 *
 * validateWorkflow (format.ts) answers "is this document well-shaped?";
 * this module answers "what happens when it runs?". It is the layer's
 * one engine, and it keeps the layer's no-side-effects discipline by
 * INJECTING every effect: tool dispatch (executor), condition
 * evaluation (evaluate), sub-workflows (workflows), time (clock) and
 * waiting (sleep). The only real timer is the default sleep; tests and
 * the tool layer inject their own, so no test ever waits on a clock.
 *
 * Execution contract:
 *
 * - steps run IN ORDER, each completing before the next starts — a
 *   step may consume the previous one's result (expect and if
 *   predicates receive the last tool step's resolved value);
 * - failures are typed, never thrown: runWorkflow returns
 *   {ok: false, errors} exactly like validateWorkflow does. The
 *   pre-run checks reuse the shared INVALID_* codes the rest of the
 *   layer mints; everything only a run can discover gets a
 *   runner-owned code (see {@link WorkflowRunErrorCode});
 * - the trace records one entry per COMPLETED step occurrence — leaf
 *   steps as they finish, composite steps (retry/if/call) after their
 *   children — with the full sub-workflow-prefixed path, so a failed
 *   run explains itself without a debugger;
 * - cancellation is cooperative, the same rule the batch runner
 *   (core/stepRunner.ts) applies: the signal is checked between
 *   steps and between retry attempts, an in-flight wait finishes, and
 *   an executor rejection that lands while the signal is aborted is
 *   classified CANCELLED, never as a phantom failed step. The wiring
 *   that builds the executor owns forwarding the signal into it;
 * - `call` depth is capped at {@link MAX_CALL_DEPTH}: a workflow that
 *   calls itself (directly or through a cycle) must not recurse
 *   without bound. The signal remains the run-time backstop.
 *
 * Every document handed to the runner is re-validated — including
 * sub-workflows — because a typed WorkflowV2 may have crossed a
 * boundary since it was validated, the same defense in depth
 * migrate.ts applies when it re-runs validateWorkflow on its own
 * output. The one throw left is a degenerate `options` object (a
 * missing executor is host wiring damage): createRunControl mints the
 * same TypeError for a degenerate deadline budget.
 */
import {type JsonObject} from '../core/types.js';
import {type WorkflowError, type WorkflowErrorCode} from './errors.js';
import {type EnvironmentFingerprint, sameFingerprint} from './fingerprint.js';
import {
	type CallStep,
	type ExpectStep,
	type IfStep,
	type RetryStep,
	type ToolStep,
	type WorkflowExpectation,
	type WorkflowStep,
	type WorkflowStepKind,
	type WorkflowV2,
	validateWorkflow,
} from './format.js';
import {resolveParameterValues, substituteParameters, type WorkflowParameterValues} from './parameters.js';
import {type WorkflowTargetSpec} from './targets.js';

// ─── Injected wiring ────────────────────────────────────────────────────────────

/**
 * One tool dispatch handed to the executor. `args` are already
 * substituted; the object always carries all five keys (absent ones
 * as undefined) so wiring can destructure once. `target` passes the
 * recorded spec through untouched — resolving it through the ladder
 * (targets.ts) is wiring work, not runner policy.
 */
export type WorkflowToolCall = {
	tool: string;
	action?: string | undefined;
	args: JsonObject;
	ref?: string | undefined;
	target?: WorkflowTargetSpec | undefined;
};

/**
 * Tool dispatch wiring. Resolving = the call succeeded, and the
 * resolved value becomes the run's "last result" for expect/if
 * predicates; rejecting = the call failed, with the rejection's
 * message extracted like every repo runner extracts it. The executor
 * is a closure — the wiring that builds it owns signal forwarding.
 */
export type WorkflowToolExecutor = (call: WorkflowToolCall) => Promise<unknown>;

/**
 * Evaluates one expectation against the run's observable state. The
 * runner never observes the screen itself — the wiring injects this
 * predicate, and `lastResult` is the most recent tool step's resolved
 * value in THIS run's scope (a called sub-workflow starts fresh).
 */
export type WorkflowExpectationPredicate = (
	expectation: WorkflowExpectation,
	lastResult: unknown,
) => boolean | Promise<boolean>;

/** Options accepted by {@link runWorkflow}. */
export type WorkflowRunOptions = {
	/**
	 * Caller-supplied parameter values, resolved against the
	 * workflow's declarations before any step runs. Unvalidated input
	 * in, typed INVALID_PARAMETERS errors out — never trusted.
	 */
	parameters?: unknown;
	/** Tool dispatch wiring; required (a run without one is a TypeError). */
	executor: WorkflowToolExecutor;
	/**
	 * Predicate for expect steps and if conditions. Required only
	 * when the workflow actually uses them; absent + used = a typed
	 * STEP_FAILED naming options.evaluate.
	 */
	evaluate?: WorkflowExpectationPredicate | undefined;
	/**
	 * The CURRENT environment's fingerprint, captured by the caller
	 * (the runner cannot observe the environment). A workflow that
	 * records a fingerprint fails closed unless this CONFIRMS sameness.
	 */
	fingerprint?: EnvironmentFingerprint | undefined;
	/** Cancels the run cooperatively: between steps, attempts and polls. */
	signal?: AbortSignal | undefined;
	/** Millisecond clock for expect budgets; defaults to `Date.now`. */
	clock?: (() => number) | undefined;
	/**
	 * Injectable wait for retry delays and expect polls; defaults to a
	 * plain timer. A rejecting sleep is treated as the waiting step's
	 * failure, never as a crash of the run.
	 */
	sleep?: ((ms: number) => Promise<void>) | undefined;
	/** Sub-workflows callable by `call` steps, keyed by name. */
	workflows?: ReadonlyMap<string, WorkflowV2> | undefined;
};

/** The run-wide dependencies one workflow run carries; sub-runs inherit them unchanged. */
type RunDependencies = {
	executor: WorkflowToolExecutor;
	evaluate: WorkflowExpectationPredicate | undefined;
	workflows: ReadonlyMap<string, WorkflowV2> | undefined;
	fingerprint: EnvironmentFingerprint | undefined;
	signal: AbortSignal | undefined;
	clock: () => number;
	sleep: (ms: number) => Promise<void>;
};

/** One workflow run's execution context: the shared dependencies plus per-run state. */
type RunContext = RunDependencies & {
	/** Resolved parameter values substituted into this run's steps. */
	values: WorkflowParameterValues;
	/** The flat trace shared across the whole run, sub-workflows included. */
	trace: WorkflowTraceEntry[];
	/** Current call depth; the entry run starts at 0. */
	depth: number;
	/** Prepended to every path this run records (`steps[0] > ` inside a called sub-workflow). */
	pathPrefix: string;
	/** The most recent tool step's resolved value in this run's scope. */
	lastResult: unknown;
};

// ─── Errors ─────────────────────────────────────────────────────────────────────

/**
 * Stable failure codes for one run. The shared family (errors.ts) is
 * inherited wholesale because pre-run failures pass the layer's minted
 * errors through verbatim — the runner's own checks mint only the two
 * shared codes (validation, parameter resolution, substitution), never
 * MIGRATION_FAILED or TARGET_UNRESOLVED — and everything only a run
 * can discover gets a runner-owned code.
 */
export type WorkflowRunErrorCode =
	| WorkflowErrorCode
	| 'FINGERPRINT_MISMATCH'
	| 'STEP_FAILED'
	| 'EXPECT_FAILED'
	| 'RETRY_EXHAUSTED'
	| 'WORKFLOW_NOT_FOUND'
	| 'CALL_DEPTH_EXCEEDED'
	| 'CANCELLED';

/**
 * Compile-time-exhaustive registry: every {@link WorkflowRunErrorCode}
 * must appear here, and {@link isWorkflowRunErrorCode} accepts nothing
 * outside it — the same discipline WORKFLOW_ERROR_CODES enforces.
 */
const WORKFLOW_RUN_ERROR_CODES: Readonly<Record<WorkflowRunErrorCode, true>> = {
	INVALID_PARAMETERS: true,
	INVALID_WORKFLOW: true,
	MIGRATION_FAILED: true,
	TARGET_UNRESOLVED: true,
	FINGERPRINT_MISMATCH: true,
	STEP_FAILED: true,
	EXPECT_FAILED: true,
	RETRY_EXHAUSTED: true,
	WORKFLOW_NOT_FOUND: true,
	CALL_DEPTH_EXCEEDED: true,
	CANCELLED: true,
};

/**
 * One run failure. The WorkflowError shape (errors.ts) plus the step
 * identification diagnostics need: `path` is the failing occurrence's
 * full sub-workflow-prefixed path, `ref` its label when it carries
 * one. Document-level pre-run failures carry neither.
 */
export type WorkflowRunError = {
	code: WorkflowRunErrorCode;
	/** What failed, phrased for the model. */
	message: string;
	/** Optional why-it-failed / how-to-avoid-it guidance. */
	hint?: string | undefined;
	/** Full path of the failing step occurrence, when the failure came from one. */
	path?: string | undefined;
	/** Ref of the failing step, when it carries one. */
	ref?: string | undefined;
};

/** Is `value` one of the run error codes? Junk fails closed. */
export function isWorkflowRunErrorCode(value: unknown): value is WorkflowRunErrorCode {
	return typeof value === 'string' && value in WORKFLOW_RUN_ERROR_CODES;
}

/**
 * Structural test for anything shaped like a {@link WorkflowRunError}:
 * a minted error, or one crossing a boundary. Also accepts the shared
 * {@link WorkflowError} (its codes are a subset), so pre-run failures
 * re-recognise after serialisation.
 */
export function isWorkflowRunError(value: unknown): value is WorkflowRunError {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const {code, message, hint, path, ref} = value as Record<string, unknown>;
	return isWorkflowRunErrorCode(code)
		&& typeof message === 'string'
		&& (hint === undefined || typeof hint === 'string')
		&& (path === undefined || typeof path === 'string')
		&& (ref === undefined || typeof ref === 'string');
}

/**
 * Build a frozen {@link WorkflowRunError}. Absent extras stay absent,
 * the same contract as {@link workflowError} in errors.ts.
 */
export function workflowRunError(
	code: WorkflowRunErrorCode,
	message: string,
	extra?: {hint?: string | undefined; path?: string | undefined; ref?: string | undefined},
): WorkflowRunError {
	const error: WorkflowRunError = {code, message};
	if (extra?.hint !== undefined) {
		error.hint = extra.hint;
	}

	if (extra?.path !== undefined) {
		error.path = extra.path;
	}

	if (extra?.ref !== undefined) {
		error.ref = extra.ref;
	}

	return Object.freeze(error);
}

/** Repo-standard error text extraction (batch.ts uses the identical helper). */
function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}

	if (typeof error === 'object' && error !== null && typeof (error as {message?: unknown}).message === 'string') {
		return (error as {message: string}).message;
	}

	return String(error);
}

/** `${tool}` or `${tool}.${action}` — the label used in details and messages. */
function describeCall(call: WorkflowToolCall): string {
	return call.action === undefined ? call.tool : `${call.tool}.${call.action}`;
}

/** The step-identification extras every step-minted error carries. */
function stepExtras(where: string, ref: string | undefined): {path: string; ref?: string | undefined} {
	return ref === undefined ? {path: where} : {path: where, ref};
}

/** Cancellation before a step started; `where` is the occurrence's full path. */
function cancelledBefore(where: string): WorkflowRunError {
	return workflowRunError(
		'CANCELLED',
		`The run was cancelled before step ${where} started.`,
		{hint: 'Re-run the workflow when the host is ready; the trace lists every step that completed before the stop.'},
	);
}

/** Cancellation while a step's injected call was in flight. */
function cancelledDuring(where: string): WorkflowRunError {
	return workflowRunError(
		'CANCELLED',
		`The run was cancelled while step ${where} was executing.`,
		{hint: 'The started step was cut short mid-flight; confirm with the user before re-running it.'},
	);
}

/**
 * Fail-closed fingerprint guard. A recorded fingerprint is an
 * authoring-time promise that the environment matters, so a current
 * environment that cannot CONFIRM sameness (absent, or different) is
 * not safe enough to replay against.
 */
function fingerprintMismatch(recorded: EnvironmentFingerprint, current: EnvironmentFingerprint | undefined): WorkflowRunError {
	const currentText = current === undefined ? 'not captured for this run' : `v${current.version}:${current.hash}`;
	return workflowRunError(
		'FINGERPRINT_MISMATCH',
		`The workflow was recorded against a different environment: its fingerprint is v${recorded.version}:${recorded.hash}, the current one is ${currentText}. Replaying it here may misfire.`,
		{hint: 'Re-record the workflow on this machine, or verify the display layout and window set really is unchanged and update the stored fingerprint.'},
	);
}

/** A step kind the runner cannot evaluate without injected wiring. */
function missingPredicateError(kind: 'expect' | 'if', where: string, ref: string | undefined): WorkflowRunError {
	return workflowRunError(
		'STEP_FAILED',
		`Step ${where}: a ${kind} step needs a predicate wired into the run (options.evaluate).`,
		{...stepExtras(where, ref), hint: 'The runner never observes the screen itself; pass evaluate when a workflow uses expect or if steps.'},
	);
}

/**
 * Attribute pre-minted, pathless workflow errors (parameter
 * substitution failures) to the step occurrence that referenced them.
 */
function atStep(errors: readonly WorkflowError[], where: string, ref: string | undefined): WorkflowRunError[] {
	return errors.map((error) => {
		const attributed: WorkflowRunError = {...error, path: where};
		if (ref !== undefined) {
			attributed.ref = ref;
		}

		return attributed;
	});
}

/**
 * Re-attribute a failed sub-run's errors to the call step that caused
 * them. Document-level errors (no path — validation, parameter
 * resolution, the fingerprint guard) point at the call step once;
 * step errors keep the full path they were minted with, which the
 * immediate caller's prefix already placed correctly — deeper layers
 * leave them untouched, so paths are never double-prefixed.
 */
function attributeCallErrors(errors: readonly WorkflowRunError[], callPath: string): WorkflowRunError[] {
	return errors.map((error) => error.path === undefined
		? workflowRunError(error.code, error.message, {hint: error.hint, path: callPath})
		: error);
}

// ─── Trace and results ──────────────────────────────────────────────────────────

/** A trace entry's outcome: the occurrence succeeded, or it did not. */
export type WorkflowTraceOutcome = 'ok' | 'failed';

/**
 * One completed step occurrence in the run's flat trace. Composite
 * steps (retry/if/call) get their entry AFTER their children, so the
 * log reads in execution order with a summary per composite.
 */
export type WorkflowTraceEntry = {
	/** Full path, sub-workflow prefixes included: `steps[2] > steps[0]`. */
	path: string;
	/** The step's ref, when it carries one. */
	ref?: string | undefined;
	/** Which step kind produced the entry. */
	kind: WorkflowStepKind;
	/** ok — the occurrence succeeded; failed — it did not. */
	outcome: WorkflowTraceOutcome;
	/** What happened: executor message, branch taken, attempt count, unmet expectation. */
	detail: string;
	/** The executor's resolved value for a successful tool step, when it resolved one. */
	result?: unknown;
};

/** Result of {@link runWorkflow}: the completed trace, or every failure plus how far it got. */
export type WorkflowRunResult =
	| {ok: true; trace: readonly WorkflowTraceEntry[]}
	| {ok: false; errors: readonly WorkflowRunError[]; trace: readonly WorkflowTraceEntry[]};

/** Internal: one workflow document run's end state. */
type RunOutcome =
	| {status: 'ok'}
	| {status: 'failed'; errors: readonly WorkflowRunError[]}
	| {status: 'cancelled'; error: WorkflowRunError};

// ─── Structural limits and the default wait ─────────────────────────────────────

/**
 * Maximum sub-workflow call nesting, mirroring MAX_STEP_DEPTH's
 * philosophy: deep call chains multiply steps invisibly, and cycles
 * (a workflow calling itself) would recurse forever without a cap.
 */
export const MAX_CALL_DEPTH = 8;

/**
 * Polling budget an expect step gets when it declares no timeoutMs —
 * format.ts documents that "the runner default applies when absent".
 */
export const DEFAULT_EXPECT_TIMEOUT_MS = 5_000;

/** Wait between expect polls; the deadline, never the interval, bounds the step. */
export const EXPECT_POLL_INTERVAL_MS = 250;

/**
 * The default sleep: a plain timer. Cancellation is checked after it
 * returns — a started wait finishes, the signal stops the NEXT step —
 * the same cooperative rule stepRunner.ts applies to started steps.
 */
async function defaultSleep(ms: number): Promise<void> {
	await new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

// ─── The engine ─────────────────────────────────────────────────────────────────

/**
 * Substitute `{{placeholders}}` in one expectation (expect steps and
 * if conditions carry caller text in contains/not_contains). The
 * casts state what substituteParameters guarantees: only string
 * VALUES are rewritten, so the expectation's shape survives verbatim.
 */
function substitutedExpectation(
	expectation: WorkflowExpectation,
	values: WorkflowParameterValues,
): {ok: true; value: WorkflowExpectation} | {ok: false; errors: readonly WorkflowError[]} {
	const substituted = substituteParameters(expectation as unknown as JsonObject, values);
	if (!substituted.ok) {
		return {ok: false, errors: substituted.errors};
	}

	return {ok: true, value: substituted.value as unknown as WorkflowExpectation};
}

/** One completed step occurrence, before the sub-workflow path prefix is applied. */
type StepRecord = {
	kind: WorkflowStepKind;
	outcome: WorkflowTraceOutcome;
	detail: string;
	ref?: string | undefined;
};

/** Append one completed step occurrence to the shared trace. */
function record(ctx: RunContext, path: string, step: StepRecord, result?: unknown): void {
	const entry: WorkflowTraceEntry = {
		path: ctx.pathPrefix + path,
		kind: step.kind,
		outcome: step.outcome,
		detail: step.detail,
		...(step.ref !== undefined ? {ref: step.ref} : {}),
	};

	if (result !== undefined) {
		entry.result = result;
	}

	ctx.trace.push(entry);
}

/** The dependency subset a sub-run inherits from its caller's context. */
function runDependencies(ctx: RunContext): RunDependencies {
	return {
		executor: ctx.executor,
		evaluate: ctx.evaluate,
		workflows: ctx.workflows,
		fingerprint: ctx.fingerprint,
		signal: ctx.signal,
		clock: ctx.clock,
		sleep: ctx.sleep,
	};
}

/**
 * Run one document: the pre-run gates (abort, validation, parameter
 * resolution, the fingerprint guard), then its steps in order. A
 * sub-workflow goes through the same gates — its supplied values are
 * the call step's substituted args, resolved against its OWN
 * declarations, and its recorded fingerprint is compared against the
 * same current environment the entry run was.
 */
async function runDocument(
	workflow: WorkflowV2,
	supplied: unknown,
	deps: RunDependencies,
	trace: WorkflowTraceEntry[],
	depth: number,
	pathPrefix: string,
): Promise<RunOutcome> {
	// An already-aborted host stops the run before anything starts.
	if (deps.signal?.aborted === true) {
		return {status: 'cancelled', error: cancelledBefore(`${pathPrefix}steps[0]`)};
	}

	const validated = validateWorkflow(workflow);
	if (!validated.ok) {
		return {status: 'failed', errors: [...validated.errors]};
	}

	const resolved = resolveParameterValues(validated.workflow.parameters, supplied);
	if (!resolved.ok) {
		return {status: 'failed', errors: [...resolved.errors]};
	}

	if (validated.workflow.fingerprint !== undefined
		&& !sameFingerprint(validated.workflow.fingerprint, deps.fingerprint)) {
		return {status: 'failed', errors: [fingerprintMismatch(validated.workflow.fingerprint, deps.fingerprint)]};
	}

	const ctx: RunContext = {
		executor: deps.executor,
		evaluate: deps.evaluate,
		workflows: deps.workflows,
		fingerprint: deps.fingerprint,
		signal: deps.signal,
		clock: deps.clock,
		sleep: deps.sleep,
		values: resolved.values,
		trace,
		depth,
		pathPrefix,
		lastResult: undefined,
	};

	return runSteps(validated.workflow.steps, ctx, 'steps');
}

/** Run an ordered step array; the first failure or cancellation ends it. */
async function runSteps(steps: readonly WorkflowStep[], ctx: RunContext, basePath: string): Promise<RunOutcome> {
	for (const [index, step] of steps.entries()) {
		const path = `${basePath}[${index}]`;
		if (ctx.signal?.aborted === true) {
			return {status: 'cancelled', error: cancelledBefore(ctx.pathPrefix + path)};
		}

		// Workflow steps are ordered by definition: a step may consume the previous one's result.
		// eslint-disable-next-line no-await-in-loop
		const outcome = await runStep(step, ctx, path);
		if (outcome.status !== 'ok') {
			return outcome;
		}
	}

	return {status: 'ok'};
}

/**
 * Execute one step occurrence. The switch is exhaustive over
 * WorkflowStepKind; the `never` assignment is the runtime mirror of
 * the layer's compile-time exhaustiveness discipline — a new step
 * kind without a case fails the build here, not silently at run time.
 */
async function runStep(step: WorkflowStep, ctx: RunContext, path: string): Promise<RunOutcome> {
	switch (step.kind) {
		case 'tool': {
			return runToolStep(step, ctx, path);
		}

		case 'expect': {
			return runExpectStep(step, ctx, path);
		}

		case 'retry': {
			return runRetryStep(step, ctx, path);
		}

		case 'if': {
			return runIfStep(step, ctx, path);
		}

		case 'call': {
			return runCallStep(step, ctx, path);
		}
	}

	const exhaustive: never = step;
	throw new Error(`runWorkflow: unhandled step kind ${JSON.stringify((exhaustive as {kind: unknown}).kind)}`);
}

/** Execute one tool step: substitute, dispatch, record. */
async function runToolStep(step: ToolStep, ctx: RunContext, path: string): Promise<RunOutcome> {
	const where = ctx.pathPrefix + path;
	let args: JsonObject = {};
	if (step.args !== undefined) {
		const substituted = substituteParameters(step.args, ctx.values);
		if (!substituted.ok) {
			record(ctx, path, {
				kind: 'tool',
				outcome: 'failed',
				ref: step.ref,
				detail: `parameter substitution failed: ${substituted.errors[0]?.message ?? 'unknown placeholder'}`,
			});

			return {status: 'failed', errors: atStep(substituted.errors, where, step.ref)};
		}

		args = substituted.value;
	}

	const call: WorkflowToolCall = {
		tool: step.tool,
		action: step.action,
		args,
		ref: step.ref,
		target: step.target,
	};

	try {
		const result = await ctx.executor(call);
		ctx.lastResult = result;
		record(ctx, path, {
			kind: 'tool', outcome: 'ok', ref: step.ref, detail: `executed ${describeCall(call)}`,
		}, result);
		return {status: 'ok'};
	} catch (error) {
		// A rejection that lands while the signal is aborted is a cancellation,
		// not a failed step — the executor never got to finish the call.
		if (ctx.signal?.aborted === true) {
			return {status: 'cancelled', error: cancelledDuring(where)};
		}

		const message = errorMessage(error);
		record(ctx, path, {
			kind: 'tool', outcome: 'failed', ref: step.ref, detail: `failed: ${message}`,
		});
		return {
			status: 'failed',
			errors: [workflowRunError('STEP_FAILED', `Step ${where}: ${describeCall(call)} failed: ${message}`, stepExtras(where, step.ref))],
		};
	}
}

/** Execute one expect step: poll the injected predicate until it holds or the budget expires. */
async function runExpectStep(step: ExpectStep, ctx: RunContext, path: string): Promise<RunOutcome> {
	const where = ctx.pathPrefix + path;
	const {evaluate} = ctx;
	if (evaluate === undefined) {
		record(ctx, path, {
			kind: 'expect', outcome: 'failed', ref: step.ref, detail: 'no predicate wired into the run',
		});
		return {status: 'failed', errors: [missingPredicateError('expect', where, step.ref)]};
	}

	const expectation = substitutedExpectation(step.expect, ctx.values);
	if (!expectation.ok) {
		record(ctx, path, {
			kind: 'expect',
			outcome: 'failed',
			ref: step.ref,
			detail: `parameter substitution failed: ${expectation.errors[0]?.message ?? 'unknown placeholder'}`,
		});

		return {status: 'failed', errors: atStep(expectation.errors, where, step.ref)};
	}

	const budgetMs = step.timeoutMs ?? DEFAULT_EXPECT_TIMEOUT_MS;
	const deadlineAt = ctx.clock() + budgetMs;
	// Spin guard: a real clock always expires first; a frozen injected
	// clock would otherwise poll forever, so the poll count is bounded
	// regardless of what the injected clock reports.
	const maxPolls = Math.ceil(budgetMs / EXPECT_POLL_INTERVAL_MS) + 2;
	for (let poll = 1; poll <= maxPolls; poll++) {
		let holds: boolean;
		try {
			// Polling an observable is sequential by definition.
			// eslint-disable-next-line no-await-in-loop
			holds = await evaluate(expectation.value, ctx.lastResult);
		} catch (error) {
			if (ctx.signal?.aborted === true) {
				return {status: 'cancelled', error: cancelledDuring(where)};
			}

			const message = errorMessage(error);
			record(ctx, path, {
				kind: 'expect', outcome: 'failed', ref: step.ref, detail: `predicate failed: ${message}`,
			});
			return {
				status: 'failed',
				errors: [workflowRunError('STEP_FAILED', `Step ${where}: the expectation predicate failed: ${message}`, stepExtras(where, step.ref))],
			};
		}

		if (holds) {
			record(ctx, path, {
				kind: 'expect', outcome: 'ok', ref: step.ref, detail: 'expectation held',
			});
			return {status: 'ok'};
		}

		if (ctx.clock() >= deadlineAt) {
			const detail = `expectation unmet within ${budgetMs} ms: ${JSON.stringify(expectation.value)}`;
			record(ctx, path, {
				kind: 'expect', outcome: 'failed', ref: step.ref, detail,
			});
			return {
				status: 'failed',
				errors: [workflowRunError(
					'EXPECT_FAILED',
					`Step ${where}: the expectation was not met within ${budgetMs} ms.`,
					{...stepExtras(where, step.ref), hint: 'Raise the step timeoutMs, or make the preceding step produce a state the expectation can observe.'},
				)],
			};
		}

		if (ctx.signal?.aborted === true) {
			return {status: 'cancelled', error: cancelledBefore(where)};
		}

		try {
			// eslint-disable-next-line no-await-in-loop
			await ctx.sleep(EXPECT_POLL_INTERVAL_MS);
		} catch (error) {
			const message = errorMessage(error);
			record(ctx, path, {
				kind: 'expect', outcome: 'failed', ref: step.ref, detail: `the polling wait failed: ${message}`,
			});
			return {
				status: 'failed',
				errors: [workflowRunError('STEP_FAILED', `Step ${where}: the expect polling wait failed: ${message}`, stepExtras(where, step.ref))],
			};
		}
	}

	const detail = `expectation unmet after ${maxPolls} polls: the clock did not advance`;
	record(ctx, path, {
		kind: 'expect', outcome: 'failed', ref: step.ref, detail,
	});
	return {
		status: 'failed',
		errors: [workflowRunError(
			'EXPECT_FAILED',
			`Step ${where}: the expectation was never met after ${maxPolls} polls and the polling clock appears frozen.`,
			{...stepExtras(where, step.ref), hint: 'The injected clock must advance between polls; the default clock always does.'},
		)],
	};
}

/**
 * Execute one retry step: re-run the single wrapped step up to `max`
 * times, sleeping `delayMs` between FAILED attempts (never after the
 * last), stopping at the first success. Cancellation is never an
 * attempt failure — it ends the run. The nested-retry rule is a
 * save-time format check; the runner re-checks defensively so the
 * invariant holds even for documents that crossed a boundary.
 */
async function runRetryStep(step: RetryStep, ctx: RunContext, path: string): Promise<RunOutcome> {
	const where = ctx.pathPrefix + path;
	if (step.step.kind === 'retry') {
		record(ctx, path, {
			kind: 'retry', outcome: 'failed', ref: step.ref, detail: 'a retry must not wrap another retry',
		});
		return {
			status: 'failed',
			errors: [workflowRunError(
				'INVALID_WORKFLOW',
				`Step ${where}: a retry must not wrap another retry.`,
				{...stepExtras(where, step.ref), hint: 'The format rejects this at save time; the runner re-checks defensively at run time.'},
			)],
		};
	}

	// The last attempt's failure text, for the summary entry and error.
	// max >= 1 is a validated invariant, so the loop always assigns it.
	let lastFailure = '';
	for (let attempt = 1; attempt <= step.max; attempt++) {
		if (ctx.signal?.aborted === true) {
			return {status: 'cancelled', error: cancelledBefore(where)};
		}

		// Attempts are sequential by definition: each re-runs the same step.
		// eslint-disable-next-line no-await-in-loop
		const outcome = await runStep(step.step, ctx, `${path}.step`);
		if (outcome.status === 'ok') {
			record(ctx, path, {
				kind: 'retry', outcome: 'ok', ref: step.ref, detail: `succeeded on attempt ${attempt} of ${step.max}`,
			});
			return {status: 'ok'};
		}

		if (outcome.status === 'cancelled') {
			// Cancellation is never an attempt failure; the run stops here.
			return outcome;
		}

		lastFailure = outcome.errors.map((error) => error.message).join('; ');
		if (attempt < step.max && (step.delayMs ?? 0) > 0) {
			try {
				// eslint-disable-next-line no-await-in-loop
				await ctx.sleep(step.delayMs!);
			} catch (error) {
				const message = errorMessage(error);
				record(ctx, path, {
					kind: 'retry', outcome: 'failed', ref: step.ref, detail: `the retry delay failed: ${message}`,
				});
				return {
					status: 'failed',
					errors: [workflowRunError('STEP_FAILED', `Step ${where}: the retry delay failed: ${message}`, stepExtras(where, step.ref))],
				};
			}
		}
	}

	const detail = `failed after ${step.max} attempts: ${lastFailure}`;
	record(ctx, path, {
		kind: 'retry', outcome: 'failed', ref: step.ref, detail,
	});
	return {
		status: 'failed',
		errors: [workflowRunError(
			'RETRY_EXHAUSTED',
			`Step ${where}: the retry spent all ${step.max} attempt(s) without success. Last failure: ${lastFailure}`,
			{...stepExtras(where, step.ref), hint: 'Raise max, add a delayMs, or capture a more durable target (uia before coord).'},
		)],
	};
}

/** Execute one if step: evaluate the condition once, then run the chosen branch. */
async function runIfStep(step: IfStep, ctx: RunContext, path: string): Promise<RunOutcome> {
	const where = ctx.pathPrefix + path;
	const {evaluate} = ctx;
	if (evaluate === undefined) {
		record(ctx, path, {
			kind: 'if', outcome: 'failed', ref: step.ref, detail: 'no predicate wired into the run',
		});
		return {status: 'failed', errors: [missingPredicateError('if', where, step.ref)]};
	}

	const expectation = substitutedExpectation(step.when, ctx.values);
	if (!expectation.ok) {
		record(ctx, path, {
			kind: 'if',
			outcome: 'failed',
			ref: step.ref,
			detail: `parameter substitution failed: ${expectation.errors[0]?.message ?? 'unknown placeholder'}`,
		});

		return {status: 'failed', errors: atStep(expectation.errors, where, step.ref)};
	}

	let holds: boolean;
	try {
		holds = await evaluate(expectation.value, ctx.lastResult);
	} catch (error) {
		if (ctx.signal?.aborted === true) {
			return {status: 'cancelled', error: cancelledDuring(where)};
		}

		const message = errorMessage(error);
		record(ctx, path, {
			kind: 'if', outcome: 'failed', ref: step.ref, detail: `condition could not be evaluated: ${message}`,
		});
		return {
			status: 'failed',
			errors: [workflowRunError('STEP_FAILED', `Step ${where}: the condition could not be evaluated: ${message}`, stepExtras(where, step.ref))],
		};
	}

	if (!holds && step.else === undefined) {
		record(ctx, path, {
			kind: 'if', outcome: 'ok', ref: step.ref, detail: 'condition not held; no else branch, skipped',
		});
		return {status: 'ok'};
	}

	/** Run one branch, recording the if entry once its outcome is known. */
	const runBranch = async (name: 'then' | 'else', steps: readonly WorkflowStep[]): Promise<RunOutcome> => {
		const outcome = await runSteps(steps, ctx, `${path}.${name}`);
		if (outcome.status === 'cancelled') {
			// The if step never completed; no summary entry for it.
			return outcome;
		}

		const held = holds ? 'held' : 'not held';
		record(ctx, path, {
			kind: 'if',
			outcome: outcome.status === 'ok' ? 'ok' : 'failed',
			ref: step.ref,
			detail: outcome.status === 'ok'
				? `condition ${held}; ran ${name} (${steps.length} steps)`
				: `condition ${held}; ${name} branch failed`,
		});

		return outcome;
	};

	return holds ? runBranch('then', step.then) : runBranch('else', step.else!);
}

/** Execute one call step: depth-capped, map-resolved sub-workflow invocation. */
async function runCallStep(step: CallStep, ctx: RunContext, path: string): Promise<RunOutcome> {
	const where = ctx.pathPrefix + path;
	if (ctx.depth >= MAX_CALL_DEPTH) {
		const detail = `call depth ${ctx.depth} exceeds the cap of ${MAX_CALL_DEPTH}`;
		record(ctx, path, {
			kind: 'call', outcome: 'failed', ref: step.ref, detail,
		});
		return {
			status: 'failed',
			errors: [workflowRunError(
				'CALL_DEPTH_EXCEEDED',
				`Step ${where}: sub-workflow calls are nested ${ctx.depth} deep; the cap is ${MAX_CALL_DEPTH}.`,
				{...stepExtras(where, step.ref), hint: 'The cap stops runaway recursion (a workflow calling itself); parameterise the repetition as steps inside one workflow instead.'},
			)],
		};
	}

	const sub = ctx.workflows?.get(step.workflow);
	if (sub === undefined) {
		const detail = `no workflow named ${JSON.stringify(step.workflow)} is available to call`;
		record(ctx, path, {
			kind: 'call', outcome: 'failed', ref: step.ref, detail,
		});
		return {
			status: 'failed',
			errors: [workflowRunError(
				'WORKFLOW_NOT_FOUND',
				`Step ${where}: ${detail}.`,
				{...stepExtras(where, step.ref), hint: 'Provide the named workflow in options.workflows when a run may execute call steps.'},
			)],
		};
	}

	let args: JsonObject = {};
	if (step.args !== undefined) {
		const substituted = substituteParameters(step.args, ctx.values);
		if (!substituted.ok) {
			record(ctx, path, {
				kind: 'call',
				outcome: 'failed',
				ref: step.ref,
				detail: `parameter substitution failed: ${substituted.errors[0]?.message ?? 'unknown placeholder'}`,
			});

			return {status: 'failed', errors: atStep(substituted.errors, where, step.ref)};
		}

		args = substituted.value;
	}

	// The sub-run shares the trace (every entry path prefixed with this
	// step) and the run's dependencies; its parameter values are the
	// substituted call args, resolved against its OWN declarations.
	const outcome = await runDocument(sub, args, runDependencies(ctx), ctx.trace, ctx.depth + 1, `${where} > `);
	if (outcome.status === 'cancelled') {
		// The call step never completed; no summary entry for it.
		return outcome;
	}

	if (outcome.status === 'failed') {
		record(ctx, path, {
			kind: 'call', outcome: 'failed', ref: step.ref, detail: `sub-workflow ${JSON.stringify(step.workflow)} failed`,
		});
		return {status: 'failed', errors: attributeCallErrors(outcome.errors, where)};
	}

	record(ctx, path, {
		kind: 'call',
		outcome: 'ok',
		ref: step.ref,
		detail: `ran sub-workflow ${JSON.stringify(step.workflow)} (${sub.steps.length} steps)`,
	});
	return {status: 'ok'};
}

// ─── The public entry point ──────────────────────────────────────────────────────

/**
 * Run one workflows-v2 document end to end and report how far it got.
 *
 * The pre-run gates, in order: the abort signal (an already-cancelled
 * run never starts), document validation (defense in depth), parameter
 * resolution against the declared definitions, and the fail-closed
 * fingerprint guard. Then the steps execute in order under the module
 * header's contract, each completed occurrence landing in the trace.
 *
 * Never throws on workflow or parameter data — every failure is a
 * typed {@link WorkflowRunError} in the result — except for a
 * degenerate `options` object itself: a missing executor is host
 * wiring damage and gets the same TypeError createRunControl mints
 * for a degenerate deadline.
 */
export async function runWorkflow(workflow: WorkflowV2, options: WorkflowRunOptions): Promise<WorkflowRunResult> {
	if (typeof options.executor !== 'function') {
		throw new TypeError('runWorkflow: options.executor must be a function taking one WorkflowToolCall.');
	}

	const trace: WorkflowTraceEntry[] = [];
	const deps: RunDependencies = {
		executor: options.executor,
		evaluate: options.evaluate,
		workflows: options.workflows,
		fingerprint: options.fingerprint,
		signal: options.signal,
		clock: options.clock ?? Date.now,
		sleep: options.sleep ?? defaultSleep,
	};

	const outcome = await runDocument(workflow, options.parameters ?? {}, deps, trace, 0, '');
	if (outcome.status === 'ok') {
		return {ok: true, trace};
	}

	if (outcome.status === 'cancelled') {
		return {ok: false, errors: [outcome.error], trace};
	}

	return {ok: false, errors: outcome.errors, trace};
}
