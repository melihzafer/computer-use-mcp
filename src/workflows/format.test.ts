import {describe, expect, it} from 'vitest';
import type {JsonObject, JsonValue} from '../core/types.js';
import {environmentFingerprint} from './fingerprint.js';
import {
	MAX_EXPECT_TIMEOUT_MS,
	MAX_RETRY_ATTEMPTS,
	MAX_STEP_DEPTH,
	MAX_WORKFLOW_STEPS,
	validateWorkflow,
} from './format.js';

// ─── Test fabrikaları ──────────────────────────────────────────────────────────

/** Geçerli bir minimal workflow: tek tool adımı, parametresiz. */
function validWorkflow(): JsonObject {
	return {
		schema_version: 2,
		name: 'open-notepad',
		parameters: [],
		steps: [
			{
				kind: 'tool', tool: 'computer', action: 'left_click', args: {coordinate: [10, 20]},
			},
		],
	};
}

/** Beş adım türünü de kapsayan, geçerli bir workflow. */
function kitchenSinkWorkflow(): JsonObject {
	return {
		schema_version: 2,
		name: 'kitchen-sink',
		description: 'one of every step kind',
		parameters: [
			{name: 'who', type: 'string', required: true},
			{
				name: 'tries', type: 'number', required: false, default: 2,
			},
		],
		steps: [
			{
				kind: 'tool',
				ref: 'click-save',
				tool: 'computer',
				action: 'left_click',
				args: {text: 'hello {{who}}'},
				target: {uia: {ref: 'e12'}, coord: {x: 3, y: 4}},
			},
			{
				kind: 'expect', ref: 'see-it', expect: {source: 'screen', contains: 'Saved'}, timeoutMs: 5_000,
			},
			{
				kind: 'retry',
				ref: 'retry-click',
				step: {kind: 'tool', tool: 'computer', action: 'left_click'},
				max: 3,
				delayMs: 250,
			},
			{
				kind: 'if',
				ref: 'branch',
				when: {source: 'window_title', not_contains: 'Error'},
				then: [{kind: 'call', workflow: 'finish-up', args: {who: '{{who}}'}}],
				else: [{kind: 'tool', tool: 'notify', action: 'alert'}],
			},
		],
	};
}

/** `depth` kadar iç içe if/retry zinciriyle derin bir workflow üretir. */
function nestedWorkflow(depth: number): JsonObject {
	let step: JsonValue = {kind: 'tool', tool: 'computer', action: 'screenshot'};
	for (let level = 0; level < depth; level++) {
		// Use `if` (not `retry`): a retry wrapping a retry is itself invalid,
		// so retries cannot isolate the depth cap. `if` nests legally.
		step = {kind: 'if', when: {source: 'screen', contains: 'x'}, then: [step]};
	}

	return {
		schema_version: 2,
		name: 'deep',
		parameters: [],
		steps: [step],
	};
}

/** İlk hatayı bulur; hata mesajlarını tek string'de birleştirir. */
function failureMessages(input: unknown): string {
	const result = validateWorkflow(input);
	expect(result.ok).toBe(false);
	if (result.ok) {
		throw new Error('expected a validation failure');
	}

	return result.errors.map((error) => error.message).join('\n');
}

describe('validateWorkflow — happy paths', () => {
	it('accepts a minimal valid workflow and returns it typed', () => {
		const input = validWorkflow();
		const result = validateWorkflow(input);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.workflow.schema_version).toBe(2);
			expect(result.workflow.name).toBe('open-notepad');
			expect(result.workflow.steps[0]?.kind).toBe('tool');
		}
	});

	it('accepts one of every step kind with valid shapes', () => {
		const result = validateWorkflow(kitchenSinkWorkflow());
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.workflow.steps).toHaveLength(4);
			expect(result.workflow.parameters).toHaveLength(2);
		}
	});

	it('accepts a workflow with a captured fingerprint', () => {
		const input = {
			...validWorkflow(),
			fingerprint: environmentFingerprint({
				displays: [{
					id: 0, x: 0, y: 0, width: 1920, height: 1080,
				}],
			}),
		};

		expect(validateWorkflow(input).ok).toBe(true);
	});

	it('accepts absence of the optional fields', () => {
		const result = validateWorkflow(validWorkflow());
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect('description' in result.workflow).toBe(false);
			expect('fingerprint' in result.workflow).toBe(false);
		}
	});
});

