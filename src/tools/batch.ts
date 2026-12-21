/**
 * The batch runner (M3.5 / WS3.5).
 *
 * `computer_batch` runs up to 50 computer actions in ONE call
 * (click → type → key), cutting model round-trips. v1 stopped at the
 * first error and returned a per-step summary; M3.5 keeps that surface
 * and adds the cooperative stop machinery a multi-step run needs:
 *
 * - {@link runComputerBatch} wraps the loop in `createRunControl`:
 *   `throwIfAborted()` is the checkpoint BETWEEN steps (a started step
 *   always finishes, so the executor's own `finally` blocks release
 *   what they hold), and every stop classifies as `completed |
 *   aborted | deadline_exceeded | stopped_on_error`. The process
 *   e-stop (M6) rides the same checkpoint: its hook runs first inside
 *   `throwIfAborted`, and an engaged stop classifies as `aborted`
 *   with an "E-stop engaged" note.
 * - The host's request signal (`extra.signal`) is forwarded into every
 *   `executor.execute(step, {signal})`, so a QUEUED input-lock
 *   acquisition cancels the moment the host cancels the call.
 * - Every early stop first awaits `executor.releaseHeldInput()` — a
 *   batch must never strand a held key or mouse button mid-sequence.
 * - Payloads stay small: per-step records carry only the step's data
 *   (never its image blocks); the run keeps exactly ONE image — the
 *   final one — plus the last minted `frame_id`.
 * - Progress is opt-in per call (`extra._meta.progressToken`) and
 *   best-effort by contract: a failed notification never fails the
 *   batch.
 */
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {ProgressNotificationSchema, type CallToolResult, type ProgressNotification} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {DeadlineExceededError, createRunControl} from '../core/stepRunner.js';
import {EstopError, getProcessEstop} from '../safety/estop.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {
	ActionEnum,
	getComputerExecutor,
	type ComputerActionArgs,
	type ExecuteActionOptions,
} from './computer.execute.js';

// ─── Tool schema (unchanged from v1) ────────────────────────────────────────

const coordinateSchema = z.array(z.number()).length(2);

/**
 * One batch step's schema. Exported since M7.2: the consolidated v2 `batch`
 * tool (src/tools/v2/consolidated.ts) reuses this exact shape for its own
 * strict schema instead of duplicating the step contract.
 */
export const batchStepSchema = z.object({
	action: ActionEnum,
	coordinate: coordinateSchema.optional(),
	text: z.string().optional(),
	duration: z.number().optional(),
	start_coordinate: coordinateSchema.optional(),
	region: z.array(z.number()).length(4).optional(),
	display: z.number().int().min(0).optional(),
}).strict();

/** One validated batch step, exactly as the SDK hands it to the handler. */
type ValidatedAction = z.infer<typeof batchStepSchema>;

// ─── Run types ──────────────────────────────────────────────────────────────

/** How a batch run ended. */
export type BatchStatus = 'completed' | 'aborted' | 'deadline_exceeded' | 'stopped_on_error';

/** One step record in the batch summary. */
export type BatchStepRecord = {
	/** 0-based position in the requested action list. */
	index: number;
	/** The action name that ran at this position. */
	action: string;
	/** True when the step executed without throwing. */
	ok: boolean;
	/**
	 * The step's data result: the first text block of the executor's
	 * result parsed as JSON (falling back to the raw text). Image blocks
	 * are never carried per-step — the run keeps only the final one.
	 */
	result?: unknown;
	/** The failure message; present only when `ok` is false. */
	error?: string;
};

/** The summary object serialized into the batch's text block. */
export type BatchSummary = {
	/** True only when every step that ran succeeded. */
	ok: boolean;
	/** How the run ended; see {@link BatchStatus}. */
	status: BatchStatus;
	/** Total steps requested. */
	total: number;
	/** Steps that ran and succeeded. */
	completed: number;
	/** Steps that ran and failed. */
	failed: number;
	/** Per-step records, in order. */
	steps: BatchStepRecord[];
	/** Early stops only: 0-based index the run stopped at. */
	stopped_at_step?: number;
	/** Early stops only: steps that never started. */
	remaining?: number;
	/** Early stops only: why the run stopped. */
	error?: string;
	/** The last minted frame id, when a step captured a screenshot. */
	frame_id?: string;
	/** Human context for the final image and the stop. */
	note?: string;
};

