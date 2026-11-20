/**
 * Unit tests for the workflows-v2 tool adapter (M8.1 / WS8.1).
 *
 * Everything runs against a fake executor and per-test temp store
 * directories — no GUI, no native modules, no real home directory, no real
 * clocks. The pins cover, per tool:
 *
 * - workflow_run: a saved run with its trace, an inline run, parameter
 *   substitution through the injected executor, the fail-closed
 *   fingerprint guard (mismatch → FINGERPRINT_MISMATCH data, never a
 *   throw), allow_fingerprint_mismatch skipping the guard, a matching
 *   fingerprint confirming, WORKFLOW_NOT_FOUND / INVALID_WORKFLOW for
 *   store problems, and INVALID_INPUT for ambiguous or hostile input;
 * - workflow_list: empty store without side effects, summaries with
 *   parameters and recursive step counts, archive/dotfile/non-json
 *   skipping, per-file invalid reporting, store-relative subdir scoping,
 *   and never-throws data answers for escaping/UNC/ADS dir inputs;
 * - workflow_save: validation-before-write, the atomic write, archive
 *   instead of delete (with collision-proof archives), the one-identity
 *   name rule, and hard traversal/UNC/ADS rejection;
 * - workflow_migrate: inline and by-name migration with fingerprint and
 *   action-set injection, no writes, already-v2 refusal, missing macro
 *   answers, and the save round-trip;
 * - the registration seam.
 */
import {
	describe, expect, it, beforeEach, afterEach,
} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {isToolError} from '../core/errors.js';
import type {EnvironmentFingerprint} from '../workflows/fingerprint.js';
import type {WorkflowToolCall, WorkflowToolExecutor} from '../workflows/runner.js';
import {
	runWorkflowList,
	runWorkflowMigrate,
	runWorkflowRun,
	runWorkflowSave,
	registerWorkflowTools,
	type WorkflowListToolResult,
	type WorkflowMigrateToolResult,
	type WorkflowRunToolResult,
	type WorkflowSaveToolResult,
	type WorkflowToolDeps,
} from './workflow.js';

// ─── Temp stores ───────────────────────────────────────────────────────────────

/** Prefer the approved scratch root; fall back to the OS temp dir (CI/Linux). */
const scratchRoot: string = existsSync('D:\\dev\\Temp\\opencode') ? 'D:\\dev\\Temp\\opencode' : tmpdir();

/** The workflow store under test, and the v1 macro store beside it. */
let tmpRoot: string;
let dir: string;
let macroDir: string;

beforeEach(() => {
	tmpRoot = mkdtempSync(join(scratchRoot, 'workflow-tool-'));
	dir = join(tmpRoot, 'workflows');
	macroDir = join(tmpRoot, 'macros');
});

afterEach(() => {
	rmSync(tmpRoot, {recursive: true, force: true});
});

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Geçerli bir v1 parmak izi (16 küçük-hex). */
function fp(hash: string): EnvironmentFingerprint {
	return {version: 1, hash};
}

const recordedFp = fp('aaaaaaaaaaaaaaaa');
const otherFp = fp('bbbbbbbbbbbbbbbb');

/** Kayıt tutan sahte yürütücü: çağrıları toplar, asla gerçek araca gitmez. */
function makeExecutor(): {calls: WorkflowToolCall[]; executor: WorkflowToolExecutor} {
	const calls: WorkflowToolCall[] = [];
	return {
		calls,
		async executor(call) {
			calls.push(call);
			return {dispatched: call.tool};
		},
	};
}

/** Deps fabrikası: her test kendi deposunu ve sahte yürütücüsünü enjekte eder. */
function deps(overrides: Partial<WorkflowToolDeps> = {}): WorkflowToolDeps {
	return {dir, macroDir, ...overrides};
}

/** Geçerli bir v2 belgesi; overrides isteğe bağlı alanları değiştirir. */
function v2(steps: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schema_version: 2, name: 'fixture', parameters: [], steps, ...overrides,
	};
}