describe('validateWorkflow — document shape', () => {
	it('rejects non-object top-level input', () => {
		for (const bad of [null, [], 'workflow', 42]) {
			const result = validateWorkflow(bad);
			expect(result.ok, `input ${JSON.stringify(bad)} should fail`).toBe(false);
		}
	});

	it('rejects unknown top-level fields', () => {
		const messages = failureMessages({...validWorkflow(), stepts: []});
		expect(messages).toContain('"stepts"');
		expect(messages).toContain('schema_version, name, description, parameters, fingerprint, steps');
	});

	it('rejects a wrong schema_version', () => {
		expect(validateWorkflow({...validWorkflow(), schema_version: 1}).ok).toBe(false);
		expect(validateWorkflow({...validWorkflow(), schema_version: '2'}).ok).toBe(false);
		const missing = {...validWorkflow()} as Record<string, unknown>;
		delete missing.schema_version;
		expect(validateWorkflow(missing).ok).toBe(false);
	});

	it('rejects a missing, empty or non-string name', () => {
		const missing = {...validWorkflow()} as Record<string, unknown>;
		delete missing.name;
		expect(failureMessages(missing)).toContain('name');

		expect(failureMessages({...validWorkflow(), name: ''})).toContain('name');
		expect(failureMessages({...validWorkflow(), name: 7})).toContain('name');
	});

	it('rejects a non-string description', () => {
		expect(failureMessages({...validWorkflow(), description: 7})).toContain('description');
	});

	it('rejects a malformed fingerprint', () => {
		expect(failureMessages({...validWorkflow(), fingerprint: {version: 1}})).toContain('fingerprint');
		expect(failureMessages({...validWorkflow(), fingerprint: {version: 1, hash: 'zzz'}})).toContain('fingerprint');
	});

	it('rejects missing parameters — an empty list must be explicit', () => {
		const missing = {...validWorkflow()} as Record<string, unknown>;
		delete missing.parameters;
		expect(failureMessages(missing)).toContain('parameters');
	});

	it('reports parameter problems with the INVALID_PARAMETERS code', () => {
		const result = validateWorkflow({
			...validWorkflow(),
			parameters: [{
				name: 'x', type: 'string', required: true, default: 'oops',
			}],
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors.some((error) => error.code === 'INVALID_PARAMETERS')).toBe(true);
		}
	});

	it('rejects missing, non-array or empty steps', () => {
		const missing = {...validWorkflow()} as Record<string, unknown>;
		delete missing.steps;
		expect(failureMessages(missing)).toContain('steps');

		expect(failureMessages({...validWorkflow(), steps: 'nope'})).toContain('steps');
		expect(failureMessages({...validWorkflow(), steps: []})).toContain('steps');
	});
});

