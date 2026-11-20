/**
 * The workflows-v2 document format and its validator (M8.1 / WS8.1).
 *
 * A WorkflowV2 is a named, parameterised sequence of structured steps.
 * The format is STRICT, mirroring the policy file schema: every unknown
 * field — at the top level, on a step, on a parameter definition — is a
 * validation error, because a workflow is saved once and replayed many
 * times, so a typo must fail at save time, never silently at run time.
 * validateWorkflow is pure and framework-free: NO file I/O (loading and
 * saving belong to the workflow store tool), no zod, no platform
 * imports; every failure is a typed WorkflowError collected into a
 * result, exactly like the policy loader's parse functions.
 *
 * Step kinds (the union a workflow's `steps` may contain):
 *
 * - `tool` — invoke one tool action, optionally aimed at a `target` spec
 *   resolved through the ladder at run time (targets.ts).
 * - `expect` — assert that some observable text is present or absent
 *   before the run may continue.
 * - `retry` — wrap ONE step with an attempt budget (max 1–10) and an
 *   optional inter-attempt delay. A retry must not wrap another retry:
 *   nested budgets multiply (10×10 calls) and hide their true cost, so
 *   the validator rejects them — raise `max` or split the steps.
 * - `if` — pick a branch by checking an observable (then, or an
 *   optional else). An explicitly EMPTY branch is an error: absent means
 *   "no branch", present-but-empty means "the author forgot".
 * - `call` — invoke another workflow by name (with optional args).
 *
 * Every step may carry a `ref` — a short unique label used by
 * diagnostics and branch reporting. Refs must be unique across the
 * WHOLE tree, including nested steps: a duplicate ref is an error, the
 * same discipline duplicate parameter names get.
 *
 * Conditions and expectations share one small vocabulary (`source`:
 * screen / window_title / clipboard_text, plus contains/not_contains) —
 * deliberately minimal: the RUNNER owns evaluation and may grow richer
 * observables later; the format only pins what it must know to validate
 * shape. Placeholder consistency ({{x}} referencing an undeclared
 * parameter) is likewise a RUN-time check owned by parameters.ts, not a
 * save-time one here.
 *
 * Structural limits protect the runner before it ever runs: at most
 * {@link MAX_WORKFLOW_STEPS} steps counted recursively (the same 200 cap
 * macro_save applies), nesting at most {@link MAX_STEP_DEPTH} deep, and
 * at most {@link MAX_VALIDATION_ERRORS} errors reported (the rest are
 * summarised) so a broken document cannot flood the caller.
 */
import {type AssertNever, type JsonObject} from '../core/types.js';
import {type WorkflowError, workflowError} from './errors.js';
import {type EnvironmentFingerprint, isValidFingerprint} from './fingerprint.js';
import {type WorkflowParameter, validateParameterDefinitions} from './parameters.js';
import {
	type TargetRung, TARGET_RUNGS, targetRungProblem, type WorkflowTargetSpec,
} from './targets.js';

// ─── The document ───────────────────────────────────────────────────────────────

/** A tool invocation step: one action on one tool, optionally aimed via the target ladder. */
export type ToolStep = {
	kind: 'tool';
	/** Optional unique step label; see the module header. */
	ref?: string | undefined;
	/** Tool name, e.g. `computer` or `clipboard`. */
	tool: string;
	/** Action within the tool, e.g. `left_click`; absent for single-action tools. */
	action?: string | undefined;
	/** Tool arguments; `{{parameter}}` placeholders substitute at run time. */
	args?: JsonObject | undefined;
	/** What to act on, resolved through the uia → cdp → ocr → coord ladder. */
	target?: WorkflowTargetSpec | undefined;
};

/** Text observables a condition or expectation may look at. */
export type WorkflowTextSource = 'screen' | 'window_title' | 'clipboard_text';

const TEXT_SOURCES = ['screen', 'window_title', 'clipboard_text'] as const satisfies readonly WorkflowTextSource[];

/** `never` when TEXT_SOURCES covers every WorkflowTextSource; a compile error otherwise. */
export type MissingTextSources = AssertNever<Exclude<WorkflowTextSource, (typeof TEXT_SOURCES)[number]>>;

