import {describe, expect, it} from 'vitest';
import {environmentFingerprint} from './fingerprint.js';
import {MAX_WORKFLOW_STEPS, validateWorkflow} from './format.js';
import {migrateWorkflowV1} from './migrate.js';

// ─── Test fabrikaları ──────────────────────────────────────────────────────────

/** Kayıt dizisinden üretilmiş tipik bir v1 makro. */
function validV1(): Record<string, unknown> {
	return {
		name: 'open-browser',
		created_at: '2026-11-01T09:30:00.000Z',
		description: 'launch and click',
		actions: [
			{action: 'left_click', coordinate: [10, 20]},
			{action: 'type', text: 'hello'},
			{action: 'key', text: 'Return'},
		],
	};
}

/** Hata durumunda mesajları tek string'de birleştirir. */
function failureMessages(input: unknown): string {
	const result = migrateWorkflowV1(input);
	expect(result.ok).toBe(false);
	if (result.ok) {
		throw new Error('expected a migration failure');
	}

	return result.errors.map((error) => error.message).join('\n');
}

describe('migrateWorkflowV1 — happy path', () => {
	it('maps every action to a tool step on the computer tool', () => {
		const result = migrateWorkflowV1(validV1());
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.workflow.schema_version).toBe(2);
			expect(result.workflow.name).toBe('open-browser');
			expect(result.workflow.parameters).toEqual([]);
			expect(result.workflow.steps).toEqual([
				{
					kind: 'tool', tool: 'computer', action: 'left_click', args: {coordinate: [10, 20]},
				},
				{
					kind: 'tool', tool: 'computer', action: 'type', args: {text: 'hello'},
				},
				{
					kind: 'tool', tool: 'computer', action: 'key', args: {text: 'Return'},
				},
			]);
		}
	});

	it('carries every v1 action field into args, present fields only', () => {
		const v1 = {
			name: 'full',
			created_at: '2026-11-01T09:30:00.000Z',
			actions: [{
				action: 'drag',
				coordinate: [1, 2],
				start_coordinate: [3, 4],
				text: 'x',
				duration: 0.5,
				region: [0, 0, 100, 50],
				display: 1,
			}],
		};

		const result = migrateWorkflowV1(v1);
		expect(result.ok).toBe(true);
		if (result.ok) {
			const step = result.workflow.steps[0];
			expect(step).toEqual({
				kind: 'tool',
				tool: 'computer',
				action: 'drag',
				args: {
					coordinate: [1, 2],
					start_coordinate: [3, 4],
					text: 'x',
					duration: 0.5,
					region: [0, 0, 100, 50],
					display: 1,
				},
			});
		}
	});

	it('gives an action without extras an empty args object', () => {
		const result = migrateWorkflowV1({
			name: 'bare',
			created_at: '2026-11-01T09:30:00.000Z',
			actions: [{action: 'screenshot'}],
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.workflow.steps[0]).toEqual({
				kind: 'tool', tool: 'computer', action: 'screenshot', args: {},
			});
		}
	});

	it('preserves the description and drops nothing else the v2 format has a field for', () => {
		const result = migrateWorkflowV1(validV1());
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.workflow.description).toBe('launch and click');
			// v1 created_at has no v2 field; the v1 file itself is never touched.
			expect('created_at' in result.workflow).toBe(false);
		}
	});

	it('omits description and fingerprint keys entirely when absent', () => {
		const v1 = {
			name: 'bare',
			created_at: '2026-11-01T09:30:00.000Z',
			actions: [{action: 'screenshot'}],
		};

		const result = migrateWorkflowV1(v1);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect('description' in result.workflow).toBe(false);
			expect('fingerprint' in result.workflow).toBe(false);
		}
	});

	it('attaches the caller-injected fingerprint; a pure migration cannot capture one itself', () => {
		const fingerprint = environmentFingerprint({
			displays: [{
				id: 0, x: 0, y: 0, width: 1920, height: 1080,
			}],
		});
		const result = migrateWorkflowV1(validV1(), {fingerprint});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.workflow.fingerprint).toEqual(fingerprint);
		}
	});

	it('returns an output that passes validateWorkflow unchanged', () => {
		const result = migrateWorkflowV1(validV1());
		expect(result.ok).toBe(true);
		if (result.ok) {
			const validated = validateWorkflow(result.workflow);
			expect(validated.ok).toBe(true);
		}
	});
});

