/**
 * Observation predicate for workflow `expect` / `if` steps.
 *
 * The workflow runner never observes the environment itself; the host must
 * inject an `evaluate` predicate or every expect/if step fails with
 * "needs a predicate wired into the run". This wires one onto the captured
 * v1 handlers (the same ones the step executor dispatches to), so the checks
 * stay policy-checked and audited by those handlers:
 *
 * - `window_title`   → the ACTIVE window's title (`list_windows`); when no
 *                      window reports active, every window title is searched.
 * - `clipboard_text` → `clipboard_read`.
 * - `screen`         → `ocr` text of the primary display.
 *
 * Matching is a case-insensitive substring test; `contains` and
 * `not_contains` combine with AND.
 */
import type {WorkflowExpectation, WorkflowTextSource} from '../workflows/format.js';
import type {WorkflowExpectationPredicate} from '../workflows/runner.js';
import {errorMessage, toolError} from '../core/errors.js';
import type {CatalogToolHandler} from '../core/register.js';

const SOURCE_HANDLER: Readonly<Record<WorkflowTextSource, string>> = {
	window_title: 'list_windows',
	clipboard_text: 'clipboard_read',
	screen: 'ocr',
};

type WindowRow = {title?: unknown; is_active?: unknown};

type HandlerResult = {
	isError?: boolean;
	content?: {type?: string; text?: string}[];
	structuredContent?: Record<string, unknown>;
};

function textOf(result: HandlerResult): string {
	return (result.content ?? []).map((part) => (part.type === 'text' ? part.text ?? '' : '')).join(' ');
}

async function readSource(handlers: ReadonlyMap<string, CatalogToolHandler>, source: WorkflowTextSource): Promise<string> {
	const name = SOURCE_HANDLER[source];
	const handler = handlers.get(name);
	if (handler === undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INTERNAL', `The '${name}' handler needed to observe '${source}' is unavailable.`, {
			hint: 'Workflow expect/if steps observe through the registered v1 tools; this server build does not expose it.',
		});
	}

	let result: HandlerResult;
	try {
		result = (await handler({}, {})) as HandlerResult;
	} catch (error) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', `Could not observe '${source}': ${errorMessage(error)}`);
	}

	if (result.isError === true) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', `Could not observe '${source}': ${textOf(result).slice(0, 300) || 'the tool reported an error'}`);
	}

	const data = result.structuredContent;
	if (source === 'window_title') {
		const windows = Array.isArray(data?.windows) ? (data.windows as WindowRow[]) : [];
		const titles = windows.filter((w) => typeof w.title === 'string').map((w) => ({title: w.title as string, active: w.is_active === true}));
		const active = titles.filter((w) => w.active);
		return (active.length > 0 ? active : titles).map((w) => w.title).join('\n');
	}

	if (typeof data?.text === 'string') {
		return data.text;
	}

	// Last resort: the fenced text block (never empty-passes a `contains`).
	return textOf(result);
}

export function makeWorkflowEvaluator(handlers: ReadonlyMap<string, CatalogToolHandler>): WorkflowExpectationPredicate {
	return async (expectation: WorkflowExpectation) => {
		const haystack = (await readSource(handlers, expectation.source)).toLowerCase();
		if (expectation.contains !== undefined && !haystack.includes(expectation.contains.toLowerCase())) {
			return false;
		}

		if (expectation.not_contains !== undefined && haystack.includes(expectation.not_contains.toLowerCase())) {
			return false;
		}

		return true;
	};
}