/** The final image block of a run, when any step produced one. */
export type BatchImage = {data: string; mimeType: string};

/** The result of one batch run: the summary plus the final image. */
export type BatchRunResult = {
	summary: BatchSummary;
	/** The final image block; undefined when no step captured one. */
	image: BatchImage | undefined;
};

/** Per-step progress report handed to {@link BatchRunOptions.onProgress}. */
export type BatchProgress = {
	/** 0-based index of the step that just finished. */
	index: number;
	/** The action name that just finished. */
	action: string;
	/** Whether that step succeeded. */
	ok: boolean;
	/** Steps finished so far, the failing one included. */
	completed: number;
	/** Total steps in the run. */
	total: number;
};

/**
 * Progress sink; best-effort by contract — a throwing or rejecting sink
 * never fails the run.
 */
export type BatchOnProgress = (progress: BatchProgress) => void | Promise<void>;

/**
 * The e-stop surface the batch consumes (M6): structural so the process
 * estop (through {@link processBatchEStop}) and plain test fakes both
 * fit. `checkpoint` throws {@link EstopError} while the stop is engaged;
 * `isStopped` is the latch read used to classify a mid-step failure
 * during a stop; an optional `signal` is composed into the run's abort
 * signal so queued lock acquisitions cancel on the injected stop too.
 */
export type BatchEStop = {
	/** Optional signal composed into the run's abort signal. */
	signal?: AbortSignal | undefined;
	/** Step-boundary gate; throws EstopError while the stop is engaged. */
	checkpoint(): void;
	/** True while the e-stop latch is on. */
	isStopped(): boolean;
};

/**
 * The default eStop: the process singleton, fetched per call so an
 * `installProcessEstop` replacement applies immediately. The unarmed
 * placeholder (before serve arms the estop) checkpoints as a no-op, so
 * batches behave exactly as before the e-stop milestone.
 */
function processBatchEStop(): BatchEStop {
	return {
		checkpoint() {
			getProcessEstop().checkpoint();
		},
		isStopped: () => getProcessEstop().isEngaged(),
	};
}

/**
 * The executor surface the batch needs: the structural subset of
 * `ComputerExecutor` (execute + releaseHeldInput), so production can
 * pass the process-wide executor while tests inject a plain fake.
 */
export type BatchExecutor = {
	execute(args: ComputerActionArgs, options?: ExecuteActionOptions): Promise<CallToolResult>;
	releaseHeldInput(): Promise<void>;
};

/** Options accepted by {@link runComputerBatch}. */
export type BatchRunOptions = {
	/** Ordered steps; each is forwarded to the executor verbatim. */
	actions: readonly ComputerActionArgs[];
	/** Stop at the first failed step (default true); false collects every error. */
	stopOnError?: boolean | undefined;
	/** Cancels the run between steps and queued lock acquisitions. */
	signal?: AbortSignal | undefined;
	/** Total millisecond budget; undefined (default) means no deadline. */
	deadlineMs?: number | undefined;
	/** Executor; defaults to the process-wide `getComputerExecutor()`. */
	executor?: BatchExecutor | undefined;
	/**
	 * E-stop consulted between steps (M6); defaults to the process
	 * singleton (an unarmed no-op until serve arms it). An engaged stop
	 * classifies the run as `aborted` with an "E-stop engaged" note.
	 */
	eStop?: BatchEStop | undefined;
	/** Injectable clock for the deadline; defaults to `Date.now`. */
	clock?: (() => number) | undefined;
	/** Best-effort per-step progress sink. */
	onProgress?: BatchOnProgress | undefined;
};

// ─── Deadline sanitisation ───────────────────────────────────────────────────

/**
 * Sanitize `COMPUTER_USE_BATCH_TIMEOUT_MS` into a whole-batch deadline:
 * a positive finite integer of milliseconds is honoured, anything else
 * (unset, empty, non-numeric, fractional, zero, negative, infinite)
 * means NO deadline — a bad env value must never brick the tool.
 */
export function parseBatchTimeoutMs(raw: string | undefined): number | undefined {
	const value = Number(raw);
	return Number.isInteger(value) && value > 0 ? value : undefined;
}

// ─── Progress forwarding ─────────────────────────────────────────────────────

/**
 * Build the best-effort progress sink that forwards per-step updates to
 * the requesting client as `notifications/progress`. The handler gates
 * creation on `extra._meta?.progressToken`; every notification is
 * validated through `ProgressNotificationSchema` and sent without
 * blocking the batch, and a failed send is swallowed — progress must
 * never fail (or stall) the run.
 */