/** Mağazaya doğrudan bir dosya yazar (kaydetme aracından bağımsız kurulum). */
function writeStoreFile(name: string, content: unknown): string {
	mkdirSync(dir, {recursive: true});
	const path = join(dir, `${name}.json`);
	writeFileSync(path, JSON.stringify(content, null, 2), 'utf8');
	return path;
}

/** Geçerli bir v1 makro belgesi. */
function v1(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		name: 'legacy-macro',
		created_at: '2026-01-02T03:04:05Z',
		description: 'an old v1 macro',
		actions: [
			{action: 'left_click', coordinate: [10, 20]},
			{action: 'type', text: 'hi'},
		],
		...overrides,
	};
}

/** Await a rejection and pin it as a well-formed ToolError matching `match`. */
async function expectToolError(promise: Promise<unknown>, match: Record<string, unknown>): Promise<void> {
	try {
		await promise;
	} catch (error) {
		expect(isToolError(error)).toBe(true);
		expect(error).toMatchObject(match);
		return;
	}

	expect.unreachable('expected the call to throw a ToolError');
}

/** Sync karşılığı: fırlatması gereken çağrı için. */
function expectToolErrorSync(call: () => unknown, match: Record<string, unknown>): void {
	try {
		call();
	} catch (error) {
		expect(isToolError(error)).toBe(true);
		expect(error).toMatchObject(match);
		return;
	}

	expect.unreachable('expected the call to throw a ToolError');
}

/** A server that records registerTool calls instead of serving them. */
function makeFakeServer(): {
	server: McpServer;
	tools: {name: string; description: string; handler: (args: unknown) => unknown}[];
} {
	const tools: {name: string; description: string; handler: (args: unknown) => unknown}[] = [];
	const server = {
		registerTool(name: string, config: {description: string}, handler: (args: unknown) => unknown) {
			tools.push({name, description: config.description, handler});
		},
	};
	return {server: server as unknown as McpServer, tools};
}

// ─── workflow_run ───────────────────────────────────────────────────────────────

