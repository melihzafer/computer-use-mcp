/**
 * Tool-error construction, detection and MCP result mapping (M2.2 / WS2.2).
 *
 * The frozen contract (core/types.ts) defines `ToolError` as a plain data
 * shape: handlers either throw one, return one, or throw something else
 * entirely. This module is the single place that turns any of those into a
 * compact MCP error result — `isError: true` plus a `structuredContent.error`
 * payload with the stable `code` for programmatic clients, and a text block
 * phrased for the model. Unknown failures map to `INTERNAL` with fixed copy:
 * nothing from the thrown value (message, stack, properties) ever reaches
 * the client, so a stray `new Error(...)` cannot leak internals.
 *
 * Framework-light: imports only SDK types and the frozen contract — no zod,
 * no catalog, no policy.
 */

import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {JsonObject, ToolError, ToolErrorCode} from './types.js';

// One-stop import surface: the frozen shape is re-exported alongside the
// helpers so consumers never need to know which module owns it.
export type {ToolError, ToolErrorCode} from './types.js';

/**
 * Compile-time-exhaustive error-code registry: every `ToolErrorCode` must
 * appear here, and {@link isToolErrorCode} accepts nothing outside it. A
 * code added to the frozen union without a row breaks the build.
 */
const TOOL_ERROR_CODES: Readonly<Record<ToolErrorCode, true>> = {
	POLICY_DENIED: true,
	INVALID_INPUT: true,
	STALE_REF: true,
	AMBIGUOUS: true,
	CONFIRM_REQUIRED: true,
	BACKEND_UNAVAILABLE: true,
	PLATFORM_UNSUPPORTED: true,
	INTERNAL: true,
};

/** Optional extras accepted by {@link toolError}. */
export type ToolErrorExtra = {
	hint?: string | undefined;
	suggestedNext?: string | undefined;
};

/**
 * Is `value` one of the frozen error codes? Junk (catalog drift, bad casts)
 * fails closed instead of being treated as a known failure.
 */
export function isToolErrorCode(value: unknown): value is ToolErrorCode {
	return typeof value === 'string' && value in TOOL_ERROR_CODES;
}

/**
 * Build a frozen {@link ToolError} for returning (or throwing) from a
 * handler. Absent extras stay absent — the key is not present, rather than
 * present with an `undefined` value, so serialised payloads stay clean.
 */
export function toolError(code: ToolErrorCode, message: string, extra?: ToolErrorExtra): ToolError {
	const error: ToolError = {code, message};
	if (extra?.hint !== undefined) {
		error.hint = extra.hint;
	}

	if (extra?.suggestedNext !== undefined) {
		error.suggestedNext = extra.suggestedNext;
	}

	return Object.freeze(error);
}

/**
 * Structural test for anything shaped like a `ToolError`: a plain object
 * from {@link toolError}, a class instance thrown by a handler, or data
 * crossing a boundary. Anything else fails closed so the wrapper can map it
 * to `INTERNAL`.
 */
export function isToolError(value: unknown): value is ToolError {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const {code, message, hint, suggestedNext} = value as Record<string, unknown>;
	return isToolErrorCode(code)
		&& typeof message === 'string'
		&& (hint === undefined || typeof hint === 'string')
		&& (suggestedNext === undefined || typeof suggestedNext === 'string');
}

/**
 * Fixed copy for unknown failures: a stray `Error`, a rejected promise with
 * a non-ToolError reason, a thrown string. The thrown value is deliberately
 * never consulted — no stack, message or property can leak into a
 * client-visible result.
 */
const INTERNAL_FAILURE = toolError(
	'INTERNAL',
	'The tool failed with an unexpected internal error.',
	{hint: 'Retrying once is acceptable; if it keeps failing, ask the user to check the server logs.'},
);

/** One LLM-facing text block: the message, then the hint, then the next step. */
function describeToolError(error: ToolError): string {
	const lines = [error.message];
	if (error.hint !== undefined) {
		lines.push(`Hint: ${error.hint}`);
	}

	if (error.suggestedNext !== undefined) {
		lines.push(`Next step: ${error.suggestedNext}`);
	}

	return lines.join('\n');
}

/**
 * Map any thrown/returned failure to a compact MCP error result:
 *
 * - a recognised `ToolError` keeps its own `code`, `hint` and
 *   `suggestedNext`;
 * - everything else becomes the fixed `INTERNAL` copy;
 * - the text block is the message plus optional `Hint:` / `Next step:`
 *   lines — never a stack trace.
 */
export function toToolErrorResult(error: unknown): CallToolResult {
	const failure = isToolError(error) ? error : INTERNAL_FAILURE;
	const payload: JsonObject = {code: failure.code, message: failure.message};
	if (failure.hint !== undefined) {
		payload.hint = failure.hint;
	}

	if (failure.suggestedNext !== undefined) {
		payload.suggestedNext = failure.suggestedNext;
	}

	return {
		isError: true,
		content: [{type: 'text', text: describeToolError(failure)}],
		structuredContent: {error: payload},
	};
}