/**
 * One text expectation: what must be present (contains) and/or absent
 * (not_contains) in a source. At least one is required — an
 * expectation with neither always succeeds, which is always an authoring
 * mistake.
 */
export type WorkflowExpectation = {
	source: WorkflowTextSource;
	contains?: string | undefined;
	not_contains?: string | undefined;
};

/** An assertion step: the run may not continue until the expectation holds. */
export type ExpectStep = {
	kind: 'expect';
	ref?: string | undefined;
	/** The observable expectation for this step to pass. */
	expect: WorkflowExpectation;
	/** Polling budget in ms, 1–30000; the runner default applies when absent. */
	timeoutMs?: number | undefined;
};

/** One wrapped step plus an attempt budget. A retry must never wrap another retry. */
export type RetryStep = {
	kind: 'retry';
	ref?: string | undefined;
	/** The single step to re-attempt. */
	step: WorkflowStep;
	/** Total attempts (not extra attempts): an integer from 1 to MAX_RETRY_ATTEMPTS. */
	max: number;
	/** Delay between attempts in ms, 0–60000; no delay when absent. */
	delayMs?: number | undefined;
};

/** A conditional step: check an observable, then run one branch. */
export type IfStep = {
	kind: 'if';
	ref?: string | undefined;
	/** The observable that decides the branch. */
	when: WorkflowExpectation;
	/** Steps to run when the condition holds; must be non-empty. */
	then: readonly WorkflowStep[];
	/** Steps to run otherwise; absent = no else branch, present must be non-empty. */
	else?: readonly WorkflowStep[] | undefined;
};

/** A sub-workflow invocation by name. */
export type CallStep = {
	kind: 'call';
	ref?: string | undefined;
	/** Name of the workflow to invoke; resolved against the store at run time. */
	workflow: string;
	args?: JsonObject | undefined;
};

/** The five step kinds a workflow may contain. */
export type WorkflowStep = ToolStep | ExpectStep | RetryStep | IfStep | CallStep;

/** The v2 step kind literals, for the exhaustiveness mirrors below. */
export type WorkflowStepKind = WorkflowStep['kind'];

const STEP_KINDS = ['tool', 'expect', 'retry', 'if', 'call'] as const satisfies readonly WorkflowStepKind[];

/** `never` when STEP_KINDS covers every WorkflowStepKind; a compile error otherwise. */
export type MissingStepKinds = AssertNever<Exclude<WorkflowStepKind, (typeof STEP_KINDS)[number]>>;

/**
 * A workflows-v2 document. `parameters` and `steps` are required (an
 * empty parameter list must be explicit); `fingerprint` and
 * `description` are optional. `schema_version` is pinned to 2 by the
 * type and checked by the validator.
 */
export type WorkflowV2 = {
	schema_version: 2;
	/** Workflow name; unique within the store (the store owns that check). */
	name: string;
	description?: string | undefined;
	/** Declared inputs; validated by parameters.ts and unique by name. */
	parameters: readonly WorkflowParameter[];
	/** Environment captured at authoring time; compared before replay. */
	fingerprint?: EnvironmentFingerprint | undefined;
	steps: readonly WorkflowStep[];
};

/** Result of {@link validateWorkflow}: the validated document, or every problem found. */
export type WorkflowValidationResult =
	| {ok: true; workflow: WorkflowV2}
	| {ok: false; errors: readonly WorkflowError[]};

// ─── Structural limits ─────────────────────────────────────────────────────────

/** Total steps per workflow, counted recursively — the same cap macro_save applies. */
export const MAX_WORKFLOW_STEPS = 200;

/** Maximum step nesting (a retry/if inside retry/if…); deeper trees are flattened instead. */
export const MAX_STEP_DEPTH = 8;

/** Maximum total attempts for one retry step. */
export const MAX_RETRY_ATTEMPTS = 10;

/** Maximum delay between retry attempts, in ms. */
export const MAX_RETRY_DELAY_MS = 60_000;

/** Maximum polling budget for one expect step, in ms. */
export const MAX_EXPECT_TIMEOUT_MS = 30_000;

/** Errors reported per validation; further issues are summarised, not listed. */
export const MAX_VALIDATION_ERRORS = 20;

// ─── Validation ────────────────────────────────────────────────────────────────

const TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set(['schema_version', 'name', 'description', 'parameters', 'fingerprint', 'steps']);
const TEXT_SOURCE_SET: ReadonlySet<string> = new Set(TEXT_SOURCES);

/**
 * Narrow an already-string value to a known step kind. Gives the step
 * switch an exhaustive type instead of a bare `string`, so a new step
 * kind added to the union without a switch case is a compile-time
 * exhaustiveness failure, not a silently-passing default.
 */
function isStepKind(value: string): value is WorkflowStepKind {
	return (STEP_KINDS as readonly string[]).includes(value);
}

function quoteList(values: readonly string[]): string {
	return values.map((value) => JSON.stringify(value)).join(', ');
}

/** Describe an unknown value in an error message without ever throwing. */
function describeValue(value: unknown): string {
	if (typeof value === 'string') {
		return JSON.stringify(value);
	}

	if (typeof value === 'object' && value !== null) {
		return Array.isArray(value) ? 'an array' : 'an object';
	}

	return String(value);
}

/**
 * Validate a raw (typically JSON-parsed) workflows-v2 document strictly.
 * Pure: no file I/O, never throws; every problem is collected as a typed
 * WorkflowError — INVALID_WORKFLOW for document/step issues,
 * INVALID_PARAMETERS for parameter-definition issues (the same code
 * parameters.ts mints) — and a valid document is returned typed.
 *
 * Checks: object shape, exact top-level field set, `schema_version: 2`,
 * name/description/fingerprint shape, parameter definitions (delegated
 * to parameters.ts), a non-empty `steps` array of valid steps with
 * strict per-kind field sets, unique step refs across the whole tree,
 * retry budgets/delays and the no-nested-retry rule, non-empty if
 * branches, usable target specs (delegated to targets.ts), and the
 * depth/step-count/error-count limits.
 */
