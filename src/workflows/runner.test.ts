import {describe, expect, it} from 'vitest';
import {workflowError} from './errors.js';
import type {EnvironmentFingerprint} from './fingerprint.js';
import type {WorkflowStep, WorkflowV2} from './format.js';
import {
	DEFAULT_EXPECT_TIMEOUT_MS,
	EXPECT_POLL_INTERVAL_MS,
	isWorkflowRunError,
	isWorkflowRunErrorCode,
	MAX_CALL_DEPTH,
	runWorkflow,
	type WorkflowRunOptions,
	type WorkflowToolCall,
	type WorkflowToolExecutor,
	workflowRunError,
} from './runner.js';

// ─── Sahte yürütücü ve belge yardımcıları ──────────────────────────────────────

/** Kısayol: geçerli bir v1 parmak izi (16 küçük-hex). */
function fingerprint(hash: string): EnvironmentFingerprint {
	return {version: 1, hash};
}

/** Kısayol: geçerli bir v2 belge; overrides isteğe bağlı alanları değiştirir. */
function makeWorkflow(steps: readonly WorkflowStep[], overrides: Partial<WorkflowV2> = {}): WorkflowV2 {
	return {
		schema_version: 2,
		name: 'test-workflow',
		parameters: [],
		steps,
		...overrides,
	};
}

/** Hiçbir şey yapmayan yürütücü; çağrıyı kaydetmek isteyen testler kendi faker'ını yazar. */
const silentExecutor: WorkflowToolExecutor = async () => null;

// ─── Çalışma öncesi kapılar ─────────────────────────────────────────────────────