describe('migrateWorkflowV1 — invalid v1 documents', () => {
	it('rejects non-object input', () => {
		for (const bad of [null, [], 'macro', 42]) {
			const result = migrateWorkflowV1(bad);
			expect(result.ok, `input ${JSON.stringify(bad)} should fail`).toBe(false);
		}
	});

	it('reports every failure with the MIGRATION_FAILED code', () => {
		const result = migrateWorkflowV1({name: 1, created_at: 'nope', actions: []});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors.length).toBeGreaterThan(0);
			expect(result.errors.every((error) => error.code === 'MIGRATION_FAILED')).toBe(true);
		}
	});

	it('rejects a missing, empty or non-string name', () => {
		const missing = {...validV1()} as Record<string, unknown>;
		delete missing.name;
		expect(failureMessages(missing)).toContain('name');

		expect(failureMessages({...validV1(), name: ''})).toContain('name');
	});

	it('rejects a missing or non-ISO created_at', () => {
		const missing = {...validV1()} as Record<string, unknown>;
		delete missing.created_at;
		expect(failureMessages(missing)).toContain('created_at');

		expect(failureMessages({...validV1(), created_at: 'not a date'})).toContain('created_at');
	});

	it('rejects a non-string description', () => {
		expect(failureMessages({...validV1(), description: 7})).toContain('description');
	});

	it('rejects missing, non-array or empty actions', () => {
		const missing = {...validV1()} as Record<string, unknown>;
		delete missing.actions;
		expect(failureMessages(missing)).toContain('actions');

		expect(failureMessages({...validV1(), actions: 'x'})).toContain('actions');
		expect(failureMessages({...validV1(), actions: []})).toContain('actions');
	});

	it('rejects a non-object action and an action without a name', () => {
		const messages = failureMessages({...validV1(), actions: ['nope']});
		expect(messages).toContain('actions[0]: a v1 action must be an object');

		const nameless = failureMessages({...validV1(), actions: [{coordinate: [1, 2]}]});
		expect(nameless).toContain('actions[0].action');
	});

	it('rejects unknown top-level v1 fields, with a v2 hint when schema_version is present', () => {
		const messages = failureMessages({...validV1(), extra: 1});
		expect(messages).toContain('"extra"');

		const v2ish = migrateWorkflowV1({...validV1(), schema_version: 2});
		expect(v2ish.ok).toBe(false);
		if (!v2ish.ok) {
			expect(v2ish.errors[0]?.message).toContain('"schema_version"');
			expect(v2ish.errors[0]?.hint).toContain('v2 workflow');
		}
	});

	it('rejects unknown action fields', () => {
		const messages = failureMessages({...validV1(), actions: [{action: 'type', txt: 'oops'}]});
		expect(messages).toContain('"txt"');
	});

	it('rejects malformed action fields', () => {
		expect(failureMessages({...validV1(), actions: [{action: 'x', coordinate: [1]}]})).toContain('actions[0].coordinate');
		expect(failureMessages({...validV1(), actions: [{action: 'x', coordinate: [1, 'a']}]})).toContain('actions[0].coordinate');
		expect(failureMessages({...validV1(), actions: [{action: 'x', start_coordinate: [1]}]})).toContain('actions[0].start_coordinate');
		expect(failureMessages({...validV1(), actions: [{action: 'x', region: [0, 0, 1]}]})).toContain('actions[0].region');
		expect(failureMessages({...validV1(), actions: [{action: 'x', text: 7}]})).toContain('actions[0].text');
		expect(failureMessages({...validV1(), actions: [{action: 'x', duration: -1}]})).toContain('actions[0].duration');
		expect(failureMessages({...validV1(), actions: [{action: 'x', display: 1.5}]})).toContain('actions[0].display');
		expect(failureMessages({...validV1(), actions: [{action: 'x', display: -1}]})).toContain('actions[0].display');
	});

	it('still migrates the valid actions report only the bad ones as errors', () => {
		const result = migrateWorkflowV1({
			...validV1(),
			actions: [{action: 'type', text: 'ok'}, {action: 'x', coordinate: 'bad'}],
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]?.message).toContain('actions[1].coordinate');
		}
	});

	it('checks action names only when the caller injects the known set', () => {
		const v1 = {
			name: 'odd',
			created_at: '2026-11-01T09:30:00.000Z',
			actions: [{action: 'definitely_not_an_action'}],
		};

		expect(migrateWorkflowV1(v1).ok).toBe(true);

		const withSet = migrateWorkflowV1(v1, {validActions: new Set(['left_click', 'type'])});
		expect(withSet.ok).toBe(false);
		if (!withSet.ok) {
			expect(withSet.errors[0]?.message).toContain('definitely_not_an_action');
		}

		const withSetContaining = migrateWorkflowV1(v1, {validActions: new Set(['definitely_not_an_action'])});
		expect(withSetContaining.ok).toBe(true);
	});

	it('enforces the v2 step cap through the final validation gate', () => {
		const actions = Array.from({length: MAX_WORKFLOW_STEPS + 1}, () => ({action: 'screenshot'}));
		const result = migrateWorkflowV1({
			name: 'huge',
			created_at: '2026-11-01T09:30:00.000Z',
			actions,
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain(`exceeds ${MAX_WORKFLOW_STEPS} steps`);
		}
	});
});
