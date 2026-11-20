/**
 * Workflow parameters: definitions, value resolution and `{{placeholder}}`
 * substitution (M8.1 / WS8.1).
 *
 * A v2 workflow declares its inputs as {@link WorkflowParameter}s. At run
 * time the caller supplies values, and this module is the single place
 * that knows what "correct" means at each stage:
 *
 * - {@link validateParameterDefinitions} validates DEFINITIONS: unique,
 *   identifier-shaped names (the placeholder grammar only matches
 *   `[A-Za-z0-9_]+`, so a name with a space could never be substituted),
 *   known types, a boolean `required`, and defaults that match the
 *   declared type. It rejects required-with-default — a required
 *   parameter that can fall back to a default can never be missing, so
 *   the two fields contradict each other and the definition is rejected
 *   instead of silently resolved one way.
 * - {@link resolveParameterValues} resolves VALUES: defaults applied for
 *   absent-with-default, type-checked supplied values (a string is never
 *   coerced into a number — a wrong type is a caller mistake), unknown
 *   names rejected (a typo in a parameter name fails loudly, never
 *   silently ignored), and ALL missing required parameters reported at
 *   once so the caller can fix everything in one round.
 * - {@link substituteParameters} replaces `{{name}}` in strings,
 *   recursing through arrays and objects. Replacement is inline
 *   (`"prefix-{{name}}-suffix"`), values are stringified once and never
 *   re-scanned (a value containing `{{other}}` stays literal — a
 *   parameter value can never smuggle a second substitution), and an
 *   unknown placeholder is a typed error rather than silently-left
 *   text: a workflow referencing an undeclared parameter must fail, not
 *   run with junk. Object KEYS are not substituted — keys are structural
 *   (they select fields of a tool's args); only string VALUES carry
 *   caller content.
 *
 * Pure: no I/O, never throws on user data — every failure is a typed
 * WorkflowError (errors.ts) collected into a result. Substitution
 * rebuilds containers as it walks, never mutating the input.
 */
import {type AssertNever, type JsonValue} from '../core/types.js';
import {type WorkflowError, workflowError} from './errors.js';

// ─── Definitions ────────────────────────────────────────────────────────────────

/** Types a workflow parameter may take. */
export type WorkflowParameterType = 'string' | 'number' | 'boolean';

/** A single resolved parameter value (one of the three declared types). */
export type WorkflowParameterValue = string | number | boolean;

/**
 * One declared workflow input. `required` and `default` are mutually
 * exclusive by validation: required means the caller must supply the
 * value, so a default would make the requirement unreachable.
 */
export type WorkflowParameter = {
	/**
	 * Placeholder name. Must match `[A-Za-z0-9_]+` so every `{{name}}`
	 * in a step resolves unambiguously.
	 */
	name: string;
	/** Declared value type; supplied values are checked against it. */
	type: WorkflowParameterType;
	/** True when the caller must supply a value; must not pair with `default`. */
	required: boolean;
	/** Fallback applied when the value is absent; must match `type`. */
	default?: WorkflowParameterValue | undefined;
	/** Optional human-readable explanation, shown by the workflow tooling. */
	description?: string | undefined;
};

/** Every valid parameter type, mirroring the {@link WorkflowParameterType} union. */
const PARAMETER_TYPES = ['string', 'number', 'boolean'] as const satisfies readonly WorkflowParameterType[];

/**
 * `never` when PARAMETER_TYPES covers every WorkflowParameterType; a
 * compile error otherwise (mirrors the frozen MissingToolNames pattern
 * in core/types.ts).
 */
export type MissingParameterTypes = AssertNever<Exclude<WorkflowParameterType, (typeof PARAMETER_TYPES)[number]>>;

/** Placeholder grammar: `{{name}}` with optional inner whitespace. */
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu;

/** Parameter names must be placeholder-safe identifiers. */
const PARAMETER_NAME_RE = /^[A-Za-z0-9_]+$/u;

/** The exact field set a parameter definition may carry. */
const PARAMETER_FIELDS: ReadonlySet<string> = new Set(['name', 'type', 'required', 'default', 'description']);

/** Result of {@link validateParameterDefinitions}: the definitions or every problem found. */
export type ParameterDefinitionsResult =
	| {ok: true; parameters: readonly WorkflowParameter[]}
	| {ok: false; errors: readonly WorkflowError[]};

/** Quote names for error messages the way the policy loader does. */
function quoteList(values: readonly string[]): string {
	return values.map((value) => JSON.stringify(value)).join(', ');
}

/** Type-check a default value against a declared type; null when it fits. */
function defaultValueProblem(type: unknown, value: unknown): string | null {
	switch (type) {
		case 'string':
			return typeof value === 'string' ? null : 'default must be a string when type is "string"';
		case 'number':
			return typeof value === 'number' && Number.isFinite(value)
				? null
				: 'default must be a finite number when type is "number"';
		case 'boolean':
			return typeof value === 'boolean' ? null : 'default must be a boolean when type is "boolean"';
		default:
			// Type itself was already rejected as unknown; nothing more to say here.
			return null;
	}
}