export function batchProgressForwarder(
	progressToken: string | number,
	sendNotification: (notification: ProgressNotification) => Promise<void>,
): BatchOnProgress {
	return (progress) => {
		try {
			const notification = ProgressNotificationSchema.parse({
				method: 'notifications/progress',
				params: {
					progressToken,
					progress: progress.completed,
					total: progress.total,
					message: `step ${progress.index + 1}/${progress.total}: ${progress.action}${progress.ok ? '' : ' (failed)'}`,
				},
			});

			// En iyi çaba: bildirim başarısız olsa bile batch düşmez.
			void sendNotification(notification).catch(() => {
				// Bir bildirim hatası asla batch'i düşürmez.
			});
		} catch {
			// The schema gate rejected the payload; never fail the batch.
		}
	};
}

// ─── The runner ──────────────────────────────────────────────────────────────

/** v1 note for a completed run whose response carries an image. */
const FINAL_IMAGE_NOTE = 'The final screenshot is included in the response. If multiple get_screenshot/zoom actions ran, only the last image is included to keep the payload small.';

/**
 * The early-stop note for an engaged e-stop (M6): the run halted because
 * the operator stopped the server, not because the host cancelled.
 */
function estopStopNote(stoppedAt: number, remaining: number): string {
	return `E-stop engaged before step ${stoppedAt}: ${remaining} step(s) not executed. `
		+ 'Held keys and mouse buttons were released. Ask the user to resume the server before retrying.';
}

/** Repo-standard error text extraction. */
function errorMessage(err: unknown): string {
	if (err instanceof Error) {
		return err.message;
	}

	if (typeof err === 'object' && err !== null && typeof (err as {message?: unknown}).message === 'string') {
		return (err as {message: string}).message;
	}

	return String(err);
}

/**
 * The step's data result: its first text block parsed as JSON, falling
 * back to the raw text when it does not parse. Undefined when the
 * executor produced no text block. Image blocks are never included.
 */
function parseStepResult(result: CallToolResult): unknown {
	const block = result.content?.find((content): content is {type: 'text'; text: string} => content.type === 'text');
	if (block === undefined) {
		return undefined;
	}

	try {
		return JSON.parse(block.text) as unknown;
	} catch {
		return block.text;
	}
}

/** Read a minted frame id off a parsed step result, when it carries one. */
function frameIdOf(data: unknown): string | undefined {
	if (typeof data !== 'object' || data === null) {
		return undefined;
	}

	const frameId = (data as {frame_id?: unknown}).frame_id;
	return typeof frameId === 'string' ? frameId : undefined;
}

/** The executor result's image block as the run keeps it, when it has one. */
function findImageBlock(result: CallToolResult): BatchImage | undefined {
	const block = result.content?.find((content): content is {type: 'image'; data: string; mimeType: string} => content.type === 'image');
	return block === undefined ? undefined : {data: block.data, mimeType: block.mimeType};
}

/** Forward one step's progress; a failing sink never fails the run. */
async function reportProgress(onProgress: BatchOnProgress | undefined, progress: BatchProgress): Promise<void> {
	if (onProgress === undefined) {
		return;
	}

	try {
		await onProgress(progress);
	} catch {
		// İlerleme bildirimi en iyi çaba: batch'i asla düşürmez.
	}
}

/**
 * Run a batch of computer actions sequentially under cooperative stop
 * control. Each step goes to `executor.execute(step, {signal})` — the
 * forwarded signal (the host's, composed with the e-stop's when the
 * injected estop carries one) cancels QUEUED lock acquisitions, while a
 * STARTED step always finishes so held input is released by the
 * executor's own `finally` blocks. Between steps the run control's
 * checkpoint classifies the stop:
 *
 * - `completed` — every step ran (failures included when `stopOnError`
 *   is false);
 * - `aborted` — the host cancelled (`signal`), a queued acquisition was
 *   cancelled mid-run, or the E-STOP engaged (its checkpoint runs first
 *   inside `throwIfAborted`, and a latched stop classifies a mid-step
 *   failure the same way — the note says which);
 * - `deadline_exceeded` — the whole-batch budget ran out;
 * - `stopped_on_error` — a step failed with `stopOnError` on.
 *
 * Every early stop first awaits `executor.releaseHeldInput()`, so no
 * held key or mouse button outlives a cancelled sequence. The result
 * keeps payloads small: one record per step (data only), plus the FINAL
 * image block and the last minted `frame_id`.
 */