export function validateWorkflow(input: unknown): WorkflowValidationResult {
	const errors: WorkflowError[] = [];
	const stepPathsByRef = new Map<string, string>();
	let stepCount = 0;
	let overCapReported = false;
	let suppressed = 0;

	/** Record one INVALID_WORKFLOW issue, up to the reporting cap. */
	const fail = (message: string, hint?: string): void => {
		if (errors.length < MAX_VALIDATION_ERRORS) {
			errors.push(workflowError('INVALID_WORKFLOW', message, hint));
		} else {
			suppressed += 1;
		}
	};

	if (typeof input !== 'object' || input === null || Array.isArray(input)) {
		return {ok: false, errors: [workflowError('INVALID_WORKFLOW', 'A workflow must be a JSON object at the top level.')]};
	}

	const document = input as Record<string, unknown>;

	const unknownTop = Object.keys(document).filter((key) => !TOP_LEVEL_FIELDS.has(key));
	if (unknownTop.length > 0) {
		fail(`Unknown field(s) ${quoteList(unknownTop)}; a v2 workflow allows only ${[...TOP_LEVEL_FIELDS].join(', ')}.`);
	}

	if (document.schema_version !== 2) {
		fail(`schema_version must be 2 (got ${describeValue(document.schema_version)}); this validator reads workflows-v2 documents only.`);
	}

	if (typeof document.name !== 'string' || document.name.trim().length === 0) {
		fail('name: must be a non-empty string.');
	}

	if (document.description !== undefined && typeof document.description !== 'string') {
		fail('description: must be a string when present.');
	}

	if (document.fingerprint !== undefined && !isValidFingerprint(document.fingerprint)) {
		fail('fingerprint: must be {version, hash} as produced by environmentFingerprint when present.');
	}

	// Parameter definitions: delegated to parameters.ts, whose errors carry
	// INVALID_PARAMETERS — the code the rest of the workflow layer expects
	// for parameter problems.
	if (document.parameters === undefined) {
		fail('parameters: required — declare an explicit empty list when a workflow takes no inputs.');
	} else {
		const definitions = validateParameterDefinitions(document.parameters);
		if (!definitions.ok) {
			errors.push(...definitions.errors);
		}
	}

	/** Reject unknown fields on a step or condition object. */
	const rejectUnknownFields = (record: Record<string, unknown>, allowed: readonly string[], path: string): void => {
		const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
		if (unknown.length > 0) {
			fail(`${path}: unknown field(s) ${quoteList(unknown)}; allowed fields are ${allowed.join(', ')}.`);
		}
	};

	/** `raw` must be an object (JsonObject) when present. */
	const validateJsonObjectField = (raw: unknown, path: string): void => {
		if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
			fail(`${path}: must be an object when present.`);
		}
	};

	/** Validate a contains/not_contains expectation (shared by expect and if.when). */
	const validateExpectation = (raw: unknown, path: string): void => {
		if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
			fail(`${path}: must be an object with a source and a contains/not_contains expectation.`);
			return;
		}

		const expectation = raw as Record<string, unknown>;
		rejectUnknownFields(expectation, ['source', 'contains', 'not_contains'], path);

		if (typeof expectation.source !== 'string' || !TEXT_SOURCE_SET.has(expectation.source)) {
			fail(`${path}.source: must be one of ${TEXT_SOURCES.join(', ')}.`);
		}

		let declared = 0;
		for (const key of ['contains', 'not_contains'] as const) {
			const value = expectation[key];
			if (value === undefined) {
				continue;
			}

			if (typeof value !== 'string' || value.length === 0) {
				fail(`${path}.${key}: must be a non-empty string when present.`);
			} else {
				declared += 1;
			}
		}

		if (declared === 0) {
			fail(`${path}: declare contains and/or not_contains — an expectation with neither always succeeds.`);
		}
	};

	/** Validate a target spec: known rungs only, each usable, at least one present. */
	const validateTarget = (raw: unknown, path: string): void => {
		if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
			fail(`${path}: a target must be an object.`);
			return;
		}

		const target = raw as Record<string, unknown>;
		const rungs = TARGET_RUNGS as readonly TargetRung[];
		const unknownRungs = Object.keys(target).filter((key) => !rungs.includes(key as TargetRung));
		if (unknownRungs.length > 0) {
			fail(`${path}: unknown rung(s) ${quoteList(unknownRungs)}; a target allows only ${rungs.join(', ')}.`);
		}

		let declaredRungs = 0;
		for (const rung of rungs) {
			const rungSpec = target[rung];
			if (rungSpec === undefined) {
				continue;
			}

			const problem = targetRungProblem(rung, rungSpec);
			if (problem !== null) {
				fail(`${path}.${rung}: ${problem}.`);
			} else {
				declaredRungs += 1;
			}
		}

		if (declaredRungs === 0) {
			fail(`${path}: a target must declare at least one usable rung (${rungs.join(', ')}).`);
		}
	};

	/** Validate a non-empty array of steps, walking each nested step. */
	const validateStepArray = (raw: unknown, path: string, depth: number): void => {
		if (!Array.isArray(raw)) {
			fail(`${path}: must be an array of steps.`);
			return;
		}

		if (raw.length === 0) {
			fail(`${path}: must contain at least one step; remove the key instead of passing an empty branch.`);
			return;
		}

		for (const [index, nested] of raw.entries()) {
			walkStep(nested, `${path}[${index}]`, depth + 1);
		}
	};

	/** Validate one step (recursively), tracking ref uniqueness and the structural limits. */
	function walkStep(raw: unknown, path: string, depth: number): void {
		if (depth > MAX_STEP_DEPTH) {
			fail(`${path}: steps are nested deeper than ${MAX_STEP_DEPTH} levels; flatten the retry/if structure.`);
			return;
		}

		if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
			fail(`${path}: a step must be an object.`);
			return;
		}

		stepCount += 1;
		if (stepCount > MAX_WORKFLOW_STEPS && !overCapReported) {
			overCapReported = true;
			fail(`${path}: the workflow exceeds ${MAX_WORKFLOW_STEPS} steps in total (nested steps included).`);
		}

		const step = raw as Record<string, unknown>;
		const {kind} = step;
		if (typeof kind !== 'string' || !isStepKind(kind)) {
			fail(`${path}: unknown step kind ${describeValue(kind)}; allowed kinds are ${STEP_KINDS.join(', ')}.`);
			return;
		}

		if (step.ref !== undefined) {
			if (typeof step.ref !== 'string' || step.ref.trim().length === 0) {
				fail(`${path}.ref: must be a non-empty string when present.`);
			} else if (!stepPathsByRef.has(step.ref)) {
				stepPathsByRef.set(step.ref, path);
			} else {
				fail(`Duplicate step ref "${step.ref}" (${stepPathsByRef.get(step.ref)} and ${path}); step refs must be unique across the whole workflow.`);
			}
		}

		switch (kind) {
			case 'tool': {
				rejectUnknownFields(step, ['kind', 'ref', 'tool', 'action', 'args', 'target'], path);
				if (typeof step.tool !== 'string' || step.tool.trim().length === 0) {
					fail(`${path}.tool: must be a non-empty tool name.`);
				}

				if (step.action !== undefined && (typeof step.action !== 'string' || step.action.trim().length === 0)) {
					fail(`${path}.action: must be a non-empty action name when present.`);
				}

				validateJsonObjectField(step.args, `${path}.args`);
				if (step.target !== undefined) {
					validateTarget(step.target, `${path}.target`);
				}

				break;
			}

			case 'expect': {
				rejectUnknownFields(step, ['kind', 'ref', 'expect', 'timeoutMs'], path);
				validateExpectation(step.expect, `${path}.expect`);
				if (step.timeoutMs !== undefined
					&& (typeof step.timeoutMs !== 'number' || !Number.isInteger(step.timeoutMs)
						|| step.timeoutMs <= 0 || step.timeoutMs > MAX_EXPECT_TIMEOUT_MS)) {
					fail(`${path}.timeoutMs: must be a positive integer of at most ${MAX_EXPECT_TIMEOUT_MS}.`);
				}

				break;
			}

			case 'retry': {
				rejectUnknownFields(step, ['kind', 'ref', 'step', 'max', 'delayMs'], path);
				if (step.step === undefined) {
					fail(`${path}.step: a retry must wrap exactly one step.`);
				} else if (typeof step.step === 'object' && step.step !== null && !Array.isArray(step.step)
					&& (step.step as Record<string, unknown>).kind === 'retry') {
					fail(`${path}.step: a retry must not wrap another retry; raise max or split the steps.`);
				} else {
					walkStep(step.step, `${path}.step`, depth + 1);
				}

				if (typeof step.max !== 'number' || !Number.isInteger(step.max) || step.max < 1 || step.max > MAX_RETRY_ATTEMPTS) {
					fail(`${path}.max: must be an integer between 1 and ${MAX_RETRY_ATTEMPTS}.`);
				}

				if (step.delayMs !== undefined
					&& (typeof step.delayMs !== 'number' || !Number.isInteger(step.delayMs)
						|| step.delayMs < 0 || step.delayMs > MAX_RETRY_DELAY_MS)) {
					fail(`${path}.delayMs: must be an integer between 0 and ${MAX_RETRY_DELAY_MS} when present.`);
				}

				break;
			}

			case 'if': {
				rejectUnknownFields(step, ['kind', 'ref', 'when', 'then', 'else'], path);
				validateExpectation(step.when, `${path}.when`);
				validateStepArray(step.then, `${path}.then`, depth);
				if (step.else !== undefined) {
					validateStepArray(step.else, `${path}.else`, depth);
				}

				break;
			}

			case 'call': {
				rejectUnknownFields(step, ['kind', 'ref', 'workflow', 'args'], path);
				if (typeof step.workflow !== 'string' || step.workflow.trim().length === 0) {
					fail(`${path}.workflow: must be a non-empty workflow name.`);
				}

				validateJsonObjectField(step.args, `${path}.args`);
				break;
			}
		}
	}

	if (document.steps === undefined) {
		fail('steps: required — a workflow needs at least one step.');
	} else if (!Array.isArray(document.steps)) {
		fail('steps: must be an array of steps.');
	} else if (document.steps.length === 0) {
		fail('steps: must contain at least one step.');
	} else {
		for (const [index, rawStep] of document.steps.entries()) {
			walkStep(rawStep, `steps[${index}]`, 1);
		}
	}

	if (suppressed > 0) {
		errors.push(workflowError(
			'INVALID_WORKFLOW',
			`${suppressed} more issue(s) were found and are not listed; fix the listed ones and re-validate.`,
		));
	}

	if (errors.length > 0) {
		return {ok: false, errors};
	}

	return {ok: true, workflow: input as WorkflowV2};
}