/**
 * Validate raw parameter definitions (typically straight from workflow
 * JSON) and collect every problem: non-array input, non-object entries,
 * unknown fields, bad names, duplicate names, unknown types, non-boolean
 * `required`, required-with-default, defaults that do not match the
 * declared type. Never throws; a valid input returns the same array
 * typed as definitions.
 */
export function validateParameterDefinitions(input: unknown): ParameterDefinitionsResult {
	if (!Array.isArray(input)) {
		return {
			ok: false, errors: [workflowError(
				'INVALID_PARAMETERS',
				'parameters must be an array of parameter definitions.',
				'Declare each input as {name, type, required, default?, description?}.',
			)],
		};
	}

	const errors: WorkflowError[] = [];
	const indicesByName = new Map<string, number[]>();

	for (const [index, raw] of input.entries()) {
		const path = `parameters[${index}]`;
		if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
			errors.push(workflowError('INVALID_PARAMETERS', `${path}: a parameter definition must be an object.`));
			continue;
		}

		const entry = raw as Record<string, unknown>;
		const unknownFields = Object.keys(entry).filter((key) => !PARAMETER_FIELDS.has(key));
		if (unknownFields.length > 0) {
			errors.push(workflowError(
				'INVALID_PARAMETERS',
				`${path}: unknown field(s) ${quoteList(unknownFields)}; allowed fields are name, type, required, default, description.`,
			));
		}

		const {name, type, required} = entry;
		if (typeof name !== 'string' || !PARAMETER_NAME_RE.test(name)) {
			errors.push(workflowError(
				'INVALID_PARAMETERS',
				`${path}.name: must be a non-empty identifier of letters, digits and underscores — it is used as a {{placeholder}} name.`,
			));
		} else {
			const indices = indicesByName.get(name) ?? [];
			indices.push(index);
			indicesByName.set(name, indices);
		}

		if (typeof type !== 'string' || !(PARAMETER_TYPES as readonly string[]).includes(type)) {
			errors.push(workflowError('INVALID_PARAMETERS', `${path}.type: must be one of string, number, boolean.`));
		}

		if (typeof required !== 'boolean') {
			errors.push(workflowError('INVALID_PARAMETERS', `${path}.required: must be true or false.`));
		}

		if ('default' in entry && entry.default !== undefined) {
			if (required === true) {
				errors.push(workflowError(
					'INVALID_PARAMETERS',
					`${path}: required parameters cannot carry a default — required means the caller must supply the value.`,
					'Remove either required or default; the two contradict each other.',
				));
			}

			const problem = defaultValueProblem(type, entry.default);
			if (problem !== null) {
				errors.push(workflowError('INVALID_PARAMETERS', `${path}.${problem}.`));
			}
		}

		if (entry.description !== undefined && typeof entry.description !== 'string') {
			errors.push(workflowError('INVALID_PARAMETERS', `${path}.description: must be a string when present.`));
		}
	}

	// Duplicate names: one error per name, naming every place it is declared.
	for (const [name, indices] of indicesByName) {
		if (indices.length > 1) {
			const places = indices.map((index) => `parameters[${index}]`).join(' and ');
			errors.push(workflowError(
				'INVALID_PARAMETERS',
				`Duplicate parameter name ${JSON.stringify(name)} (declared at ${places}); parameter names must be unique.`,
			));
		}
	}

	if (errors.length > 0) {
		return {ok: false, errors};
	}

	return {ok: true, parameters: input as readonly WorkflowParameter[]};
}

// ─── Value resolution ──────────────────────────────────────────────────────────

/** Resolved parameter values keyed by name; the input to substitution. */
export type WorkflowParameterValues = Readonly<Record<string, WorkflowParameterValue>>;

/** Result of {@link resolveParameterValues}: usable values or every problem found. */
export type ResolvedParameterValuesResult =
	| {ok: true; values: WorkflowParameterValues}
	| {ok: false; errors: readonly WorkflowError[]};

/** Type-check a supplied value against a definition; null when it fits. */
function suppliedValueProblem(definition: WorkflowParameter, value: unknown): string | null {
	switch (definition.type) {
		case 'string':
			return typeof value === 'string' ? null : `${definition.name} must be a string`;
		case 'number':
			return typeof value === 'number' && Number.isFinite(value)
				? null
				: `${definition.name} must be a finite number`;
		case 'boolean':
			return typeof value === 'boolean' ? null : `${definition.name} must be a boolean`;
	}
}

/**
 * Resolve the caller-supplied values against already-validated
 * definitions ({@link validateParameterDefinitions} output):
 *
 * - a present value is type-checked — values are never coerced, a wrong
 *   type is reported as such;
 * - an absent value falls back to the definition's default;
 * - a required value with neither default nor supplied value is
 *   reported together with every OTHER missing required name;
 * - a supplied name that no definition declares is rejected — typos in
 *   parameter names fail loudly instead of being ignored.
 *
 * Never throws; failures are typed INVALID_PARAMETERS errors.
 */
