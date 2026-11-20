import {describe, expect, it} from 'vitest';
import type {WorkflowParameter} from './parameters.js';
import {
	resolveParameterValues,
	substituteParameters,
	validateParameterDefinitions,
} from './parameters.js';

// ─── Tanım yardımcıları ───────────────────────────────────────────────────────

function stringParam(name: string, overrides: Partial<WorkflowParameter> = {}): WorkflowParameter {
	return {
		name, type: 'string', required: false, ...overrides,
	};
}

describe('validateParameterDefinitions', () => {
	it('accepts a valid mixed list and returns it typed', () => {
		const input = [
			{name: 'url', type: 'string', required: true},
			{
				name: 'tries', type: 'number', required: false, default: 3,
			},
			{
				name: 'verbose', type: 'boolean', required: false, default: false, description: 'log every step',
			},
		];

		const result = validateParameterDefinitions(input);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.parameters).toHaveLength(3);
			expect(result.parameters[1]?.name).toBe('tries');
		}
	});

	it('rejects non-array input with a single error', () => {
		for (const bad of [undefined, null, {}, 'x']) {
			const result = validateParameterDefinitions(bad);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.errors).toHaveLength(1);
				expect(result.errors[0]?.code).toBe('INVALID_PARAMETERS');
			}
		}
	});

	it('rejects non-object entries', () => {
		const result = validateParameterDefinitions(['nope', 42, null]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(3);
			expect(result.errors[0]?.message).toContain('parameters[0]');
		}
	});

	it('rejects duplicate names, naming both places', () => {
		const result = validateParameterDefinitions([
			{name: 'user', type: 'string', required: true},
			{name: 'user', type: 'string', required: false},
		]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]?.message).toContain('"user"');
			expect(result.errors[0]?.message).toContain('parameters[0]');
			expect(result.errors[0]?.message).toContain('parameters[1]');
		}
	});

	it('rejects names that are not placeholder-safe identifiers', () => {
		for (const name of ['', 'my param', 'a-b', 'a.b', '{{x}}']) {
			const result = validateParameterDefinitions([{name, type: 'string', required: true}]);
			expect(result.ok, `name ${JSON.stringify(name)} should be rejected`).toBe(false);
		}
	});

	it('rejects unknown types', () => {
		const result = validateParameterDefinitions([{name: 'x', type: 'object', required: true}]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('parameters[0].type');
		}
	});

	it('rejects non-boolean required', () => {
		const result = validateParameterDefinitions([{name: 'x', type: 'string', required: 'yes'}]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('parameters[0].required');
		}
	});

	it('rejects required-with-default as a contradiction', () => {
		const result = validateParameterDefinitions([
			{
				name: 'x', type: 'string', required: true, default: 'fallback',
			},
		]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('required');
			expect(result.errors[0]?.message).toContain('default');
		}
	});

	it('rejects defaults that do not match the declared type', () => {
		const result = validateParameterDefinitions([
			{
				name: 'n', type: 'number', required: false, default: '3',
			},
			{
				name: 's', type: 'string', required: false, default: 3,
			},
			{
				name: 'b', type: 'boolean', required: false, default: 'true',
			},
		]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(3);
			expect(result.errors[0]?.message).toContain('default must be a finite number');
		}
	});

	it('rejects non-finite number defaults', () => {
		const result = validateParameterDefinitions([{
			name: 'n', type: 'number', required: false, default: Number.NaN,
		}]);
		expect(result.ok).toBe(false);
	});

	it('rejects unknown fields on a definition', () => {
		const result = validateParameterDefinitions([{
			name: 'x', type: 'string', required: true, typo: 1,
		}]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('"typo"');
		}
	});

	it('rejects non-string descriptions', () => {
		const result = validateParameterDefinitions([{
			name: 'x', type: 'string', required: true, description: 5,
		}]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('parameters[0].description');
		}
	});

	it('collects several problems at once', () => {
		const result = validateParameterDefinitions([
			{name: 'x', type: 'string', required: true},
			{name: 'x', type: 'wat', required: 'no'},
		]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			// duplicate name + bad type + bad required = three errors
			expect(result.errors.length).toBeGreaterThanOrEqual(3);
			expect(result.errors.every((error) => error.code === 'INVALID_PARAMETERS')).toBe(true);
		}
	});
});

// ─── resolveParameterValues ───────────────────────────────────────────────────

