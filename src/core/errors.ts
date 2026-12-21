/**
 * Tool-error construction, detection and MCP result mapping (M2.2 / WS2.2).
 *
 * The frozen contract (core/types.ts) defines `ToolError` as a plain data
 * shape: handlers either throw one, return one, or throw something else
 * entirely. This module is the single place that turns any of those into a
 * compact MCP error result — `isError: true` plus a `structuredContent.error`
 * payload with the stable `code` for programmatic clients, and a text block
 * phrased for the model. Unknown failures map to `INTERNAL`: the fixed copy
 * plus, for a thrown `Error`, its message run through the secret redactor
 * and length-capped, so the model can see WHY a tool failed without a stray
 * `new Error(...)` leaking credentials. The stack and any other property of
 * the thrown value never reach the client.
 *
 * Framework-light: imports only SDK types and the frozen contract — no zod,
 * no catalog, no policy.
 */

import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {redactSecrets} from '../safety/redact.js';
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

/** Message text of any thrown value, including plain ToolError-shaped objects (never "[object Object]"). */
export function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}

	if (typeof error === 'object' && error !== null && typeof (error as {message?: unknown}).message === 'string') {
		return (error as {message: string}).message;
	}

	return String(error);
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
 * a non-ToolError reason, a thrown string. Only a thrown `Error`'s message
 * is ever appended (redacted and capped, see {@link internalFailure}); no
 * stack or other property can leak into a client-visible result.
 */
const INTERNAL_MESSAGE = 'The tool failed with an unexpected internal error.';
const INTERNAL_HINT = 'Retrying once is acceptable; if it keeps failing, ask the user to check the server logs.';
const INTERNAL_FAILURE = toolError('INTERNAL', INTERNAL_MESSAGE, {hint: INTERNAL_HINT});

/** Longest detail (characters) appended to an INTERNAL message. */
const MAX_INTERNAL_DETAIL = 300;

/** Raw messages are bounded before redaction so a huge message cannot stall the regexes. */
const MAX_RAW_DETAIL = 4_000;

/**
 * Build the INTERNAL failure for a non-ToolError throw. A thrown `Error`
 * with a non-empty message contributes that message as a single-line,
 * secret-redacted, length-capped detail; anything else keeps the fixed copy.
 */
function internalFailure(error: unknown): ToolError {
	if (!(error instanceof Error) || typeof error.message !== 'string') {
		return INTERNAL_FAILURE;
	}

	const oneLine = error.message.slice(0, MAX_RAW_DETAIL).replace(/\s+/gu, ' ').trim();
	if (oneLine.length === 0) {
		return INTERNAL_FAILURE;
	}

	const redacted = redactSecrets(oneLine);
	const detail = redacted.length > MAX_INTERNAL_DETAIL
		? `${redacted.slice(0, MAX_INTERNAL_DETAIL)}…`
		: redacted;
	return toolError('INTERNAL', `${INTERNAL_MESSAGE} Detail: ${detail}`, {hint: INTERNAL_HINT});
}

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
 * - everything else becomes `INTERNAL`: the fixed copy, plus a thrown
 *   `Error`'s redacted, length-capped message as `Detail: …`;
 * - the text block is the message plus optional `Hint:` / `Next step:`
 *   lines — never a stack trace.
 */
export function toToolErrorResult(error: unknown): CallToolResult {
	const failure = isToolError(error) ? error : internalFailure(error);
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