export async function runComputerBatch(options: BatchRunOptions): Promise<BatchRunResult> {
	const {actions, stopOnError, signal, deadlineMs, clock, onProgress} = options;
	const executor: BatchExecutor = options.executor ?? await getComputerExecutor();
	const eStop: BatchEStop = options.eStop ?? processBatchEStop();
	const stopAtFirstError = stopOnError ?? true;

	// The run's abort signal: the host's cancel composed with the e-stop's
	// own signal when the injected estop carries one (the process estop
	// does not), so a queued lock acquisition cancels on either.
	const runSignal = eStop.signal === undefined
		? signal
		: signal === undefined
			? eStop.signal
			: AbortSignal.any([signal, eStop.signal]);

	// Between-steps checkpoint bundle: e-stop checkpoint FIRST, then the
	// composed abort signal, then the deadline.
	const control = createRunControl({
		deadlineMs, signal: runSignal, clock, checkpoint() {
			eStop.checkpoint();
		},
	});

	const steps: BatchStepRecord[] = [];
	let image: BatchImage | undefined;
	let frameId: string | undefined;

	const stopEarly = async (
		status: Exclude<BatchStatus, 'completed'>,
		stoppedAt: number,
		remaining: number,
		reason: unknown,
		note: string,
	): Promise<BatchRunResult> => {
		// A batch must never strand held keys/buttons mid-sequence.
		await executor.releaseHeldInput();
		const completed = steps.filter((step) => step.ok).length;
		return {
			summary: {
				ok: false,
				status,
				total: actions.length,
				completed,
				failed: steps.length - completed,
				steps,
				stopped_at_step: stoppedAt,
				remaining,
				error: errorMessage(reason),
				...(frameId !== undefined ? {frame_id: frameId} : {}),
				note,
			},
			image,
		};
	};

	for (let index = 0; index < actions.length; index++) {
		// Checkpoint between steps: an engaged e-stop or an
		// already-aborted signal stops before step 0; a started step is
		// always allowed to finish.
		try {
			control.throwIfAborted();
		} catch (err) {
			const remaining = actions.length - index;
			const deadline = err instanceof DeadlineExceededError;
			// The e-stop wins the classification race: its checkpoint ran
			// first, and a latched stop explains the halt better than a
			// deadline ever could.
			const estopped = err instanceof EstopError || eStop.isStopped();
			// eslint-disable-next-line no-await-in-loop
			const stopped = await stopEarly(
				estopped || !deadline ? 'aborted' : 'deadline_exceeded',
				index,
				remaining,
				err,
				estopped
					? estopStopNote(index, remaining)
					: deadline
						? `Deadline exceeded before step ${index}: ${remaining} step(s) not executed.`
						: `Aborted before step ${index}: ${remaining} step(s) not executed. Held keys and mouse buttons were released.`,
			);
			return stopped;
		}

		const step = actions[index]!;
		let record:
			| {index: number; action: string; ok: true; result?: unknown}
			| {index: number; action: string; ok: false; error: string};
		try {
			// Sequential execution is intentional — actions must run in order.
			// eslint-disable-next-line no-await-in-loop
			const result = await executor.execute(step, {signal: runSignal});

			const data = parseStepResult(result);
			const stepFrameId = frameIdOf(data);
			if (stepFrameId !== undefined) {
				frameId = stepFrameId;
			}

			const imageBlock = findImageBlock(result);
			if (imageBlock !== undefined) {
				image = imageBlock;
			}

			record = {
				index,
				action: step.action,
				ok: true,
				...(data !== undefined ? {result: data} : {}),
			};
		} catch (err) {
			// A queued lock acquisition cancelled by the composed signal
			// means the step never ran, and a latched e-stop refused it at
			// the executor's own boundary — both classify as an abort
			// rather than recording a phantom failed step.
			const estopped = err instanceof EstopError || eStop.isStopped();
			if (runSignal?.aborted === true || estopped) {
				const remaining = actions.length - index;
				// eslint-disable-next-line no-await-in-loop
				const stopped = await stopEarly(
					'aborted',
					index,
					remaining,
					err,
					estopped
						? estopStopNote(index, remaining)
						: `Aborted before step ${index}: ${remaining} step(s) not executed. Held keys and mouse buttons were released.`,
				);
				return stopped;
			}

			record = {
				index,
				action: step.action,
				ok: false,
				error: errorMessage(err),
			};
		}

		steps.push(record);

		// Best-effort per-step progress; never fails the run.
		// eslint-disable-next-line no-await-in-loop
		await reportProgress(onProgress, {
			index,
			action: step.action,
			ok: record.ok,
			completed: steps.length,
			total: actions.length,
		});

		if (!record.ok && stopAtFirstError) {
			const remaining = actions.length - index - 1;
			// eslint-disable-next-line no-await-in-loop
			const stopped = await stopEarly(
				'stopped_on_error',
				index,
				remaining,
				record.error,
				`Stopped at step ${index} (action: ${step.action}). ${remaining} step(s) not executed. Set stop_on_error:false to collect all errors instead.`,
			);
			return stopped;
		}
	}

	const completed = steps.filter((step) => step.ok).length;
	const failed = steps.length - completed;
	return {
		summary: {
			ok: failed === 0,
			status: 'completed',
			total: actions.length,
			completed,
			failed,
			steps,
			...(frameId !== undefined ? {frame_id: frameId} : {}),
			...(image !== undefined ? {note: FINAL_IMAGE_NOTE} : {}),
		},
		image,
	};
}