describe('resolveParameterValues', () => {
	it('applies defaults for absent optional-with-default parameters', () => {
		const definitions: readonly WorkflowParameter[] = [
			stringParam('plain', {default: 'fallback'}),
			{
				name: 'n', type: 'number', required: false, default: 7,
			},
		];

		const result = resolveParameterValues(definitions, {});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.values.plain).toBe('fallback');
			expect(result.values.n).toBe(7);
		}
	});

	it('lets a supplied value win over the default', () => {
		const definitions = [stringParam('greeting', {default: 'hi'})];
		const result = resolveParameterValues(definitions, {greeting: 'hello'});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.values.greeting).toBe('hello');
		}
	});

	it('reports missing required parameters all at once', () => {
		const definitions = [
			stringParam('a', {required: true}),
			stringParam('b', {required: true}),
			stringParam('c'),
		];

		const result = resolveParameterValues(definitions, {c: 'present'});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]?.message).toContain('"a"');
			expect(result.errors[0]?.message).toContain('"b"');
			expect(result.errors[0]?.code).toBe('INVALID_PARAMETERS');
		}
	});

	it('rejects wrong-typed supplied values without coercion', () => {
		const definitions: readonly WorkflowParameter[] = [
			{name: 'n', type: 'number', required: true},
			{name: 'b', type: 'boolean', required: true},
			{name: 's', type: 'string', required: true},
		];

		const result = resolveParameterValues(definitions, {n: '3', b: 1, s: true});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(3);
			expect(result.errors[0]?.message).toContain('n must be a finite number');
			expect(result.errors[1]?.message).toContain('b must be a boolean');
			expect(result.errors[2]?.message).toContain('s must be a string');
		}
	});

	it('rejects non-finite numbers', () => {
		const definitions: readonly WorkflowParameter[] = [{name: 'n', type: 'number', required: true}];
		const result = resolveParameterValues(definitions, {n: Number.POSITIVE_INFINITY});
		expect(result.ok).toBe(false);
	});

	it('rejects supplied names no definition declares', () => {
		const definitions = [stringParam('name', {required: true})];
		const result = resolveParameterValues(definitions, {name: 'x', nmae: 'typo'});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('"nmae"');
			expect(result.errors[0]?.message).toContain('"name"');
		}
	});

	it('rejects non-object supplied values', () => {
		for (const bad of [null, [], 'name=x', 42]) {
			const result = resolveParameterValues([], bad);
			expect(result.ok, `supplied ${JSON.stringify(bad)} should be rejected`).toBe(false);
		}
	});

	it('resolves an empty parameter surface', () => {
		const result = resolveParameterValues([], {});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.values).toEqual({});
		}
	});
});

// ─── substituteParameters ──────────────────────────────────────────────────────

describe('substituteParameters', () => {
	it('replaces a placeholder inline with surrounding text kept', () => {
		const result = substituteParameters('Hello, {{who}}!', {who: 'world'});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toBe('Hello, world!');
		}
	});

	it('replaces every occurrence and every distinct name in one string', () => {
		const result = substituteParameters('{{a}} and {{a}} and {{b}}', {a: 1, b: 'two'});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toBe('1 and 1 and two');
		}
	});

	it('accepts optional whitespace inside the braces', () => {
		const result = substituteParameters('{{ who }}', {who: 'x'});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toBe('x');
		}
	});

	it('stringifies numbers and booleans deterministically', () => {
		const result = substituteParameters({n: '{{n}}', b: '{{b}}'}, {n: 1.5, b: true});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.n).toBe('1.5');
			expect(result.value.b).toBe('true');
		}
	});

	it('recurses through arrays and nested objects, touching only string values', () => {
		const value = {
			prefix: 'keep',
			list: ['{{x}}', 7, null, {inner: '{{x}}'}],
			deep: {deeper: {text: 'a {{x}} b'}},
		};

		const result = substituteParameters(value, {x: 'done'});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toEqual({
				prefix: 'keep',
				list: ['done', 7, null, {inner: 'done'}],
				deep: {deeper: {text: 'a done b'}},
			});
		}
	});

	it('does not substitute object keys — keys are structural', () => {
		const result = substituteParameters({'{{k}}': 'value'}, {k: 'key'});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toEqual({'{{k}}': 'value'});
		}
	});

	it('keeps the reference of a string without placeholders', () => {
		const text = 'no placeholders here';
		const result = substituteParameters(text, {});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toBe(text);
		}
	});

	it('fails with INVALID_PARAMETERS listing unknown placeholders', () => {
		const result = substituteParameters({text: '{{missing}} and {{gone}}'}, {});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('INVALID_PARAMETERS');
			expect(result.errors[0]?.message).toContain('{{missing}}');
			expect(result.errors[0]?.message).toContain('{{gone}}');
		}
	});

	it('deduplicates repeated unknown placeholders in the message', () => {
		const result = substituteParameters('{{a}} {{a}} {{a}}', {});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('{{a}}');
			expect(result.errors[0]?.message.match(/\{\{a\}\}/gu)).toHaveLength(1);
		}
	});

	it('does not rescan substituted values — no placeholder injection through values', () => {
		const result = substituteParameters('{{outer}}', {outer: '{{inner}}'});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toBe('{{inner}}');
		}
	});

	it('leaves brace text that does not match the placeholder grammar untouched', () => {
		const text = '{{ not a param }} {{1+1}} {{}}';
		const result = substituteParameters(text, {});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toBe(text);
		}
	});

	it('never mutates the input value', () => {
		const value = {list: ['{{x}}'], text: '{{x}}'};
		substituteParameters(value, {x: 'done'});
		expect(value).toEqual({list: ['{{x}}'], text: '{{x}}'});
	});
});