describe('runWorkflow: pre-run gates', () => {
	it('runs a simple ordered sequence and traces every result', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return {index: calls.length};
		};

		const workflow = makeWorkflow([
			{
				kind: 'tool', ref: 'open', tool: 'computer', action: 'left_click', args: {x: 1},
			},
			{kind: 'tool', ref: 'read', tool: 'clipboard'},
		]);

		const result = await runWorkflow(workflow, {executor});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.trace).toHaveLength(2);
			expect(result.trace[0]).toMatchObject({
				path: 'steps[0]', ref: 'open', kind: 'tool', outcome: 'ok', result: {index: 1},
			});
			expect(result.trace[1]).toMatchObject({
				path: 'steps[1]', ref: 'read', kind: 'tool', outcome: 'ok', result: {index: 2},
			});
		}

		expect(calls.map((call) => call.tool)).toEqual(['computer', 'clipboard']);
	});

	it('passes the full call shape to the executor, target included', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const workflow = makeWorkflow([
			{
				kind: 'tool', ref: 't', tool: 'computer', action: 'left_click', target: {coord: {x: 5, y: 6}},
			},
		]);

		await runWorkflow(workflow, {executor});
		expect(calls[0]).toEqual({
			tool: 'computer', action: 'left_click', args: {}, ref: 't', target: {coord: {x: 5, y: 6}},
		});
	});

	it('throws a TypeError when the executor wiring is missing', async () => {
		const workflow = makeWorkflow([{kind: 'tool', tool: 'computer'}]);
		await expect(runWorkflow(workflow, {} as WorkflowRunOptions)).rejects.toThrow(TypeError);
	});

	it('rejects a workflow document that fails validation, before touching the executor', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const broken = {...makeWorkflow([{kind: 'tool', tool: 'computer'}]), steps: []} as WorkflowV2;

		const result = await runWorkflow(broken, {executor});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('INVALID_WORKFLOW');
			expect(result.errors[0]?.message).toContain('steps');
			expect(result.trace).toEqual([]);
		}

		expect(calls).toEqual([]);
	});

	it('rejects parameter values the definitions do not accept', async () => {
		const workflow = makeWorkflow([{kind: 'tool', tool: 'computer'}], {
			parameters: [{name: 'n', type: 'number', required: true}],
		});

		const badType = await runWorkflow(workflow, {executor: silentExecutor, parameters: {n: 'not a number'}});
		expect(badType.ok).toBe(false);
		if (!badType.ok) {
			expect(badType.errors[0]?.code).toBe('INVALID_PARAMETERS');
			expect(badType.errors[0]?.message).toContain('n must be a finite number');
		}

		const missing = await runWorkflow(workflow, {executor: silentExecutor, parameters: {}});
		expect(missing.ok).toBe(false);
		if (!missing.ok) {
			expect(missing.errors[0]?.message).toContain('"n"');
		}

		const unknown = await runWorkflow(workflow, {executor: silentExecutor, parameters: {n: 1, nmae: 2}});
		expect(unknown.ok).toBe(false);
		if (!unknown.ok) {
			expect(unknown.errors[0]?.message).toContain('"nmae"');
		}
	});

	it('applies declared defaults for absent parameters', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const workflow = makeWorkflow([{
			kind: 'tool', tool: 'computer', action: 'type', args: {text: '{{greeting}}'},
		}], {
			parameters: [{
				name: 'greeting', type: 'string', required: false, default: 'hi',
			}],
		});

		const result = await runWorkflow(workflow, {executor, parameters: {}});
		expect(result.ok).toBe(true);
		expect(calls[0]?.args).toEqual({text: 'hi'});
	});

	it('substitutes {{placeholders}} into tool args at run time', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const workflow = makeWorkflow([{
			kind: 'tool', tool: 'computer', action: 'type', args: {text: 'prefix-{{text}}-suffix', n: 1},
		}], {
			parameters: [{name: 'text', type: 'string', required: true}],
		});

		const result = await runWorkflow(workflow, {executor, parameters: {text: 'hello'}});
		expect(result.ok).toBe(true);
		expect(calls[0]?.args).toEqual({text: 'prefix-hello-suffix', n: 1});
	});

	it('fails at the step that references an unknown placeholder', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const workflow = makeWorkflow([
			{kind: 'tool', ref: 'first', tool: 'computer'},
			{
				kind: 'tool', ref: 'second', tool: 'computer', args: {text: '{{missing}}'},
			},
		]);

		const result = await runWorkflow(workflow, {executor, parameters: {}});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('INVALID_PARAMETERS');
			expect(result.errors[0]?.message).toContain('{{missing}}');
			expect(result.errors[0]?.path).toBe('steps[1]');
			expect(result.errors[0]?.ref).toBe('second');
			// The first step ran and succeeded; the failing step is traced as failed.
			expect(result.trace).toHaveLength(2);
			expect(result.trace[0]?.outcome).toBe('ok');
			expect(result.trace[1]).toMatchObject({kind: 'tool', outcome: 'failed', ref: 'second'});
			expect(result.trace[1]?.detail).toContain('{{missing}}');
		}

		expect(calls).toHaveLength(1);
	});

	it('substitutes {{placeholders}} inside expect conditions before evaluating', async () => {
		const workflow = makeWorkflow([{kind: 'expect', ref: 'e', expect: {source: 'screen', contains: '{{needle}}'}}], {
			parameters: [{name: 'needle', type: 'string', required: true}],
		});
		const seen: string[] = [];

		const result = await runWorkflow(workflow, {
			executor: silentExecutor,
			parameters: {needle: 'Ready'},
			evaluate(expectation) {
				seen.push(expectation.contains ?? '');
				return true;
			},
		});

		expect(result.ok).toBe(true);
		expect(seen).toEqual(['Ready']);
	});
});

// ─── Parmak izi bekçisi ────────────────────────────────────────────────────────

describe('runWorkflow: fingerprint guard', () => {
	it('runs without a guard when the workflow records no fingerprint', async () => {
		const workflow = makeWorkflow([{kind: 'tool', tool: 'computer'}]);
		const result = await runWorkflow(workflow, {executor: silentExecutor});
		expect(result.ok).toBe(true);
	});

	it('runs when the recorded fingerprint matches the current environment', async () => {
		const recorded = fingerprint('aaaaaaaaaaaaaaaa');
		const workflow = makeWorkflow([{kind: 'tool', tool: 'computer'}], {fingerprint: recorded});
		const result = await runWorkflow(workflow, {executor: silentExecutor, fingerprint: recorded});
		expect(result.ok).toBe(true);
	});

	it('fails closed on a fingerprint mismatch', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const workflow = makeWorkflow([{kind: 'tool', tool: 'computer'}], {fingerprint: fingerprint('aaaaaaaaaaaaaaaa')});

		const result = await runWorkflow(workflow, {executor, fingerprint: fingerprint('bbbbbbbbbbbbbbbb')});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('FINGERPRINT_MISMATCH');
			expect(result.errors[0]?.message).toContain('aaaaaaaaaaaaaaaa');
			expect(result.errors[0]?.message).toContain('bbbbbbbbbbbbbbbb');
			expect(result.trace).toEqual([]);
		}

		expect(calls).toEqual([]);
	});

	it('fails closed when the current environment was not captured', async () => {
		const workflow = makeWorkflow([{kind: 'tool', tool: 'computer'}], {fingerprint: fingerprint('aaaaaaaaaaaaaaaa')});
		const result = await runWorkflow(workflow, {executor: silentExecutor});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('FINGERPRINT_MISMATCH');
			expect(result.errors[0]?.message).toContain('not captured');
		}
	});
});

