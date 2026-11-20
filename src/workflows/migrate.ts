/**
 * v1 macro → workflows-v2 in-memory migration (M8.1 / WS8.1).
 *
 * The v1 macro format (macro_save / record_*) is a flat list of computer
 * actions. Workflows v2 generalises it: named parameters, an
 * environment fingerprint and structured steps. Per the V2 plan,
 * migration happens IN MEMORY ON READ — "files are written only by an
 * explicit `workflow migrate`" — so this function never opens, writes
 * or deletes anything; it receives a parsed v1 document and returns a
 * validated v2 one.
 *
 * Mapping:
 *
 * - each v1 action becomes a single
 *   `{kind: 'tool', tool: 'computer', action, args}` step — v1 actions
 *   all execute through the computer action surface the `computer` tool
 *   exposes, and the extra v1 fields (coordinate, text, duration,
 *   start_coordinate, region, display) are exactly that tool's args,
 *   carried over verbatim (only fields actually present, never
 *   undefined-shaped holes);
 * - `parameters` starts EMPTY — v1 macros take no inputs;
 * - the fingerprint is INJECTED by the caller (`options.fingerprint`):
 *   a pure migration cannot observe the live environment, so the tool
 *   layer captures it when it performs an explicit migration, and an
 *   absent option means the migrated workflow simply carries none;
 * - v1 `created_at` has no v2 field — nothing is lost, the v1 file is
 *   never modified, and the store re-stamps a migrated workflow when it
 *   is saved.
 *
 * Validation is strict and typed: a malformed v1 document (bad shape,
 * unknown fields, non-ISO `created_at`, invalid action entries) returns
 * MIGRATION_FAILED errors instead of a half-migrated workflow. Action
 * NAMES are checked only when the caller injects the known set
 * (`options.validActions`) — the same dependency injection
 * parseMacroFile uses, keeping this module free of the nut-js import
 * chain. The migrated result is finally re-run through validateWorkflow,
 * so the output is a valid WorkflowV2 by construction AND by check (and
 * the v1-only 200-action ceiling is enforced through it too).
 */
import {type JsonObject, type JsonValue} from '../core/types.js';
import {type WorkflowError, workflowError} from './errors.js';
import {type ToolStep, type WorkflowV2, validateWorkflow} from './format.js';
import type {EnvironmentFingerprint} from './fingerprint.js';

// ─── V1 shape ──────────────────────────────────────────────────────────────────

/** The exact field set a v1 macro document may carry at the top level. */
const V1_TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set(['name', 'created_at', 'description', 'actions']);

/** The v1 action fields that become the migrated step's args, in v1 declaration order. */
const V1_ACTION_FIELDS = ['coordinate', 'text', 'duration', 'start_coordinate', 'region', 'display'] as const;

/** The exact field set a v1 action may carry. */
const V1_ACTION_FIELD_SET: ReadonlySet<string> = new Set(['action', ...V1_ACTION_FIELDS]);

/** Options accepted by {@link migrateWorkflowV1}. */
export type MigrateOptions = {
	/**
	 * Fingerprint captured by the CALLER at migration time. A pure
	 * migration cannot observe the environment; absent = the migrated
	 * workflow carries no fingerprint.
	 */
	fingerprint?: EnvironmentFingerprint | undefined;
	/**
	 * Known action names (the `computer` tool's ActionEnum options, the
	 * same set parseMacroFile receives). When injected, an unknown
	 * action name fails the migration; when absent, action names are
	 * only checked to be non-empty strings.
	 */
	validActions?: ReadonlySet<string> | undefined;
};

/** Result of {@link migrateWorkflowV1}: a valid v2 workflow, or every problem found. */
export type MigrationResult =
	| {ok: true; workflow: WorkflowV2}
	| {ok: false; errors: readonly WorkflowError[]};

/** Is `value` a parseable ISO 8601 date string — the v1 created_at contract? */
function isValidIso8601(value: unknown): value is string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		return false;
	}

	const parsed = Date.parse(value);
	return !Number.isNaN(parsed);
}

/** `[x, y]` / `[x, y, w, h]`-shaped v1 field: exactly `length` finite numbers. */
function isFiniteTuple(value: unknown, length: number): boolean {
	return Array.isArray(value) && value.length === length
		&& value.every((item) => typeof item === 'number' && Number.isFinite(item));
}

/**
 * Migrate a parsed v1 macro document to a validated workflows-v2
 * document, entirely in memory. Never touches the filesystem, never
 * throws: every v1 problem comes back as a typed MIGRATION_FAILED
 * error, and the mapped output is re-validated through validateWorkflow
 * before it is returned.
 */