describe('runWorkflowRun', () => {
	it('runs a saved workflow by name and returns the full trace', async () => {
		writeStoreFile('hello', v2([
			{
				kind: 'tool', ref: 'open', tool: 'computer', action: 'left_click', args: {x: 10},
			},
			{kind: 'tool', ref: 'read', tool: 'clipboard'},
		], {name: 'hello'}));

		const {calls, executor} = makeExecutor();
		const result = await runWorkflowRun({name: 'hello'}, deps({executor}));

		expect(result.structuredContent).toMatchObject({ok: true, name: 'hello'});
		expect(result.structuredContent.trace).toHaveLength(2);
		expect(result.structuredContent.trace[0]).toMatchObject({
			path: 'steps[0]', kind: 'tool', outcome: 'ok', ref: 'open',
		});
		expect(result.structuredContent.trace[1]).toMatchObject({
			path: 'steps[1]', kind: 'tool', outcome: 'ok', ref: 'read',
		});
		expect(result.structuredContent.errors).toBeUndefined();
		expect(result.structuredContent.fingerprint).toBeUndefined();
		expect(calls.map((call) => call.tool)).toEqual(['computer', 'clipboard']);
	});

	it('runs an inline workflow document without touching the store', async () => {
		const {calls, executor} = makeExecutor();
		const result = await runWorkflowRun({
			workflow: v2([{kind: 'tool', tool: 'notify'}], {name: 'inline-doc'}),
		}, deps({executor}));

		expect(result.structuredContent).toMatchObject({ok: true, name: 'inline-doc'});
		expect(result.structuredContent.trace).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	it('substitutes declared parameter values into step args', async () => {
		writeStoreFile('greet', v2([
			{
				kind: 'tool', tool: 'computer', action: 'type', args: {text: 'Hello {{user}}'},
			},
		], {
			name: 'greet',
			parameters: [{name: 'user', type: 'string', required: true}],
		}));

		const {calls, executor} = makeExecutor();
		const result = await runWorkflowRun({name: 'greet', parameters: {user: 'Ada'}}, deps({executor}));

		expect(result.structuredContent.ok).toBe(true);
		expect(calls[0]?.args).toEqual({text: 'Hello Ada'});
	});

	it('reports engine parameter failures as typed data, never as a throw', async () => {
		writeStoreFile('greet', v2([{kind: 'tool', tool: 'computer'}], {
			name: 'greet',
			parameters: [{name: 'user', type: 'string', required: true}],
		}));

		const {calls, executor} = makeExecutor();
		const result = await runWorkflowRun({name: 'greet', parameters: {}}, deps({executor}));

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('INVALID_PARAMETERS');
		expect(result.structuredContent.trace).toEqual([]);
		expect(calls).toEqual([]);
	});

	it('fails closed on a fingerprint mismatch before any step runs', async () => {
		writeStoreFile('guarded', v2([{kind: 'tool', tool: 'computer'}], {
			name: 'guarded',
			fingerprint: recordedFp,
		}));

		const {calls, executor} = makeExecutor();
		const result = await runWorkflowRun({name: 'guarded'}, deps({executor, fingerprint: otherFp}));

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('FINGERPRINT_MISMATCH');
		expect(result.structuredContent.trace).toEqual([]);
		// Sonuç, karşılaştırılan GÜNCEL parmak izini taşır.
		expect(result.structuredContent.fingerprint).toEqual(otherFp);
		expect(result.structuredContent.note).toBeUndefined();
		expect(calls).toEqual([]);
	});

	it('skips the guard when allow_fingerprint_mismatch is true, and says so', async () => {
		writeStoreFile('guarded', v2([{kind: 'tool', tool: 'computer'}], {
			name: 'guarded',
			fingerprint: recordedFp,
		}));

		const {calls, executor} = makeExecutor();
		const result = await runWorkflowRun(
			{name: 'guarded', allow_fingerprint_mismatch: true},
			deps({executor, fingerprint: otherFp}),
		);

		expect(result.structuredContent.ok).toBe(true);
		expect(result.structuredContent.note).toContain('allow_fingerprint_mismatch');
		expect(calls).toHaveLength(1);
	});

	it('runs without a note when the fingerprints confirm', async () => {
		writeStoreFile('guarded', v2([{kind: 'tool', tool: 'computer'}], {
			name: 'guarded',
			fingerprint: recordedFp,
		}));

		const {calls, executor} = makeExecutor();
		const result = await runWorkflowRun({name: 'guarded'}, deps({executor, fingerprint: recordedFp}));

		expect(result.structuredContent.ok).toBe(true);
		expect(result.structuredContent.note).toBeUndefined();
		expect(result.structuredContent.fingerprint).toEqual(recordedFp);
		expect(calls).toHaveLength(1);
	});

	it('answers WORKFLOW_NOT_FOUND data for an unknown name', async () => {
		const {executor} = makeExecutor();
		const result = await runWorkflowRun({name: 'ghost'}, deps({executor}));

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('WORKFLOW_NOT_FOUND');
		expect(result.structuredContent.errors?.[0]?.hint).toContain('workflow_list');
	});

	it('answers INVALID_WORKFLOW data for a corrupt stored file', async () => {
		writeStoreFile('corrupt', 'not json {{{');
		const {executor} = makeExecutor();

		const result = await runWorkflowRun({name: 'corrupt'}, deps({executor}));

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('INVALID_WORKFLOW');
		expect(result.structuredContent.errors?.[0]?.message).toContain('JSON');
	});

	it('answers INVALID_WORKFLOW data for a stored document that fails validation', async () => {
		writeStoreFile('legacy', {schema_version: 1, name: 'legacy', steps: []});
		const {calls, executor} = makeExecutor();

		const result = await runWorkflowRun({name: 'legacy'}, deps({executor}));

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('INVALID_WORKFLOW');
		expect(result.structuredContent.errors?.[0]?.message).toContain('schema_version');
		expect(calls).toEqual([]);
	});

	it('rejects ambiguous or empty input with INVALID_INPUT', async () => {
		const {executor} = makeExecutor();

		await expectToolError(
			runWorkflowRun({name: 'x', workflow: v2([{kind: 'tool', tool: 'computer'}])}, deps({executor})),
			{code: 'INVALID_INPUT'},
		);
		await expectToolError(runWorkflowRun({}, deps({executor})), {code: 'INVALID_INPUT'});
		await expectToolError(runWorkflowRun({name: ''}, deps({executor})), {code: 'INVALID_INPUT'});
	});

	it('hard-rejects traversal, UNC and ADS names', async () => {
		const {executor} = makeExecutor();

		await expectToolError(runWorkflowRun({name: '../evil'}, deps({executor})), {code: 'INVALID_INPUT'});
		await expectToolError(runWorkflowRun({name: 'sub/dir'}, deps({executor})), {code: 'INVALID_INPUT'});
		await expectToolError(runWorkflowRun({name: '\\\\server\\share'}, deps({executor})), {code: 'INVALID_INPUT'});
		await expectToolError(runWorkflowRun({name: 'x:ads'}, deps({executor})), {code: 'INVALID_INPUT'});
		await expectToolError(runWorkflowRun({name: '???'}, deps({executor})), {code: 'INVALID_INPUT'});
	});

	it('throws a TypeError when the executor wiring is missing', async () => {
		await expect(runWorkflowRun({name: 'hello'}, deps())).rejects.toThrow(TypeError);
	});
});

// ─── workflow_list ──────────────────────────────────────────────────────────────

describe('runWorkflowList', () => {
	it('answers an empty list without creating the store directory', () => {
		const result = runWorkflowList({}, deps());

		expect(result.structuredContent).toMatchObject({
			ok: true, count: 0, workflows: [], invalid: [],
		});
		// Listelemek yan etki değildir: dizin asla oluşturulmaz.
		expect(existsSync(dir)).toBe(false);
		expect(result.structuredContent.dir).toBe(resolve(dir));
	});

	it('lists saved workflows with parameters and recursive step counts, sorted by name', () => {
		writeStoreFile('beta', v2([{kind: 'tool', tool: 'clipboard'}], {
			name: 'beta',
			parameters: [{
				name: 'n', type: 'number', required: false, default: 3, description: 'count',
			}],
		}));
		writeStoreFile('alpha', v2([
			{kind: 'tool', tool: 'computer', action: 'left_click'},
			{
				kind: 'if',
				when: {source: 'screen', contains: 'Done'},
				then: [{kind: 'tool', tool: 'notify'}],
				else: [{kind: 'retry', max: 2, step: {kind: 'tool', tool: 'clipboard'}}],
			},
		], {name: 'alpha', description: 'A workflow'}));

		const result = runWorkflowList({}, deps());

		expect(result.structuredContent.ok).toBe(true);
		expect(result.structuredContent.workflows.map((workflow) => workflow.name)).toEqual(['alpha', 'beta']);

		// tool + if + then[0] + else retry + retry içi adım = 5.
		expect(result.structuredContent.workflows[0]).toMatchObject({
			name: 'alpha', file: 'alpha.json', description: 'A workflow', step_count: 5, has_fingerprint: false,
		});
		expect(result.structuredContent.workflows[1]).toMatchObject({
			name: 'beta', file: 'beta.json', step_count: 1, has_fingerprint: false,
		});
		expect(result.structuredContent.workflows[1]?.parameters).toEqual([
			{
				name: 'n', type: 'number', required: false, default: 3, description: 'count',
			},
		]);
	});

	it('skips archives, dotfiles and non-json files', () => {
		writeStoreFile('keep', v2([{kind: 'tool', tool: 'computer'}], {name: 'keep'}));
		writeFileSync(join(dir, 'keep.json.20260101T000000000Z.bak'), JSON.stringify(v2([], {name: 'keep'})), 'utf8');
		writeFileSync(join(dir, '.hidden.json'), '{}', 'utf8');
		writeFileSync(join(dir, 'notes.txt'), 'x', 'utf8');

		const result = runWorkflowList({}, deps());

		expect(result.structuredContent.ok).toBe(true);
		expect(result.structuredContent.workflows.map((workflow) => workflow.file)).toEqual(['keep.json']);
		expect(result.structuredContent.invalid).toEqual([]);
	});

	it('reports unreadable and invalid files instead of failing', () => {
		writeStoreFile('good', v2([{kind: 'tool', tool: 'computer'}], {name: 'good'}));
		writeFileSync(join(dir, 'junk.json'), 'not json', 'utf8');
		writeStoreFile('wrongversion', {schema_version: 1, name: 'wrongversion', steps: []});

		const result = runWorkflowList({}, deps());

		expect(result.structuredContent.ok).toBe(true);
		expect(result.structuredContent.workflows.map((workflow) => workflow.name)).toEqual(['good']);
		const {invalid} = result.structuredContent;
		expect(invalid).toHaveLength(2);
		const junk = invalid.find((entry) => entry.file === 'junk.json');
		const wrong = invalid.find((entry) => entry.file === 'wrongversion.json');
		expect(junk?.reason).toContain('JSON');
		expect(wrong?.reason).toContain('schema_version');
	});

	it('lists a store-relative subdirectory', () => {
		mkdirSync(join(dir, 'team'), {recursive: true});
		writeFileSync(join(dir, 'team', 'shared.json'), JSON.stringify(v2([{kind: 'tool', tool: 'clipboard'}], {name: 'shared'})), 'utf8');
		writeStoreFile('root-level', v2([{kind: 'tool', tool: 'computer'}], {name: 'root-level'}));

		const result = runWorkflowList({dir: 'team'}, deps());

		expect(result.structuredContent.ok).toBe(true);
		expect(result.structuredContent.workflows.map((workflow) => workflow.name)).toEqual(['shared']);
		expect(result.structuredContent.dir).toBe(join(resolve(dir), 'team'));
	});

	it('never throws on escaping, UNC and ADS dir inputs', () => {
		writeStoreFile('keep', v2([{kind: 'tool', tool: 'computer'}], {name: 'keep'}));

		const hostile = [
			'..',
			'\\\\server\\share',
			'sub:stream',
			resolve(join(tmpRoot, 'outside')),
		];
		for (const bad of hostile) {
			const result = runWorkflowList({dir: bad}, deps());
			expect(result.structuredContent.ok).toBe(false);
			expect(result.structuredContent.workflows).toEqual([]);
			expect(result.structuredContent.invalid).toEqual([]);
			expect(typeof result.structuredContent.reason).toBe('string');
		}
	});
});

// ─── workflow_save ──────────────────────────────────────────────────────────────

describe('runWorkflowSave', () => {
	it('validates, writes atomically and leaves no temp files behind', () => {
		const workflow = v2([{kind: 'tool', tool: 'computer', action: 'left_click'}], {
			name: 'login-flow',
			description: 'Signs in',
		});

		const result = runWorkflowSave({name: 'login-flow', workflow}, deps());

		expect(result.structuredContent).toMatchObject({
			ok: true, name: 'login-flow', step_count: 1, has_fingerprint: false,
		});
		const finalPath = result.structuredContent.path;
		expect(finalPath).toBe(join(resolve(dir), 'login-flow.json'));
		expect(existsSync(finalPath!)).toBe(true);
		expect(JSON.parse(readFileSync(finalPath!, 'utf8'))).toEqual(workflow);
		// Atomik yaz: geçici dosya kalıcı olmamalı.
		expect(readdirSync(dir).filter((file) => file.includes('.tmp-'))).toEqual([]);
		expect(result.structuredContent.archived_to).toBeUndefined();
	});

	it('archives the previous version instead of deleting or overwriting it', () => {
		const first = v2([{kind: 'tool', tool: 'clipboard'}], {name: 'rev'});
		const second = v2([
			{kind: 'tool', tool: 'clipboard'},
			{kind: 'tool', tool: 'notify'},
		], {name: 'rev'});

		runWorkflowSave({name: 'rev', workflow: first}, deps());
		const secondResult = runWorkflowSave({name: 'rev', workflow: second}, deps());

		const archive = secondResult.structuredContent.archived_to;
		if (archive === undefined) {
			throw new Error('the second save was expected to archive the first version');
		}

		expect(archive.endsWith('.bak')).toBe(true);
		expect(existsSync(archive)).toBe(true);
		// Arşiv İLK sürümü taşır; asıl dosya yenisiyle değişmiştir.
		expect(JSON.parse(readFileSync(archive, 'utf8'))).toEqual(first);
		expect(JSON.parse(readFileSync(join(dir, 'rev.json'), 'utf8'))).toEqual(second);
	});

	it('keeps every archive even when saves collide on the same timestamp', () => {
		const base = v2([{kind: 'tool', tool: 'clipboard'}], {name: 'rev'});

		runWorkflowSave({name: 'rev', workflow: base}, deps());
		runWorkflowSave({name: 'rev', workflow: v2([{kind: 'tool', tool: 'notify'}], {name: 'rev'})}, deps());
		runWorkflowSave({name: 'rev', workflow: v2([{kind: 'tool', tool: 'uia'}], {name: 'rev'})}, deps());

		const archives = readdirSync(dir)
			.filter((file) => file.startsWith('rev.json.') && file.endsWith('.bak'));
		// 2. ve 3. kaydetme birer arşiv üretir; hiçbiri ezilip silinmez.
		expect(archives).toHaveLength(2);
		expect(new Set(archives).size).toBe(2);
		expect(JSON.parse(readFileSync(join(dir, 'rev.json'), 'utf8')).steps).toEqual([{kind: 'tool', tool: 'uia'}]);
	});

	it('returns validation errors as data and writes nothing', () => {
		const result = runWorkflowSave({name: 'bad', workflow: v2([], {name: 'bad'})}, deps());

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('INVALID_WORKFLOW');
		expect(result.structuredContent.errors?.[0]?.message).toContain('steps');
		// Doğrulama başarısızsa disk bile dokunulmaz.
		expect(existsSync(dir)).toBe(false);
	});

	it('rejects a document whose name does not match the store name', () => {
		const result = runWorkflowSave(
			{name: 'alpha', workflow: v2([{kind: 'tool', tool: 'computer'}], {name: 'beta'})},
			deps(),
		);

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('INVALID_WORKFLOW');
		expect(result.structuredContent.errors?.[0]?.message).toContain('beta');
		expect(existsSync(dir)).toBe(false);
	});

	it('hard-rejects traversal, UNC, ADS and junk names', () => {
		const workflow = v2([{kind: 'tool', tool: 'computer'}], {name: 'never-saved'});

		for (const name of ['../evil', 'sub/dir', '..five', '\\\\server\\share', 'x:ads', '???']) {
			expectToolErrorSync(() => runWorkflowSave({name, workflow}, deps()), {code: 'INVALID_INPUT'});
		}

		expect(existsSync(dir)).toBe(false);
	});
});

// ─── workflow_migrate ───────────────────────────────────────────────────────────

describe('runWorkflowMigrate', () => {
	it('migrates an inline v1 macro to v2 in memory, attaching the injected fingerprint', () => {
		const result = runWorkflowMigrate({json: v1()}, deps({fingerprint: recordedFp}));

		expect(result.structuredContent.ok).toBe(true);
		const {workflow} = result.structuredContent;
		expect(workflow?.schema_version).toBe(2);
		expect(workflow?.name).toBe('legacy-macro');
		expect(workflow?.parameters).toEqual([]);
		expect(workflow?.fingerprint).toEqual(recordedFp);
		expect(workflow?.steps).toEqual([
			{
				kind: 'tool', tool: 'computer', action: 'left_click', args: {coordinate: [10, 20]},
			},
			{
				kind: 'tool', tool: 'computer', action: 'type', args: {text: 'hi'},
			},
		]);
		expect(result.structuredContent.note).toContain('nothing was written');
		// Göç BELLEK içindedir: hiçbir depoya yazılmaz.
		expect(existsSync(dir)).toBe(false);
	});

	it('migrates a saved v1 macro by name', () => {
		mkdirSync(macroDir, {recursive: true});
		writeFileSync(join(macroDir, 'old.json'), JSON.stringify(v1({name: 'old'})), 'utf8');

		const result = runWorkflowMigrate({name: 'old'}, deps());

		expect(result.structuredContent.ok).toBe(true);
		expect(result.structuredContent.workflow?.name).toBe('old');
		expect(existsSync(join(macroDir, 'old.json'))).toBe(true);
	});

	it('validates action names against the injected known set', () => {
		const result = runWorkflowMigrate({json: v1()}, deps({validActions: new Set(['left_click'])}));

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('MIGRATION_FAILED');
		expect(result.structuredContent.errors?.[0]?.message).toContain('type');
	});

	it('answers MIGRATION_FAILED for a macro that does not exist', () => {
		const result = runWorkflowMigrate({name: 'ghost'}, deps());

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('MIGRATION_FAILED');
		expect(result.structuredContent.errors?.[0]?.hint).toContain('macro_list');
	});

	it('refuses a document that is already workflows-v2', () => {
		const result = runWorkflowMigrate({json: v2([{kind: 'tool', tool: 'computer'}], {name: 'already-v2'})}, deps());

		expect(result.structuredContent.ok).toBe(false);
		expect(result.structuredContent.errors?.[0]?.code).toBe('MIGRATION_FAILED');
		expect(result.structuredContent.errors?.[0]?.hint).toContain('v2');
	});

	it('rejects ambiguous or empty input with INVALID_INPUT', () => {
		expectToolErrorSync(() => runWorkflowMigrate({name: 'x', json: v1()}, deps()), {code: 'INVALID_INPUT'});
		expectToolErrorSync(() => runWorkflowMigrate({}, deps()), {code: 'INVALID_INPUT'});
	});

	it('round-trips a migrated workflow through workflow_save', () => {
		const migrated = runWorkflowMigrate({json: v1()}, deps());

		expect(migrated.structuredContent.ok).toBe(true);
		const saved = runWorkflowSave(
			{name: 'legacy-macro', workflow: migrated.structuredContent.workflow},
			deps(),
		);

		expect(saved.structuredContent.ok).toBe(true);
		expect(existsSync(join(dir, 'legacy-macro.json'))).toBe(true);
		const listed = runWorkflowList({}, deps());
		expect(listed.structuredContent.workflows.map((workflow) => workflow.name)).toEqual(['legacy-macro']);
	});
});

// ─── Registration seam ──────────────────────────────────────────────────────────

describe('registerWorkflowTools', () => {
	it('registers the four workflow tools and routes handlers through the injected deps', async () => {
		const {server, tools} = makeFakeServer();
		const {calls, executor} = makeExecutor();

		registerWorkflowTools(server, deps({executor}));

		expect(tools.map((tool) => tool.name)).toEqual([
			'workflow_run', 'workflow_list', 'workflow_save', 'workflow_migrate',
		]);
		expect(tools.every((tool) => tool.description.length > 0)).toBe(true);

		writeStoreFile('hello', v2([
			{kind: 'tool', tool: 'computer'},
			{kind: 'tool', tool: 'clipboard'},
		], {name: 'hello'}));

		const run = await tools[0]?.handler({name: 'hello'}) as WorkflowRunToolResult;
		expect(run.structuredContent.ok).toBe(true);
		expect(calls).toHaveLength(2);

		const list = await tools[1]?.handler({}) as WorkflowListToolResult;
		expect(list.structuredContent.count).toBe(1);

		const saved = await tools[2]?.handler({
			name: 'fresh',
			workflow: v2([{kind: 'tool', tool: 'notify'}], {name: 'fresh'}),
		}) as WorkflowSaveToolResult;
		expect(saved.structuredContent.ok).toBe(true);

		const migrated = await tools[3]?.handler({json: v1()}) as WorkflowMigrateToolResult;
		expect(migrated.structuredContent.ok).toBe(true);
	});

	it('throws a TypeError when no executor is wired', () => {
		const {server} = makeFakeServer();
		expect(() => {
			registerWorkflowTools(server, deps());
		}).toThrow(TypeError);
	});
});