// ─── Araç adımları ─────────────────────────────────────────────────────────────

describe('runWorkflow: tool steps', () => {
	it('fails with STEP_FAILED when the executor rejects', async () => {
		const executor: WorkflowToolExecutor = async () => {
			throw new Error('boom');
		};

		const workflow = makeWorkflow([{
			kind: 'tool', ref: 't', tool: 'computer', action: 'left_click',
		}]);

		const result = await runWorkflow(workflow, {executor});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('STEP_FAILED');
			expect(result.errors[0]?.message).toContain('boom');
			expect(result.errors[0]?.path).toBe('steps[0]');
			expect(result.errors[0]?.ref).toBe('t');
			expect(result.trace[0]).toMatchObject({kind: 'tool', outcome: 'failed', ref: 't'});
			expect(result.trace[0]?.detail).toContain('boom');
		}
	});

	it('stringifies non-Error rejections', async () => {
		const executor: WorkflowToolExecutor = async () => {
			// Deliberately throw a non-Error to verify the runner stringifies it.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw 'kaboom';
		};

		const workflow = makeWorkflow([{kind: 'tool', tool: 'computer'}]);

		const result = await runWorkflow(workflow, {executor});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('STEP_FAILED');
			expect(result.errors[0]?.message).toContain('kaboom');
		}
	});
});

// ─── Bekleme adımları ───────────────────────────────────────────────────────────