export function resolveParameterValues(
	definitions: readonly WorkflowParameter[],
	supplied: unknown,
): ResolvedParameterValuesResult {
	if (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied)) {
		return {
			ok: false, errors: [workflowError(
				'INVALID_PARAMETERS',
				'Parameter values must be an object mapping parameter names to values.',
			)],
		};
	}

	const errors: WorkflowError[] = [];
	const values: Record<string, WorkflowParameterValue> = {};
	const suppliedRecord = supplied as Record<string, unknown>;
	const missing: string[] = [];

	for (const definition of definitions) {
		const raw = suppliedRecord[definition.name];
		if (raw === undefined) {
			if ('default' in definition && definition.default !== undefined) {
				values[definition.name] = definition.default;
			} else if (definition.required) {
				missing.push(definition.name);
			}

			continue;
		}

		const problem = suppliedValueProblem(definition, raw);
		if (problem === null) {
			values[definition.name] = raw as WorkflowParameterValue;
		} else {
			errors.push(workflowError('INVALID_PARAMETERS', `Invalid value for parameter ${problem}.`));
		}
	}

	const unknownNames = Object.keys(suppliedRecord).filter((name) => !definitions.some((definition) => definition.name === name));
	if (unknownNames.length > 0) {
		const declared = definitions.map((definition) => definition.name);
		errors.push(workflowError(
			'INVALID_PARAMETERS',
			`Unknown parameter name(s) ${quoteList(unknownNames)}; the workflow declares ${declared.length > 0 ? quoteList(declared) : 'no parameters'}.`,
			'Check the spelling against the workflow parameter declarations.',
		));
	}

	if (missing.length > 0) {
		errors.push(workflowError(
			'INVALID_PARAMETERS',
			`Missing required parameter(s): ${quoteList(missing)}.`,
			'Supply every required parameter in the values object.',
		));
	}

	if (errors.length > 0) {
		return {ok: false, errors};
	}

	return {ok: true, values};
}

// ─── Substitution ──────────────────────────────────────────────────────────────

/** Result of {@link substituteParameters}: the substituted value or the unknown placeholders. */
export type SubstituteResult<T> =
	| {ok: true; value: T}
	| {ok: false; errors: readonly WorkflowError[]};

/**
 * Replace `{{name}}` placeholders in every string of `value`, recursing
 * through arrays and objects, using resolved values from
 * {@link resolveParameterValues}. Placeholders are replaced inline;
 * numbers and booleans stringify once (`1.5`, `true`); non-string leaves
 * pass through untouched. A placeholder naming an absent parameter is a
 * typed INVALID_PARAMETERS error — never silently-left text.
 *
 * Pure: containers are rebuilt (the input is never mutated), strings
 * without placeholders keep their reference, and substituted values are
 * not re-scanned, so a value containing `{{other}}` stays literal.
 */
export function substituteParameters<T extends JsonValue>(value: T, params: WorkflowParameterValues): SubstituteResult<T> {
	const unknown: string[] = [];
	const substituted = substituteValue(value, params, unknown);
	if (unknown.length > 0) {
		const unique = [...new Set(unknown)];
		return {
			ok: false, errors: [workflowError(
				'INVALID_PARAMETERS',
				`Unknown placeholder(s) ${unique.map((name) => `{{${name}}}`).join(', ')}: no parameter with that name is available.`,
				'Check the workflow parameter declarations and the supplied values.',
			)],
		};
	}

	return {ok: true, value: substituted as T};
}

/** Recursive worker for {@link substituteParameters}; collects unknown placeholder names. */
function substituteValue(value: JsonValue, params: WorkflowParameterValues, unknown: string[]): JsonValue {
	if (typeof value === 'string') {
		return substituteString(value, params, unknown);
	}

	if (Array.isArray(value)) {
		return value.map((item) => substituteValue(item, params, unknown));
	}

	if (typeof value === 'object' && value !== null) {
		// Keys are structural (they select fields of a tool's args), so only
		// string VALUES are substituted — a parameterised key would let a
		// value reshape the call's schema.
		const out: Record<string, JsonValue> = {};
		for (const [key, item] of Object.entries(value)) {
			out[key] = substituteValue(item, params, unknown);
		}

		return out;
	}

	return value;
}

/** Substitute placeholders in one string; unknown names are collected and kept in place. */
function substituteString(text: string, params: WorkflowParameterValues, unknown: string[]): string {
	if (!text.includes('{{')) {
		return text;
	}

	return text.replace(PLACEHOLDER_RE, (match, name: string) => {
		const resolved = params[name];
		if (resolved === undefined) {
			unknown.push(name);
			return match;
		}

		return String(resolved);
	});
}