describe('validateWorkflow — steps', () => {
	it('rejects an unknown step kind', () => {
		const messages = failureMessages({...validWorkflow(), steps: [{kind: 'magic'}]});
		expect(messages).toContain('unknown step kind');
		expect(messages).toContain('tool, expect, retry, if, call');
	});

	it('rejects a non-object step', () => {
		expect(failureMessages({...validWorkflow(), steps: ['nope']})).toContain('steps[0]: a step must be an object');
	});

	it('rejects unknown fields on each step kind', () => {
		for (const step of [
			{kind: 'tool', tool: 'computer', oops: 1},
			{kind: 'expect', expect: {source: 'screen', contains: 'x'}, oops: 1},
			{
				kind: 'retry', step: {kind: 'tool', tool: 'computer'}, max: 2, oops: 1,
			},
			{
				kind: 'if', when: {source: 'screen', contains: 'x'}, then: [{kind: 'tool', tool: 'computer'}], oops: 1,
			},
			{kind: 'call', workflow: 'other', oops: 1},
		]) {
			const messages = failureMessages({...validWorkflow(), steps: [step]});
			expect(messages, JSON.stringify(step)).toContain('"oops"');
		}
	});

	it('rejects an empty or non-string step ref', () => {
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'tool', ref: '', tool: 'computer'}]})).toContain('.ref');
	});

	it('rejects duplicate refs, naming both paths', () => {
		const messages = failureMessages({
			...validWorkflow(),
			steps: [
				{kind: 'tool', ref: 'same', tool: 'computer'},
				{kind: 'tool', ref: 'same', tool: 'computer'},
			],
		});

		expect(messages).toContain('Duplicate step ref "same"');
		expect(messages).toContain('steps[0]');
		expect(messages).toContain('steps[1]');
	});

	it('rejects a duplicate ref across nesting levels', () => {
		const messages = failureMessages({
			...validWorkflow(),
			steps: [
				{kind: 'tool', ref: 'twin', tool: 'computer'},
				{kind: 'retry', step: {kind: 'tool', ref: 'twin', tool: 'computer'}, max: 2},
			],
		});

		expect(messages).toContain('Duplicate step ref "twin"');
		expect(messages).toContain('steps[0]');
		expect(messages).toContain('steps[1].step');
	});

	it('tool: rejects a missing/empty tool name and bad args/target', () => {
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'tool'}]})).toContain('.tool');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'tool', tool: '  '}]})).toContain('.tool');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'tool', tool: 'x', action: ''}]})).toContain('.action');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'tool', tool: 'x', args: []}]})).toContain('.args');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'tool', tool: 'x', target: 'nope'}]})).toContain('.target');
	});

	it('tool target: rejects unknown rungs, unusable rungs and an empty target', () => {
		const base = {kind: 'tool', tool: 'computer'} as const;

		const unknownRung = failureMessages({...validWorkflow(), steps: [{...base, target: {uiaa: {ref: 'e1'}}}]});
		expect(unknownRung).toContain('"uiaa"');

		const unusableRung = failureMessages({...validWorkflow(), steps: [{...base, target: {uia: {ref: ''}}}]});
		expect(unusableRung).toContain('uia.ref');

		const emptyTarget = failureMessages({...validWorkflow(), steps: [{...base, target: {}}]});
		expect(emptyTarget).toContain('at least one usable rung');

		const noUsable = failureMessages({...validWorkflow(), steps: [{...base, target: {uia: {ref: ''}, cdp: {}}}]});
		expect(noUsable).toContain('at least one usable rung');
	});

	it('expect: rejects a missing expectation, bad source, no predicates and bad timeout', () => {
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'expect'}]})).toContain('.expect');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'expect', expect: {source: 'vibes'}}]})).toContain('.source');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'expect', expect: {source: 'screen'}}]})).toContain('contains and/or not_contains');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'expect', expect: {source: 'screen', contains: ''}}]})).toContain('.contains');

		for (const timeoutMs of [0, -1, 1.5, MAX_EXPECT_TIMEOUT_MS + 1]) {
			const messages = failureMessages({
				...validWorkflow(), steps: [
					{kind: 'expect', expect: {source: 'screen', contains: 'x'}, timeoutMs},
				],
			});

			expect(messages, `timeoutMs ${timeoutMs} should fail`).toContain('.timeoutMs');
		}
	});

	it('retry: rejects max out of range, non-integer, a missing wrapped step and a bad delay', () => {
		const wrapped = {kind: 'tool', tool: 'computer'} as const;
		for (const max of [0, -1, MAX_RETRY_ATTEMPTS + 1, 1.5, '3']) {
			const messages = failureMessages({...validWorkflow(), steps: [{kind: 'retry', step: wrapped, max}]});
			expect(messages, `max ${JSON.stringify(max)} should fail`).toContain('.max');
		}

		expect(failureMessages({...validWorkflow(), steps: [{kind: 'retry', max: 2}]})).toContain('.step');
		expect(failureMessages({
			...validWorkflow(), steps: [{
				kind: 'retry', step: wrapped, max: 2, delayMs: -5,
			}],
		})).toContain('.delayMs');
	});

	it('retry: rejects a retry wrapping another retry', () => {
		const messages = failureMessages({
			...validWorkflow(), steps: [
				{kind: 'retry', step: {kind: 'retry', step: {kind: 'tool', tool: 'computer'}, max: 2}, max: 2},
			],
		});

		expect(messages).toContain('must not wrap another retry');
	});

	it('retry: accepts wrapping an if or an expect', () => {
		const result = validateWorkflow({
			...validWorkflow(), steps: [
				{kind: 'retry', step: {kind: 'expect', expect: {source: 'screen', contains: 'x'}}, max: 2},
			],
		});

		expect(result.ok).toBe(true);
	});

	it('if: rejects a bad condition, an empty then and an empty else', () => {
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'if', when: 'x', then: []}]})).toContain('.when');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'if', when: {source: 'screen', contains: 'x'}, then: []}]})).toContain('.then');
		expect(failureMessages({
			...validWorkflow(), steps: [
				{
					kind: 'if', when: {source: 'screen', contains: 'x'}, then: [{kind: 'tool', tool: 'computer'}], else: [],
				},
			],
		})).toContain('.else');
	});

	it('if: validates nested steps with paths', () => {
		const messages = failureMessages({
			...validWorkflow(), steps: [
				{kind: 'if', when: {source: 'screen', contains: 'x'}, then: [{kind: 'tool', tool: ''}]},
			],
		});

		expect(messages).toContain('steps[0].then[0].tool');
	});

	it('call: rejects an empty workflow name and bad args', () => {
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'call', workflow: ''}]})).toContain('.workflow');
		expect(failureMessages({...validWorkflow(), steps: [{kind: 'call', workflow: 'x', args: 'nope'}]})).toContain('.args');
	});
});