describe('runWorkflow: expect steps', () => {
	it('passes without polling when the predicate already holds', async () => {
		const workflow = makeWorkflow([{kind: 'expect', ref: 'e', expect: {source: 'screen', contains: 'Ready'}}]);
		let polls = 0;

		const result = await runWorkflow(workflow, {
			executor: silentExecutor,
			evaluate(expectation, last) {
				polls += 1;
				expect(expectation.source).toBe('screen');
				expect(last).toBeUndefined();
				return true;
			},
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.trace[0]).toMatchObject({kind: 'expect', outcome: 'ok', detail: 'expectation held'});
		}

		expect(polls).toBe(1);
	});

	it('evaluates the predicate over the last tool result', async () => {
		const workflow = makeWorkflow([
			{
				kind: 'tool', ref: 'save', tool: 'computer', action: 'type',
			},
			{kind: 'expect', ref: 'e', expect: {source: 'clipboard_text', contains: 'anything'}},
		]);
		const observed: unknown[] = [];

		const result = await runWorkflow(workflow, {
			executor: async () => 'saved!',
			evaluate(expectation, last) {
				observed.push(last);
				return last === 'saved!';
			},
		});

		expect(result.ok).toBe(true);
		expect(observed).toEqual(['saved!']);
	});

	it('fails with EXPECT_FAILED once the budget expires', async () => {
		const workflow = makeWorkflow([{
			kind: 'expect', ref: 'e', expect: {source: 'screen', contains: 'Saved'}, timeoutMs: 5,
		}]);
		let now = 0;
		let polls = 0;
		const sleeps: number[] = [];

		const result = await runWorkflow(workflow, {
			executor: silentExecutor,
			evaluate() {
				polls += 1;
				return false;
			},
			clock: () => now,
			async sleep(ms) {
				sleeps.push(ms);
				now += 10;
			},
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('EXPECT_FAILED');
			expect(result.errors[0]?.message).toContain('5 ms');
			expect(result.trace[0]?.outcome).toBe('failed');
			expect(result.trace[0]?.detail).toContain('unmet within 5 ms');
		}

		expect(polls).toBe(2);
		expect(sleeps).toEqual([EXPECT_POLL_INTERVAL_MS]);
	});

	it('never loops forever on a frozen clock', async () => {
		const workflow = makeWorkflow([{kind: 'expect', ref: 'e', expect: {source: 'screen', contains: 'Saved'}}]);
		let polls = 0;
		let waits = 0;

		const result = await runWorkflow(workflow, {
			executor: silentExecutor,
			evaluate() {
				polls += 1;
				return false;
			},
			clock: () => 42,
			async sleep() {
				waits += 1;
			},
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('EXPECT_FAILED');
			expect(result.errors[0]?.message).toContain('frozen');
		}

		expect(polls).toBe(Math.ceil(DEFAULT_EXPECT_TIMEOUT_MS / EXPECT_POLL_INTERVAL_MS) + 2);
		// Every failed poll waits once before the next; the poll count bounds the wait count.
		expect(waits).toBe(polls);
	});

	it('fails when no predicate is wired into the run', async () => {
		const workflow = makeWorkflow([{kind: 'expect', ref: 'e', expect: {source: 'screen', contains: 'Saved'}}]);
		const result = await runWorkflow(workflow, {executor: silentExecutor});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('STEP_FAILED');
			expect(result.errors[0]?.message).toContain('options.evaluate');
			expect(result.errors[0]?.ref).toBe('e');
		}
	});
});

// ─── Yeniden deneme adımları ───────────────────────────────────────────────────

describe('runWorkflow: retry steps', () => {
	it('stops on the first successful attempt and records every attempt', async () => {
		const calls: WorkflowToolCall[] = [];
		const sleeps: number[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			if (calls.length === 1) {
				throw new Error('flaky');
			}

			return {attempt: calls.length};
		};

		const workflow = makeWorkflow([{
			kind: 'retry', ref: 'r', max: 3, delayMs: 25,
			step: {
				kind: 'tool', ref: 'inner', tool: 'computer', action: 'left_click',
			},
		}]);

		const result = await runWorkflow(workflow, {
			executor, async sleep(ms) {
				sleeps.push(ms);
			},
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.trace).toHaveLength(3);
			expect(result.trace[0]).toMatchObject({
				kind: 'tool', outcome: 'failed', ref: 'inner', path: 'steps[0].step',
			});
			expect(result.trace[1]).toMatchObject({kind: 'tool', outcome: 'ok', ref: 'inner'});
			expect(result.trace[2]).toMatchObject({kind: 'retry', outcome: 'ok', detail: 'succeeded on attempt 2 of 3'});
		}

		expect(calls).toHaveLength(2);
		expect(sleeps).toEqual([25]);
	});

	it('fails with RETRY_EXHAUSTED when every attempt fails', async () => {
		const calls: WorkflowToolCall[] = [];
		const sleeps: number[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			throw new Error('nope');
		};

		const workflow = makeWorkflow([{
			kind: 'retry', ref: 'r', max: 3, delayMs: 10,
			step: {
				kind: 'tool', ref: 'inner', tool: 'computer', action: 'left_click',
			},
		}]);

		const result = await runWorkflow(workflow, {
			executor, async sleep(ms) {
				sleeps.push(ms);
			},
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('RETRY_EXHAUSTED');
			expect(result.errors[0]?.message).toContain('3 attempt');
			expect(result.errors[0]?.message).toContain('nope');
			expect(result.errors[0]?.path).toBe('steps[0]');
			expect(result.errors).toHaveLength(1);
			expect(result.trace).toHaveLength(4);
			expect(result.trace[3]).toMatchObject({kind: 'retry', outcome: 'failed', ref: 'r'});
			expect(result.trace[3]?.detail).toContain('after 3 attempts');
		}

		expect(calls).toHaveLength(3);
		expect(sleeps).toEqual([10, 10]);
	});

	it('makes exactly one attempt with max 1 and no delay', async () => {
		const calls: WorkflowToolCall[] = [];
		const sleeps: number[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			throw new Error('once');
		};

		const workflow = makeWorkflow([{
			kind: 'retry', ref: 'r', max: 1,
			step: {
				kind: 'tool', ref: 'inner', tool: 'computer', action: 'left_click',
			},
		}]);

		const result = await runWorkflow(workflow, {
			executor, async sleep(ms) {
				sleeps.push(ms);
			},
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('RETRY_EXHAUSTED');
		}

		expect(calls).toHaveLength(1);
		expect(sleeps).toEqual([]);
	});

	it('cancels during the delay instead of attempting again', async () => {
		const controller = new AbortController();
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			throw new Error('first fails');
		};

		const workflow = makeWorkflow([{
			kind: 'retry', ref: 'r', max: 5, delayMs: 50,
			step: {
				kind: 'tool', ref: 'inner', tool: 'computer', action: 'left_click',
			},
		}]);

		const result = await runWorkflow(workflow, {
			executor,
			signal: controller.signal,
			async sleep() {
				controller.abort();
			},
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('CANCELLED');
			// The failed attempt is traced; the retry itself never completed.
			expect(result.trace).toHaveLength(1);
			expect(result.trace[0]).toMatchObject({kind: 'tool', outcome: 'failed'});
		}

		expect(calls).toHaveLength(1);
	});

	it('rejects a nested retry document end to end', async () => {
		const workflow = makeWorkflow([{
			kind: 'retry', max: 2,
			step: {kind: 'retry', max: 2, step: {kind: 'tool', tool: 'computer'}},
		}]);

		const result = await runWorkflow(workflow, {executor: silentExecutor});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('INVALID_WORKFLOW');
			expect(result.errors[0]?.message).toContain('must not wrap another retry');
			expect(result.trace).toEqual([]);
		}
	});
});

// ─── Koşul adımları ────────────────────────────────────────────────────────────

describe('runWorkflow: if steps', () => {
	/** then/else dallarında tek araç adımı taşıyan koşul belgesi. */
	function branchingWorkflow(): WorkflowV2 {
		return makeWorkflow([{
			kind: 'if', ref: 'branch', when: {source: 'screen', contains: '{{needle}}'},
			then: [{
				kind: 'tool', ref: 'yes', tool: 'computer', action: 'type', args: {text: 'a'},
			}],
			else: [{
				kind: 'tool', ref: 'no', tool: 'computer', action: 'type', args: {text: 'b'},
			}],
		}], {parameters: [{name: 'needle', type: 'string', required: true}]});
	}

	it('takes the then branch when the condition holds', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const result = await runWorkflow(branchingWorkflow(), {
			executor,
			parameters: {needle: 'Ready'},
			evaluate: (expectation) => expectation.contains === 'Ready',
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.trace[0]).toMatchObject({kind: 'tool', path: 'steps[0].then[0]', ref: 'yes'});
			expect(result.trace[1]).toMatchObject({kind: 'if', outcome: 'ok'});
			expect(result.trace[1]?.detail).toContain('condition held');
			expect(result.trace[1]?.detail).toContain('then');
		}

		expect(calls.map((call) => call.args)).toEqual([{text: 'a'}]);
	});

	it('takes the else branch when it does not', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const result = await runWorkflow(branchingWorkflow(), {
			executor,
			parameters: {needle: 'Ready'},
			evaluate: () => false,
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.trace[0]).toMatchObject({kind: 'tool', path: 'steps[0].else[0]', ref: 'no'});
			expect(result.trace[1]?.detail).toContain('condition not held');
			expect(result.trace[1]?.detail).toContain('else');
		}

		expect(calls.map((call) => call.args)).toEqual([{text: 'b'}]);
	});

	it('skips silently when the condition fails and there is no else branch', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const workflow = makeWorkflow([{
			kind: 'if', ref: 'branch', when: {source: 'screen', contains: 'Ready'},
			then: [{kind: 'tool', ref: 'yes', tool: 'computer'}],
		}]);

		const result = await runWorkflow(workflow, {executor, evaluate: () => false});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.trace).toHaveLength(1);
			expect(result.trace[0]).toMatchObject({kind: 'if', outcome: 'ok'});
			expect(result.trace[0]?.detail).toContain('no else branch');
		}

		expect(calls).toEqual([]);
	});

	it('propagates a branch failure through the if entry', async () => {
		const executor: WorkflowToolExecutor = async () => {
			throw new Error('inner boom');
		};

		const workflow = makeWorkflow([{
			kind: 'if', ref: 'branch', when: {source: 'screen', contains: 'Ready'},
			then: [{kind: 'tool', ref: 'yes', tool: 'computer'}],
			else: [{kind: 'tool', ref: 'no', tool: 'computer'}],
		}]);

		const result = await runWorkflow(workflow, {executor, evaluate: () => true});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('STEP_FAILED');
			expect(result.errors[0]?.message).toContain('inner boom');
			expect(result.errors[0]?.path).toBe('steps[0].then[0]');
			expect(result.trace[0]).toMatchObject({kind: 'tool', outcome: 'failed'});
			expect(result.trace[1]).toMatchObject({kind: 'if', outcome: 'failed'});
			expect(result.trace[1]?.detail).toContain('then branch failed');
		}
	});
});

