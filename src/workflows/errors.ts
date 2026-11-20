/**
 * Typed error contract for the workflow layer (M8.1 / WS8.1).
 *
 * The workflow core is deliberately pure: no file I/O, no clock, no
 * platform backends. Every function that can fail returns a typed result
 * carrying WorkflowErrors instead of throwing — the same discipline the
 * policy loader applies to user-supplied config (policy/schema.ts:
 * "a typed result … instead of throwing on user input"). Workflow JSON
 * and parameter values are user data; user data is never an exception
 * source here.
 *
 * This module mirrors core/errors.ts deliberately: a frozen code union
 * with a compile-time-exhaustive registry, a builder that keeps absent
 * extras absent (serialised payloads stay clean), and structural guards
 * so failures crossing a boundary can be re-recognised. It is the shared
 * home for the error shape because four modules mint errors
 * (parameters, format, migrate, targets) and none of them may import
 * another for it without creating a cycle (format imports parameters,
 * so parameters cannot import format).
 *
 * Code families (one concern each):
 * - `INVALID_PARAMETERS` — a parameter definition or a supplied value is
 *   invalid: duplicate names, bad types, required-with-default, missing
 *   required values, unknown `{{placeholders}}`.
 * - `INVALID_WORKFLOW` — a v2 document failed validateWorkflow: unknown
 *   fields, duplicate step refs, retry/if/expect limits, bad steps.
 * - `MIGRATION_FAILED` — a v1 macro could not be migrated to v2.
 * - `TARGET_UNRESOLVED` — every rung of the target ladder failed.
 *
 * Framework-free: imports nothing.
 */

/** Stable failure families for the workflow layer. */
export type WorkflowErrorCode =
	| 'INVALID_PARAMETERS'
	| 'INVALID_WORKFLOW'
	| 'MIGRATION_FAILED'
	| 'TARGET_UNRESOLVED';

/**
 * Compile-time-exhaustive error-code registry: every
 * {@link WorkflowErrorCode} must appear here, and
 * {@link isWorkflowErrorCode} accepts nothing outside it — the same
 * pattern TOOL_ERROR_CODES enforces for the frozen tool contract.
 */
const WORKFLOW_ERROR_CODES: Readonly<Record<WorkflowErrorCode, true>> = {
	INVALID_PARAMETERS: true,
	INVALID_WORKFLOW: true,
	MIGRATION_FAILED: true,
	TARGET_UNRESOLVED: true,
};

/**
 * Normalised workflow-layer failure. The shape mirrors `ToolError`
 * (core/types.ts): stable machine-readable code, model-facing message,
 * optional hint. Absent `hint` stays absent rather than present with an
 * `undefined` value, so serialised payloads stay clean under
 * `exactOptionalPropertyTypes`.
 */
export type WorkflowError = {
	/** Stable machine-readable failure category. */
	code: WorkflowErrorCode;
	/** What failed, phrased for the model. */
	message: string;
	/** Optional why-it-failed / how-to-avoid-it guidance. */
	hint?: string | undefined;
};

/**
 * Is `value` one of the workflow error codes? Junk (bad casts, drift)
 * fails closed instead of being treated as a known failure.
 */
export function isWorkflowErrorCode(value: unknown): value is WorkflowErrorCode {
	return typeof value === 'string' && value in WORKFLOW_ERROR_CODES;
}

/**
 * Build a frozen {@link WorkflowError}. Absent extras stay absent — the
 * key is not present, rather than present with an `undefined` value —
 * the same contract as {@link toolError} in core/errors.ts.
 */
export function workflowError(code: WorkflowErrorCode, message: string, hint?: string): WorkflowError {
	const error: WorkflowError = {code, message};
	if (hint !== undefined) {
		error.hint = hint;
	}

	return Object.freeze(error);
}

/**
 * Structural test for anything shaped like a {@link WorkflowError}: a
 * built error, data crossing a boundary, or a cast. Anything else fails
 * closed so callers can map it to a generic failure.
 */
export function isWorkflowError(value: unknown): value is WorkflowError {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const {code, message, hint} = value as Record<string, unknown>;
	return isWorkflowErrorCode(code)
		&& typeof message === 'string'
		&& (hint === undefined || typeof hint === 'string');
}