describe('validateWorkflow — structural limits', () => {
	it('rejects a workflow with more than the step cap, counted recursively', () => {
		const steps = Array.from({length: MAX_WORKFLOW_STEPS + 1}, () => ({kind: 'tool', tool: 'computer'}));
		const messages = failureMessages({...validWorkflow(), steps});
		expect(messages).toContain(`exceeds ${MAX_WORKFLOW_STEPS} steps`);
	});

	it('counts nested steps toward the cap', () => {
		const inner = Array.from({length: 10}, () => ({kind: 'tool', tool: 'computer'}));
		const steps = Array.from({length: MAX_WORKFLOW_STEPS - 5}, () => ({
			kind: 'if',
			when: {source: 'screen', contains: 'x'},
			then: inner,
		}));

		const result = validateWorkflow({...validWorkflow(), steps});
		expect(result.ok).toBe(false);
	});

	it('rejects nesting deeper than the depth cap and accepts the cap itself', () => {
		expect(validateWorkflow(nestedWorkflow(MAX_STEP_DEPTH - 1)).ok).toBe(true);
		const messages = failureMessages(nestedWorkflow(MAX_STEP_DEPTH));
		expect(messages).toContain(`nested deeper than ${MAX_STEP_DEPTH}`);
	});

	it('summarises issues beyond the reporting cap instead of listing them all', () => {
		// 25 adım: her biri iki hata (eksik tool + bilinmeyen oops) üretir.
		const steps = Array.from({length: 25}, () => ({kind: 'tool', oops: 1}));
		const result = validateWorkflow({...validWorkflow(), steps});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(21);
			expect(result.errors.at(-1)?.message).toContain('more issue(s)');
		}
	});
});