// ─── Tool registration ───────────────────────────────────────────────────────

/**
 * Map one SDK-validated step onto the executor's args. The zod length
 * checks (`.length(2)` / `.length(4)`) make the tuple casts safe; the
 * strict schema means nothing else can ride along.
 */
function toComputerActionArgs(step: ValidatedAction): ComputerActionArgs {
	const mapped: ComputerActionArgs = {action: step.action};
	if (step.coordinate !== undefined) {
		mapped.coordinate = step.coordinate as [number, number];
	}

	if (step.text !== undefined) {
		mapped.text = step.text;
	}

	if (step.duration !== undefined) {
		mapped.duration = step.duration;
	}

	if (step.start_coordinate !== undefined) {
		mapped.start_coordinate = step.start_coordinate as [number, number];
	}

	if (step.region !== undefined) {
		mapped.region = step.region as [number, number, number, number];
	}

	if (step.display !== undefined) {
		mapped.display = step.display;
	}

	return mapped;
}

export function registerBatch(server: McpServer): void {
	server.registerTool(
		'computer_batch',
		{
			title: 'Computer Batch',
			description: 'Run several computer actions in sequence in ONE call (e.g. click → type → key). '
				+ 'Reduces round-trips. Stops at the first error by default. '
				+ 'Returns a per-step summary and the final screenshot if any action took one.',
			inputSchema: z.object({
				actions: z.array(batchStepSchema).min(1).max(50)
					.describe('Ordered list of computer actions to execute (1–50). Same fields as the computer tool.'),
				stop_on_error: z.boolean().optional()
					.describe('Stop execution on the first failed step (default true). Set false to collect all errors and continue.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args, extra) => {
			const {actions, stop_on_error: stopOnError = true} = args as {
				actions: ValidatedAction[];
				stop_on_error?: boolean;
			};

			assertActionAllowed('computer_batch');

			// Request context straight into the run: the host's abort
			// signal becomes the between-steps checkpoint, and a progress
			// token opts the call into per-step notifications.
			const progressToken = extra._meta?.progressToken;
			const onProgress = progressToken === undefined
				? undefined
				: batchProgressForwarder(progressToken, extra.sendNotification);
			const deadlineMs = parseBatchTimeoutMs(process.env.COMPUTER_USE_BATCH_TIMEOUT_MS);

			const executor = await getComputerExecutor();
			const run = await runComputerBatch({
				actions: actions.map(toComputerActionArgs),
				stopOnError,
				signal: extra.signal,
				deadlineMs,
				executor,
				onProgress,
			});

			const content: CallToolResult['content'] = [{type: 'text', text: JSON.stringify(run.summary, null, 2)}];
			if (run.image !== undefined) {
				content.push({type: 'image', data: run.image.data, mimeType: run.image.mimeType});
			}

			// v1 parity: the batch-level allowed audit lands only when the
			// whole sequence ran; every step audited itself in the executor.
			if (run.summary.status === 'completed') {
				auditLog({tool: 'computer_batch', outcome: 'allowed', detail: `${actions.length} actions`});
			}

			return {content};
		},
	);
}