// ─── Alt iş akışı çağrıları ─────────────────────────────────────────────────────

describe('runWorkflow: call steps', () => {
	it('runs a named sub-workflow with prefixed trace paths', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const helper = makeWorkflow([{
			kind: 'tool', ref: 'sub', tool: 'clipboard', action: 'read',
		}]);
		const workflow = makeWorkflow([{kind: 'call', ref: 'c', workflow: 'helper'}]);

		const result = await runWorkflow(workflow, {executor, workflows: new Map([['helper', helper]])});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.trace[0]).toMatchObject({
				kind: 'tool', path: 'steps[0] > steps[0]', ref: 'sub', outcome: 'ok',
			});
			expect(result.trace[1]).toMatchObject({kind: 'call', path: 'steps[0]', outcome: 'ok'});
			expect(result.trace[1]?.detail).toContain('helper');
		}

		expect(calls.map((call) => call.tool)).toEqual(['clipboard']);
	});

	it('forwards substituted call args as the sub-workflow parameters', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const helper = makeWorkflow([{
			kind: 'tool', ref: 'echo', tool: 'computer', action: 'type', args: {text: '{{x}}'},
		}], {
			parameters: [{name: 'x', type: 'string', required: true}],
		});
		const workflows = new Map([['helper', helper]]);

		const literal = await runWorkflow(
			makeWorkflow([{
				kind: 'call', ref: 'c', workflow: 'helper', args: {x: 'one'},
			}]),
			{executor, workflows},
		);
		expect(literal.ok).toBe(true);
		expect(calls[0]?.args).toEqual({text: 'one'});

		// The call args themselves may reference the CALLER's parameters.
		const parameterised = await runWorkflow(
			makeWorkflow([{
				kind: 'call', ref: 'c2', workflow: 'helper', args: {x: '{{who}}'},
			}], {
				parameters: [{name: 'who', type: 'string', required: true}],
			}),
			{executor, workflows, parameters: {who: 'me'}},
		);
		expect(parameterised.ok).toBe(true);
		expect(calls[1]?.args).toEqual({text: 'me'});
	});

	it('fails with WORKFLOW_NOT_FOUND for an unknown name or a missing map', async () => {
		const workflow = makeWorkflow([{kind: 'call', ref: 'c', workflow: 'ghost'}]);

		const withMap = await runWorkflow(workflow, {
			executor: silentExecutor,
			workflows: new Map([['helper', makeWorkflow([{kind: 'tool', tool: 'computer'}])]]),
		});
		expect(withMap.ok).toBe(false);
		if (!withMap.ok) {
			expect(withMap.errors[0]?.code).toBe('WORKFLOW_NOT_FOUND');
			expect(withMap.errors[0]?.message).toContain('"ghost"');
			expect(withMap.trace[0]?.outcome).toBe('failed');
		}

		const withoutMap = await runWorkflow(workflow, {executor: silentExecutor});
		expect(withoutMap.ok).toBe(false);
		if (!withoutMap.ok) {
			expect(withoutMap.errors[0]?.code).toBe('WORKFLOW_NOT_FOUND');
		}
	});

	it('stops self-recursion at the call depth cap', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const loop = makeWorkflow([{kind: 'call', ref: 'again', workflow: 'loop'}]);

		const result = await runWorkflow(loop, {executor, workflows: new Map([['loop', loop]])});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('CALL_DEPTH_EXCEEDED');
			expect(result.errors[0]?.message).toContain(`${MAX_CALL_DEPTH}`);
			expect(result.trace).toHaveLength(MAX_CALL_DEPTH + 1);
			expect(result.trace.every((entry) => entry.kind === 'call' && entry.outcome === 'failed')).toBe(true);
		}

		expect(calls).toEqual([]);
	});

	it('attributes a sub-run parameter failure to the call step', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const helper = makeWorkflow([{kind: 'tool', tool: 'computer'}], {
			parameters: [{name: 'x', type: 'string', required: true}],
		});
		const workflow = makeWorkflow([{
			kind: 'call', ref: 'c', workflow: 'helper', args: {},
		}]);

		const result = await runWorkflow(workflow, {executor, workflows: new Map([['helper', helper]])});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('INVALID_PARAMETERS');
			expect(result.errors[0]?.message).toContain('"x"');
			expect(result.errors[0]?.path).toBe('steps[0]');
			expect(result.trace[0]).toMatchObject({kind: 'call', outcome: 'failed'});
		}

		expect(calls).toEqual([]);
	});
});