export function migrateWorkflowV1(input: unknown, options: MigrateOptions = {}): MigrationResult {
	const errors: WorkflowError[] = [];

	/** Record one MIGRATION_FAILED issue. */
	const fail = (message: string, hint?: string): void => {
		errors.push(workflowError('MIGRATION_FAILED', message, hint));
	};

	if (typeof input !== 'object' || input === null || Array.isArray(input)) {
		return {ok: false, errors: [workflowError('MIGRATION_FAILED', 'A v1 macro must be a JSON object at the top level.')]};
	}

	const macro = input as Record<string, unknown>;
	// Narrowed once here; the checks below fail the migration and return
	// before the assembly ever uses the non-narrowed record fields.
	const {name, description, actions, created_at} = macro;

	const unknownTop = Object.keys(macro).filter((key) => !V1_TOP_LEVEL_FIELDS.has(key));
	if (unknownTop.length > 0) {
		const looksV2 = unknownTop.includes('schema_version') || macro.schema_version !== undefined;
		fail(
			`Unknown v1 field(s) ${unknownTop.map((key) => JSON.stringify(key)).join(', ')}; a v1 macro allows only ${[...V1_TOP_LEVEL_FIELDS].join(', ')}.`,
			looksV2
				? 'The input already carries schema_version — it looks like a v2 workflow. Validate it with validateWorkflow instead of migrating.'
				: undefined,
		);
	}

	if (typeof name !== 'string' || name.trim().length === 0) {
		fail('name: must be a non-empty string.');
	}

	if (!isValidIso8601(created_at)) {
		fail('created_at: must be an ISO 8601 date string (the v1 macro format requires it).');
	}

	if (description !== undefined && typeof description !== 'string') {
		fail('description: must be a string when present.');
	}

	if (!Array.isArray(actions)) {
		fail('actions: must be an array of v1 actions.');
	} else if (actions.length === 0) {
		fail('actions: must contain at least one action.');
	}

	if (errors.length > 0) {
		return {ok: false, errors};
	}

	const steps: ToolStep[] = [];
	for (const [index, rawAction] of (actions as unknown[]).entries()) {
		const path = `actions[${index}]`;
		if (typeof rawAction !== 'object' || rawAction === null || Array.isArray(rawAction)) {
			fail(`${path}: a v1 action must be an object.`);
			continue;
		}

		const action = rawAction as Record<string, unknown>;
		const unknownFields = Object.keys(action).filter((key) => !V1_ACTION_FIELD_SET.has(key));
		if (unknownFields.length > 0) {
			fail(`${path}: unknown v1 action field(s) ${unknownFields.map((key) => JSON.stringify(key)).join(', ')}; allowed fields are ${[...V1_ACTION_FIELD_SET].join(', ')}.`);
		}

		const actionName = action.action;
		if (typeof actionName !== 'string' || actionName.trim().length === 0) {
			fail(`${path}.action: must be a non-empty action name.`);
			continue;
		}

		if (options.validActions !== undefined && !options.validActions.has(actionName)) {
			fail(`${path}.action: unknown action ${JSON.stringify(actionName)} for the computer tool; the known set was injected and does not contain it.`);
		}

		if (action.coordinate !== undefined && !isFiniteTuple(action.coordinate, 2)) {
			fail(`${path}.coordinate: must be two numbers [x, y].`);
		}

		if (action.start_coordinate !== undefined && !isFiniteTuple(action.start_coordinate, 2)) {
			fail(`${path}.start_coordinate: must be two numbers [x, y].`);
		}

		if (action.region !== undefined && !isFiniteTuple(action.region, 4)) {
			fail(`${path}.region: must be four numbers [x, y, width, height].`);
		}

		if (action.text !== undefined && typeof action.text !== 'string') {
			fail(`${path}.text: must be a string when present.`);
		}

		if (action.duration !== undefined
			&& (typeof action.duration !== 'number' || !Number.isFinite(action.duration) || action.duration < 0)) {
			fail(`${path}.duration: must be a non-negative number when present.`);
		}

		if (action.display !== undefined
			&& (typeof action.display !== 'number' || !Number.isInteger(action.display) || action.display < 0)) {
			fail(`${path}.display: must be a non-negative integer when present.`);
		}

		// Map to the v2 tool step — carry over every present v1 field verbatim.
		const args: JsonObject = {};
		for (const field of V1_ACTION_FIELDS) {
			const value = action[field];
			if (value !== undefined) {
				args[field] = value as JsonValue;
			}
		}

		steps.push({
			kind: 'tool',
			tool: 'computer',
			action: actionName,
			args,
		});
	}

	if (errors.length > 0) {
		return {ok: false, errors};
	}

	// The mapped document, assembled. parameters start empty (v1 macros
	// take no inputs) and the fingerprint is whatever the caller captured.
	// The casts state what the checks above already guaranteed: reaching
	// here means name is a non-empty string and description is a string
	// or absent (every other case returned MIGRATION_FAILED already).
	const migrated = {
		schema_version: 2,
		name: name as string,
		...(description !== undefined ? {description: description as string} : {}),
		parameters: [],
		...(options.fingerprint !== undefined ? {fingerprint: options.fingerprint} : {}),
		steps,
	} satisfies WorkflowV2;

	// The final gate: the mapping above should always produce a valid v2
	// document; re-validating keeps that a checked invariant instead of a
	// hope (and enforces the step-count ceiling on oversized hand-made
	// v1 files).
	const validated = validateWorkflow(migrated);
	if (!validated.ok) {
		return validated;
	}

	return {ok: true, workflow: validated.workflow};
}
