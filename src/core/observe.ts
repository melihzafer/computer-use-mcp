/**
 * Observation-mode decision helpers (M3.3 / WS3.3).
 *
 * This module is deliberately pure: it decides *what* to observe and produces
 * compact textual summaries, but performs no I/O (no capture, no filesystem,
 * no network). Callers own the screenshot capture and image pipeline.
 *
 * - `none` — do not observe; the handler's result is returned untouched.
 * - `summary` — derive a short text summary of the result.
 * - `screenshot` — capture a fresh image (plus the usual short summary).
 */

export type ObserveMode = 'none' | 'summary' | 'screenshot';

/** Default cap for a derived summary, in characters. */
export const DEFAULT_SUMMARY_MAX_CHARS = 240;

/** True when the mode requires a fresh screenshot to be captured. */
export function shouldCapture(mode: ObserveMode): boolean {
	return mode === 'screenshot';
}

/** True when the mode wants a compact textual summary of the result. */
export function shouldSummarize(mode: ObserveMode): boolean {
	return mode === 'summary' || mode === 'screenshot';
}

function safeJson(value: unknown): string {
	try {
		const json = JSON.stringify(value);
		return json === undefined ? String(value) : json;
	} catch {
		return '[unserializable]';
	}
}

function textFromContent(value: unknown): string {
	if (!Array.isArray(value)) {
		return '';
	}

	const blocks = value as unknown[];
	return blocks
		.map((block) => {
			if (typeof block !== 'object' || block === null) {
				return '';
			}

			const {text} = block as Record<string, unknown>;
			return typeof text === 'string' ? text : '';
		})
		.filter((text) => text.length > 0)
		.join('\n');
}

/** Extract the human/LLM-facing text from a result of unknown shape. */
function extractText(result: unknown): string {
	if (typeof result === 'string') {
		return result.trim();
	}

	if (typeof result !== 'object' || result === null) {
		return String(result);
	}

	const record = result as Record<string, unknown>;
	let body: string;
	if (typeof record.text === 'string') {
		body = record.text;
	} else if (record.content !== undefined) {
		body = textFromContent(record.content);
	} else if (record.structuredContent !== undefined) {
		body = safeJson(record.structuredContent);
	} else {
		body = safeJson(result);
	}

	const trimmed = body.trim();
	return record.isError === true && trimmed.length > 0 ? `Error: ${trimmed}` : trimmed;
}

function clampSummaryLimit(maxChars: number): number {
	return Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : DEFAULT_SUMMARY_MAX_CHARS;
}

/**
 * Build a bounded, single-string summary of a tool result. Accepts a plain
 * string, `{text}`, MCP-like `{content: [{text}]}`, `{structuredContent}`, or
 * any serialisable value. Errors are prefixed with `Error:`. Long text is
 * truncated with a trailing ellipsis so a screenshot-sized blob cannot flood
 * the model's context.
 */
export function summarizeResult(result: unknown, maxChars: number = DEFAULT_SUMMARY_MAX_CHARS): string {
	const raw = extractText(result);
	const limit = clampSummaryLimit(maxChars);
	if (raw.length <= limit) {
		return raw;
	}

	if (limit === 0) {
		return '';
	}

	return `${raw.slice(0, limit - 1)}…`;
}