// ─── İptal ──────────────────────────────────────────────────────────────────────

describe('runWorkflow: cancellation', () => {
	it('never starts on an already-aborted signal', async () => {
		const calls: WorkflowToolCall[] = [];
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			return null;
		};

		const controller = new AbortController();
		controller.abort();
		const workflow = makeWorkflow([{kind: 'tool', ref: 'a', tool: 'computer'}]);

		const result = await runWorkflow(workflow, {executor, signal: controller.signal});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('CANCELLED');
			expect(result.errors[0]?.message).toContain('steps[0]');
			expect(result.trace).toEqual([]);
		}

		expect(calls).toEqual([]);
	});

	it('stops between steps when the signal fires mid-run', async () => {
		const calls: WorkflowToolCall[] = [];
		const controller = new AbortController();
		const executor: WorkflowToolExecutor = async (call) => {
			calls.push(call);
			controller.abort();
			return null;
		};

		const workflow = makeWorkflow([
			{kind: 'tool', ref: 'a', tool: 'computer'},
			{kind: 'tool', ref: 'b', tool: 'computer'},
		]);

		const result = await runWorkflow(workflow, {executor, signal: controller.signal});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('CANCELLED');
			expect(result.errors[0]?.message).toContain('steps[1]');
			expect(result.trace).toHaveLength(1);
			expect(result.trace[0]?.ref).toBe('a');
		}

		expect(calls).toHaveLength(1);
	});

	it('classifies an executor rejection as cancellation when the signal fired mid-flight', async () => {
		const controller = new AbortController();
		const executor: WorkflowToolExecutor = async () => {
			controller.abort();
			throw new Error('cut short');
		};

		const workflow = makeWorkflow([{kind: 'tool', ref: 'a', tool: 'computer'}]);

		const result = await runWorkflow(workflow, {executor, signal: controller.signal});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.code).toBe('CANCELLED');
			expect(result.errors[0]?.message).toContain('while step');
			expect(result.trace).toEqual([]);
		}
	});
});

// ─── Hata biçimi ────────────────────────────────────────────────────────────────

describe('workflow run errors', () => {
	it('builds frozen errors the guards re-recognise', () => {
		const error = workflowRunError('STEP_FAILED', 'boom', {path: 'steps[0]', ref: 't'});
		expect(isWorkflowRunError(error)).toBe(true);
		expect(isWorkflowRunErrorCode(error.code)).toBe(true);
		expect(Object.isFrozen(error)).toBe(true);
		expect(error.path).toBe('steps[0]');
		expect(error.ref).toBe('t');
		expect('hint' in error).toBe(false);
	});

	it('keeps absent extras absent', () => {
		const error = workflowRunError('CANCELLED', 'stopped');
		expect('path' in error).toBe(false);
		expect('ref' in error).toBe(false);
	});

	it('accepts the shared workflow errors as run errors', () => {
		expect(isWorkflowRunError(workflowError('INVALID_WORKFLOW', 'bad document'))).toBe(true);
		// The whole shared family is inherited: pre-run failures pass minted
		// workflow errors through verbatim, codes included.
		expect(isWorkflowRunError(workflowError('MIGRATION_FAILED', 'bad macro'))).toBe(true);
	});

	it('rejects junk', () => {
		expect(isWorkflowRunError(null)).toBe(false);
		expect(isWorkflowRunError('CANCELLED')).toBe(false);
		expect(isWorkflowRunError({code: 'MAYBE', message: 'x'})).toBe(false);
		expect(isWorkflowRunError({code: 'STEP_FAILED'})).toBe(false);
		expect(isWorkflowRunErrorCode('MAYBE')).toBe(false);
	});
});
