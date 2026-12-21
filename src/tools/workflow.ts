/**
 * The workflows-v2 tool adapter (M8.1 / WS8.1).
 *
 * The workflow layer (format / parameters / runner / migrate / fingerprint /
 * targets) is pure by contract: no file I/O, no clock, no platform backends.
 * This module is the layer's front door — the four MCP tools that make the
 * engine callable — and it keeps the same discipline by INJECTING every
 * effect: tool dispatch (executor), the environment fingerprint (captured
 * by the host, never observed here), and the two stores (a workflow dir
 * and the v1 macro dir). Tests inject fakes and temp dirs, so no test
 * ever touches the GUI, the real home directory, or a real clock.
 *
 * Tools:
 *
 * - `workflow_run {name|workflow, parameters?, allow_fingerprint_mismatch?}`
 *   runs one v2 document through {@link runWorkflow} and returns
 *   {ok, name, trace, errors?, fingerprint?} — the engine's typed result,
 *   verbatim, plus the fingerprint the run was guarded against. A recorded
 *   fingerprint fails closed (FINGERPRINT_MISMATCH) unless the current
 *   environment confirms; `allow_fingerprint_mismatch:true` strips the
 *   record deliberately, and the result says so.
 * - `workflow_list {dir?}` lists the store's `.json` documents with
 *   name/description/parameters/step counts. NEVER throws: a missing store
 *   is an empty answer, unreadable or invalid files are reported per file,
 *   and a `dir` that escapes the store, a UNC path or an alternate data
 *   stream is answered as data ({ok:false, reason}).
 * - `workflow_save {name, workflow}` validates strictly
 *   ({@link validateWorkflow}), writes ATOMICALLY (temp file + rename), and
 *   ARCHIVES a previous version as `name.json.<timestamp>.bak` instead of
 *   deleting it — the M8 plan's "archiving moves a workflow, never deletes
 *   it", down to a collision-proof archive name (same-millisecond saves
 *   get a -2/-3 suffix, so no archive is ever overwritten away).
 * - `workflow_migrate {name|json}` runs {@link migrateWorkflowV1} entirely
 *   in memory and returns the v2 document WITHOUT writing anything; the
 *   caller persists it explicitly through `workflow_save`.
 *
 * Failure model, two voices that never mix:
 *
 * - TOOL-ARGUMENT misuse (no name and no workflow, both, a traversal
 *   attempt in a name) throws a typed INVALID_INPUT ToolError — the same
 *   fail-fast voice every registered tool uses for malformed arguments;
 * - WORKFLOW DATA failures (validation, parameter resolution, a missing
 *   stored document, the fingerprint guard) come back as typed errors in
 *   the result — `errors: [{code, message, hint}]` — exactly the way the
 *   engine reports them. User data is never an exception source here.
 *
 * Storage layout: one JSON file per workflow under
 * `COMPUTER_USE_WORKFLOW_DIR ?? ~/.computer-use-mcp/workflows`, named
 * `<sanitized name>.json`; migration reads v1 macros from the macro store
 * (`COMPUTER_USE_MACRO_DIR ?? ~/.computer-use-mcp/macros`). Names reuse the
 * audited macro sanitiser (macros.helpers.ts) so traversal, UNC and ADS
 * rules never fork between the two stores, and every computed path is
 * re-checked for containment as defense in depth.
 *
 * The registration seam mirrors wait.ts: `registerWorkflowTools` is NOT
 * wired into registerAll — the tool catalog is frozen until its owner adds
 * the workflow_* entries and owns the policy (assertActionAllowed)
 * integration. Audit records are still written (best-effort) so a wired
 * deployment logs like every other tool.
 */
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {z} from 'zod';
import {toolError, errorMessage} from '../core/errors.js';
import {auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {
	type EnvironmentFingerprint,
	isValidFingerprint,
	sameFingerprint,
} from '../workflows/fingerprint.js';
import {
	type WorkflowStep,
	type WorkflowV2,
	validateWorkflow,
} from '../workflows/format.js';
import {type WorkflowError, workflowError} from '../workflows/errors.js';
import {migrateWorkflowV1} from '../workflows/migrate.js';
import {
	runWorkflow,
	type WorkflowRunError,
	type WorkflowExpectationPredicate,
	type WorkflowToolExecutor,
	type WorkflowTraceEntry,
	workflowRunError,
} from '../workflows/runner.js';
import type {WorkflowParameter} from '../workflows/parameters.js';
import {hasAdsSegment, isUncOrDevicePath, isWithinRoot} from './fs.helpers.js';
import {sanitizeMacroName} from './macros.helpers.js';

// ─── Injected wiring ────────────────────────────────────────────────────────────

/**
 * The dependencies every handler carries. All effects are injectable so the
 * handlers stay pure: tests pass temp dirs and a fake executor, the real
 * wiring passes the shared singletons and the captured fingerprint.
 */
export type WorkflowToolDeps = {
	/**
	 * Tool dispatch wiring handed to {@link runWorkflow}. Required by
	 * workflow_run; a run without one is host wiring damage (TypeError,
	 * the same contract the engine itself applies).
	 */
	executor?: WorkflowToolExecutor | undefined;
	/**
	 * Observation predicate for `expect` / `if` steps (see workflow.evaluate.ts).
	 * Absent = those steps fail closed with a typed STEP_FAILED.
	 */
	evaluate?: WorkflowExpectationPredicate | undefined;
	/**
	 * The CURRENT environment's fingerprint, captured by the host wiring —
	 * this module never observes the environment. Absent = no capture, and
	 * a workflow that records a fingerprint fails closed.
	 */
	fingerprint?: EnvironmentFingerprint | undefined;
	/**
	 * Per-call fingerprint capture; wins over {@link fingerprint} when both
	 * are wired, so a long-lived server can capture per run instead of once.
	 */
	captureFingerprint?: (() => EnvironmentFingerprint | undefined) | undefined;
	/** Workflow store directory; defaults to {@link getWorkflowDir}. */
	dir?: string | undefined;
	/** v1 macro store directory for migration; defaults to {@link getMacroDir}. */
	macroDir?: string | undefined;
	/**
	 * Known `computer` action names (ActionEnum options), injected by the
	 * host wiring exactly the way parseMacroFile receives them. When
	 * present, migration rejects unknown action names; this module stays
	 * free of the nut-js import chain.
	 */
	validActions?: ReadonlySet<string> | undefined;
	/** Sub-workflows resolvable by `call` steps, keyed by name. */
	workflows?: ReadonlyMap<string, WorkflowV2> | undefined;
};

// ─── Tool inputs and results ────────────────────────────────────────────────────

/** Input of the workflow_run tool: one saved name OR one inline document. */
export type WorkflowRunInput = {
	/** Name of a saved workflow (from workflow_list / workflow_save). */
	name?: string | undefined;
	/** An inline workflows-v2 document; alternative to {@link name}. */
	workflow?: unknown;
	/** Values for the workflow's declared parameters. */
	parameters?: unknown;
	/**
	 * Run even when the recorded environment fingerprint does not confirm
	 * (default false = fail closed with FINGERPRINT_MISMATCH).
	 */
	allow_fingerprint_mismatch?: boolean | undefined;
};

/** Input of the workflow_list tool. */
export type WorkflowListInput = {
	/**
	 * Store subdirectory to list — relative to the store, or absolute but
	 * inside it. Traversal, UNC and ADS inputs are rejected as data.
	 */
	dir?: string | undefined;
};

/** Input of the workflow_save tool. */
export type WorkflowSaveInput = {
	/** Store name; must equal the document's own `name`. */
	name: string;
	/** The workflows-v2 document to validate and save. */
	workflow: unknown;
};

/** Input of the workflow_migrate tool: one saved macro name OR one inline document. */
export type WorkflowMigrateInput = {
	/** Name of a saved v1 macro (from macro_list). */
	name?: string | undefined;
	/** An inline v1 macro document; alternative to {@link name}. */
	json?: unknown;
};

/** One `.json` document in the store, as workflow_list reports it. */
export type WorkflowSummary = {
	/** The document's own name (the identity runs and saves use). */
	name: string;
	/** File name inside the store directory. */
	file: string;
	description?: string;
	/** Declared inputs, verbatim. */
	parameters: readonly WorkflowParameter[];
	/** Steps counted recursively (the same count the format layer caps). */
	step_count: number;
	/** Whether the document records an environment fingerprint. */
	has_fingerprint: boolean;
};

/** One unreadable or invalid file workflow_list reports instead of failing. */
export type WorkflowInvalidFile = {
	file: string;
	reason: string;
};

/** Result of {@link runWorkflowRun}: the engine's typed run report. */
export type WorkflowRunToolResult = CallToolResult & {
	structuredContent: {
		ok: boolean;
		/** The saved name, or the inline document's own name. */
		name: string;
		/** One entry per completed step occurrence, in execution order. */
		trace: readonly WorkflowTraceEntry[];
		/** Present only when ok is false: typed run failures. */
		errors?: readonly WorkflowRunError[];
		/** The current environment fingerprint this run was guarded against. */
		fingerprint?: EnvironmentFingerprint;
		/** Present when the fingerprint guard was skipped at the caller's request. */
		note?: string;
	};
};

/** Result of {@link runWorkflowList}; never produced by a throw. */
export type WorkflowListToolResult = CallToolResult & {
	structuredContent: {
		ok: boolean;
		/** The store directory that was (or would be) listed. */
		dir: string;
		workflows: WorkflowSummary[];
		count: number;
		invalid: WorkflowInvalidFile[];
		/** Present only when ok is false: why the listing failed. */
		reason?: string;
	};
};

/** Result of {@link runWorkflowSave}. */
export type WorkflowSaveToolResult = CallToolResult & {
	structuredContent: {
		ok: boolean;
		/** Present only when ok is false: validation failures. */
		errors?: readonly WorkflowError[];
		name?: string;
		/** The file the validated document now lives in. */
		path?: string;
		step_count?: number;
		has_fingerprint?: boolean;
		/** Where the previous version was archived (never deleted). */
		archived_to?: string;
		hint?: string;
	};
};

/** Result of {@link runWorkflowMigrate}: a v2 document, produced in memory. */
export type WorkflowMigrateToolResult = CallToolResult & {
	structuredContent: {
		ok: boolean;
		/** Present only when ok is false: typed MIGRATION_FAILED errors. */
		errors?: readonly WorkflowError[];
		/** The migrated workflows-v2 document; nothing was written. */
		workflow?: WorkflowV2;
		note?: string;
	};
};

// ─── Storage and naming ──────────────────────────────────────────────────────────

/** The workflow store directory: env override first, home default second. */
export function getWorkflowDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.COMPUTER_USE_WORKFLOW_DIR
		?? join(homedir(), '.computer-use-mcp', 'workflows');
}

/** The v1 macro store directory, matching macros.ts's resolution exactly. */
export function getMacroDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.COMPUTER_USE_MACRO_DIR
		?? join(homedir(), '.computer-use-mcp', 'macros');
}

/**
 * Sanitize one store name through the AUDITED macro rules — the single
 * implementation, so traversal/UNC/ADS handling can never fork between the
 * stores. Hard rejects (path separators, `..`, drive letters, null bytes,
 * empty-after-sanitize) are re-minted in the tool's INVALID_INPUT voice;
 * benign characters are stripped, macro_save-style.
 */
function storeName(raw: unknown): string {
	if (typeof raw !== 'string' || raw.trim().length === 0) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', 'name must be a non-empty string.');
	}

	try {
		return sanitizeMacroName(raw);
	} catch (error) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INVALID_INPUT', `Invalid workflow name: ${errorMessage(error)}`);
	}
}

/**
 * Sanitize a DOCUMENT's own name for comparison, or null when it cannot be
 * a store name at all (dangerous characters) — a data failure, never a
 * tool-argument throw, because the document is user data.
 */
function softStoreName(raw: unknown): string | null {
	if (typeof raw !== 'string') {
		return null;
	}

	try {
		return sanitizeMacroName(raw);
	} catch {
		return null;
	}
}

/** The resolved (absolute) workflow store directory for this call. */
function workflowDir(deps: WorkflowToolDeps): string {
	return resolve(deps.dir ?? getWorkflowDir());
}

/** The resolved (absolute) v1 macro store directory for this call. */
function macroStoreDir(deps: WorkflowToolDeps): string {
	return resolve(deps.macroDir ?? getMacroDir());
}

/** The current-environment fingerprint for this call (capture hook first). */
function currentFingerprint(deps: WorkflowToolDeps): EnvironmentFingerprint | undefined {
	return deps.captureFingerprint?.() ?? deps.fingerprint;
}

/** Code-unit comparison — locale-independent, so ordering is stable across machines. */
function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Count steps recursively — the same walk the format layer's cap counts. */
function countSteps(steps: readonly WorkflowStep[]): number {
	let total = 0;
	for (const step of steps) {
		total += 1;
		if (step.kind === 'retry') {
			total += countSteps([step.step]);
		} else if (step.kind === 'if') {
			total += countSteps(step.then);
			if (step.else !== undefined) {
				total += countSteps(step.else);
			}
		}
	}

	return total;
}

/**
 * The archive path for one superseded version: `<name>.json.<UTC
 * timestamp>.bak`. Colon-free (Windows-legal), never overwrites — a
 * same-millisecond collision gets a -2/-3 suffix, so no archive is ever
 * destroyed by a later save.
 */
function uniqueArchivePath(storeDir: string, stem: string): string {
	const stamp = new Date().toISOString().replaceAll(/[-:.]/gu, '');
	let candidate = join(storeDir, `${stem}.json.${stamp}.bak`);
	let attempt = 2;
	while (existsSync(candidate)) {
		candidate = join(storeDir, `${stem}.json.${stamp}-${attempt}.bak`);
		attempt += 1;
	}

	return candidate;
}

/** Monotonic id for temp files, so concurrent saves never collide. */
let tempFileCounter = 0;
function nextTempId(): string {
	tempFileCounter += 1;
	return String(tempFileCounter);
}

/**
 * Validate and resolve the workflow_list `dir` input against the store
 * root: absent/blank = the root itself; anything else must stay INSIDE
 * the root after resolution, and must not be a UNC/device path, an ADS
 * path, or carry null bytes. Result is data ({@link WorkflowListToolResult}
 * never throws): a rejected dir comes back as {ok:false, reason}.
 */
function resolveListDir(input: WorkflowListInput, rootDir: string): {ok: true; dir: string} | {ok: false; reason: string} {
	const {dir} = input;
	if (dir === undefined || dir.trim().length === 0) {
		return {ok: true, dir: rootDir};
	}

	if (dir.includes('\0')) {
		return {ok: false, reason: 'dir must not contain null bytes.'};
	}

	if (isUncOrDevicePath(dir)) {
		return {ok: false, reason: 'UNC and Win32 device paths (\\\\server\\share, \\\\?\\...) are not allowed.'};
	}

	if (hasAdsSegment(dir)) {
		return {ok: false, reason: 'Alternate Data Stream paths (file:stream) are not allowed.'};
	}

	const resolvedDir = resolve(rootDir, dir);
	if (!isWithinRoot(resolvedDir, rootDir)) {
		return {
			ok: false,
			reason: `dir must stay inside the workflow store (${rootDir}); ${JSON.stringify(dir)} resolves outside it.`,
		};
	}

	return {ok: true, dir: resolvedDir};
}

/** The inline document's own name, or a placeholder when it carries none. */
function inlineDocumentName(document: unknown): string {
	if (typeof document === 'object' && document !== null && !Array.isArray(document)) {
		const {name} = document as {name?: unknown};
		if (typeof name === 'string' && name.trim().length > 0) {
			return name;
		}
	}

	return '(unnamed workflow)';
}

/** Fail fast on the name|document exclusivity rule every dual-input tool applies. */
function requireExactlyOne(tool: string, name: unknown, document: unknown, documentLabel: string): void {
	if (name !== undefined && document !== undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`Pass either name or ${documentLabel}, not both; ${tool} takes exactly one workflow source.`,
		);
	}

	if (name === undefined && document === undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`Pass name (a saved workflow) or ${documentLabel}; ${tool} takes exactly one workflow source.`,
		);
	}
}

// ─── workflow_run ────────────────────────────────────────────────────────────────

/**
 * Run one workflows-v2 document end to end and report how far it got.
 *
 * The document comes from the store (name) or inline (workflow); every
 * failure the engine can discover — validation, parameter resolution, the
 * fail-closed fingerprint guard, step failures — is returned as typed
 * `errors` data, never thrown. Only tool-argument misuse (both sources,
 * neither, an unsanitizable name) and host wiring damage (no executor)
 * throw, in the repo's INVALID_INPUT / TypeError voices.
 *
 * The fingerprint policy in one place: a recorded fingerprint runs only
 * when the injected current fingerprint CONFIRMS sameness; otherwise the
 * engine mints FINGERPRINT_MISMATCH — unless the caller passes
 * `allow_fingerprint_mismatch:true`, which strips the record from the run
 * (a copy; the stored document is untouched) and says so in a note.
 */
export async function runWorkflowRun(input: WorkflowRunInput, deps: WorkflowToolDeps): Promise<WorkflowRunToolResult> {
	const {executor} = deps;
	if (executor === undefined) {
		throw new TypeError('runWorkflowRun: deps.executor must be a tool-dispatch function (host wiring damage).');
	}

	requireExactlyOne('workflow_run', input.name, input.workflow, 'workflow (an inline document)');

	const current = currentFingerprint(deps);
	let document: unknown;
	let displayName: string;
	if (input.name !== undefined) {
		const name = storeName(input.name);
		displayName = name;

		let raw: string;
		try {
			raw = readFileSync(join(workflowDir(deps), `${name}.json`), 'utf8');
		} catch {
			return jsonResult({
				ok: false,
				name,
				trace: [],
				errors: [workflowRunError(
					'WORKFLOW_NOT_FOUND',
					`No workflow named "${name}" is saved in the workflow store.`,
					{hint: 'workflow_list shows what is saved; workflow_save creates one under that name.'},
				)],
				...(current !== undefined ? {fingerprint: current} : {}),
			});
		}

		try {
			document = JSON.parse(raw) as unknown;
		} catch (error) {
			return jsonResult({
				ok: false,
				name,
				trace: [],
				errors: [workflowRunError(
					'INVALID_WORKFLOW',
					`The saved workflow file ${name}.json is not valid JSON: ${errorMessage(error)}`,
					{hint: 'Re-save the workflow with workflow_save, or fix the file by hand and re-validate with workflow_save.'},
				)],
				...(current !== undefined ? {fingerprint: current} : {}),
			});
		}
	} else {
		document = input.workflow;
		displayName = inlineDocumentName(document);
	}

	// The fingerprint policy: strip the recorded fingerprint ONLY when the
	// caller explicitly accepted the mismatch. The shallow copy keeps the
	// stored document untouched; the runner then has nothing to compare.
	const recordedRaw = typeof document === 'object' && document !== null
		? (document as {fingerprint?: unknown}).fingerprint
		: undefined;
	const recorded = isValidFingerprint(recordedRaw) ? recordedRaw : undefined;
	let toRun: unknown = document;
	let guardSkipped = false;
	if (recorded !== undefined
		&& input.allow_fingerprint_mismatch === true
		&& !sameFingerprint(recorded, current)) {
		const copy: Record<string, unknown> = {...(document as Record<string, unknown>)};
		delete copy.fingerprint;
		toRun = copy;
		guardSkipped = true;
	}

	const result = await runWorkflow(toRun as WorkflowV2, {
		executor,
		...(deps.evaluate !== undefined ? {evaluate: deps.evaluate} : {}),
		...(input.parameters !== undefined ? {parameters: input.parameters} : {}),
		...(current !== undefined ? {fingerprint: current} : {}),
		...(deps.workflows !== undefined ? {workflows: deps.workflows} : {}),
	});

	auditLog({
		tool: 'workflow_run',
		outcome: 'allowed',
		detail: `name=${displayName}, ok=${result.ok}${guardSkipped ? ', fingerprint guard skipped' : ''}`,
	});

	return jsonResult({
		ok: result.ok,
		name: displayName,
		trace: result.trace,
		...(result.ok ? {} : {errors: result.errors}),
		...(current !== undefined ? {fingerprint: current} : {}),
		...(guardSkipped ? {note: 'allow_fingerprint_mismatch: the recorded environment fingerprint did not confirm, and the guard was skipped at your request.'} : {}),
	});
}

// ─── workflow_list ───────────────────────────────────────────────────────────────

/**
 * List the store's `.json` documents with name/description/parameters and
 * step counts. NEVER throws, at any layer:
 *
 * - a missing store directory is an empty answer (and the directory is
 *   never created as a side effect of listing);
 * - an unreadable or invalid file is reported in `invalid`, not skipped
 *   silently and never fatal;
 * - a `dir` input that escapes the store, or a UNC/device/ADS path, is
 *   answered as {ok:false, reason} data.
 *
 * Archive files (`*.bak`), dotfiles and non-`.json` files never appear.
 */
export function runWorkflowList(input: WorkflowListInput, deps: WorkflowToolDeps): WorkflowListToolResult {
	const rootDir = workflowDir(deps);
	const choice = resolveListDir(input, rootDir);
	if (!choice.ok) {
		return jsonResult({
			ok: false,
			dir: rootDir,
			workflows: [],
			count: 0,
			invalid: [],
			reason: choice.reason,
		});
	}

	const {dir} = choice;
	if (!existsSync(dir)) {
		return jsonResult({
			ok: true, dir, workflows: [], count: 0, invalid: [],
		});
	}

	let files: string[];
	try {
		files = readdirSync(dir).filter((file) => file.endsWith('.json') && !file.startsWith('.'));
	} catch (error) {
		return jsonResult({
			ok: false,
			dir,
			workflows: [],
			count: 0,
			invalid: [],
			reason: `The workflow directory could not be read: ${errorMessage(error)}`,
		});
	}

	const workflows: WorkflowSummary[] = [];
	const invalid: WorkflowInvalidFile[] = [];
	for (const file of files) {
		try {
			const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown;
			const validated = validateWorkflow(parsed);
			if (!validated.ok) {
				invalid.push({
					file,
					reason: validated.errors[0]?.message ?? 'the document failed validation',
				});
				continue;
			}

			const {workflow} = validated;
			workflows.push({
				name: workflow.name,
				file,
				...(workflow.description !== undefined ? {description: workflow.description} : {}),
				parameters: workflow.parameters,
				step_count: countSteps(workflow.steps),
				has_fingerprint: workflow.fingerprint !== undefined,
			});
		} catch (error) {
			invalid.push({file, reason: `unreadable or not valid JSON: ${errorMessage(error)}`});
		}
	}

	workflows.sort((a, b) => compareCodeUnits(a.name, b.name));

	auditLog({tool: 'workflow_list', outcome: 'allowed', detail: `dir=${dir}, workflows=${workflows.length}`});

	return jsonResult({
		ok: true, dir, workflows, count: workflows.length, invalid,
	});
}

// ─── workflow_save ───────────────────────────────────────────────────────────────

/**
 * Validate one workflows-v2 document strictly and save it under `name`
 * (which must equal the document's own name — one identity per file).
 *
 * Write discipline:
 *
 * - the document is validated BEFORE anything is touched, so a rejected
 *   save leaves no directory, no temp file, no archive;
 * - the write is ATOMIC — a temp file in the same directory, then one
 *   rename onto the final path;
 * - a previous version is ARCHIVED (renamed to `name.json.<UTC stamp>.bak`,
 *   collision-suffixed), never deleted and never overwritten away;
 * - the name is sanitised through the audited macro rules and the computed
 *   path is re-checked for store containment as defense in depth, so
 *   traversal/UNC/ADS cannot escape the store.
 */
export function runWorkflowSave(input: WorkflowSaveInput, deps: WorkflowToolDeps): WorkflowSaveToolResult {
	const stem = storeName(input.name);

	const validated = validateWorkflow(input.workflow);
	if (!validated.ok) {
		return jsonResult({ok: false, errors: [...validated.errors]});
	}

	const {workflow} = validated;
	if (softStoreName(workflow.name) !== stem) {
		return jsonResult({
			ok: false,
			errors: [workflowError(
				'INVALID_WORKFLOW',
				`name: the workflow document names itself ${JSON.stringify(workflow.name)}, but it is being saved as ${JSON.stringify(stem)}; pass the same name for both.`,
				'One identity per file: the name argument selects the store file, and workflow.name is what runs and listings report.',
			)],
		});
	}

	const storeDir = workflowDir(deps);
	mkdirSync(storeDir, {recursive: true});
	const finalPath = join(storeDir, `${stem}.json`);
	if (!isWithinRoot(finalPath, storeDir)) {
		// Defense in depth: the sanitiser already confines the stem, so
		// reaching here is wiring damage — fail closed, write nothing.
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INTERNAL', 'The computed workflow path escaped the store directory; refusing to write.');
	}

	// Archive first: a locked or failed rename aborts the save with the
	// previous version still in place, before anything is overwritten.
	let archivedTo: string | undefined;
	if (existsSync(finalPath)) {
		archivedTo = uniqueArchivePath(storeDir, stem);
		renameSync(finalPath, archivedTo);
	}

	const tempPath = join(storeDir, `${stem}.json.tmp-${process.pid}-${nextTempId()}`);
	try {
		writeFileSync(tempPath, JSON.stringify(workflow, null, 2), 'utf8');
		renameSync(tempPath, finalPath);
	} catch (error) {
		// Best-effort temp cleanup; the failure itself propagates so the
		// caller sees the honest I/O error (and the archive survives).
		try {
			if (existsSync(tempPath)) {
				unlinkSync(tempPath);
			}
		} catch {/* ignore */}

		throw error;
	}

	auditLog({
		tool: 'workflow_save',
		outcome: 'allowed',
		detail: `name=${stem}, steps=${countSteps(workflow.steps)}${archivedTo !== undefined ? ', archived previous' : ''}`,
	});

	return jsonResult({
		ok: true,
		name: stem,
		path: finalPath,
		step_count: countSteps(workflow.steps),
		has_fingerprint: workflow.fingerprint !== undefined,
		...(archivedTo !== undefined
			? {
				archived_to: archivedTo,
				hint: 'The previous version was archived (never deleted); workflow_list and workflow_run ignore archive files.',
			}
			: {}),
	});
}

// ─── workflow_migrate ─────────────────────────────────────────────────────────────

/**
 * Migrate one v1 macro — saved (name) or inline (json) — to a workflows-v2
 * document ENTIRELY IN MEMORY: nothing is written, the v1 file is never
 * modified, and the result tells the caller so. The host-injected
 * fingerprint is attached to the migrated document (the same contract
 * migrate.ts documents), and the injected action-name set, when present,
 * rejects unknown `computer` actions. V1 problems come back as typed
 * MIGRATION_FAILED errors; only ambiguous tool arguments throw.
 */
export function runWorkflowMigrate(input: WorkflowMigrateInput, deps: WorkflowToolDeps): WorkflowMigrateToolResult {
	requireExactlyOne('workflow_migrate', input.name, input.json, 'json (an inline v1 macro document)');

	let document: unknown;
	if (input.name !== undefined) {
		const name = storeName(input.name);

		let raw: string;
		try {
			raw = readFileSync(join(macroStoreDir(deps), `${name}.json`), 'utf8');
		} catch {
			return jsonResult({
				ok: false,
				errors: [workflowError(
					'MIGRATION_FAILED',
					`No v1 macro named "${name}" was found in the macro store.`,
					'macro_list shows saved macros; json accepts an inline v1 document instead.',
				)],
			});
		}

		try {
			document = JSON.parse(raw) as unknown;
		} catch (error) {
			return jsonResult({
				ok: false,
				errors: [workflowError(
					'MIGRATION_FAILED',
					`The macro file ${name}.json is not valid JSON: ${errorMessage(error)}`,
				)],
			});
		}
	} else {
		document = input.json;
	}

	const current = currentFingerprint(deps);
	const migrated = migrateWorkflowV1(document, {
		...(current !== undefined ? {fingerprint: current} : {}),
		...(deps.validActions !== undefined ? {validActions: deps.validActions} : {}),
	});
	if (!migrated.ok) {
		return jsonResult({ok: false, errors: [...migrated.errors]});
	}

	auditLog({tool: 'workflow_migrate', outcome: 'allowed', detail: `→ v2 in memory (no write), steps=${migrated.workflow.steps.length}`});

	return jsonResult({
		ok: true,
		workflow: migrated.workflow,
		note: 'The v2 document was produced in memory only; nothing was written. Pass it to workflow_save to persist it.',
	});
}

// ─── Registration seam ────────────────────────────────────────────────────────────

/**
 * Register the four workflow tools on an MCP server. NOT wired into
 * registerAll: the tool catalog is frozen until its owner adds the
 * workflow_* entries and owns the policy (assertActionAllowed) integration —
 * the same seam contract registerWait applies. Call this directly, or
 * through a registration owner that owns the catalog.
 *
 * `options` IS the handlers' {@link WorkflowToolDeps}; the executor is
 * required at registration time (a run tool without dispatch wiring is
 * host wiring damage), everything else defaults to the shared stores and
 * the host's captured fingerprint.
 */
export function registerWorkflowTools(server: McpServer, options: WorkflowToolDeps = {}): void {
	if (options.executor === undefined) {
		throw new TypeError('registerWorkflowTools: options.executor must be a WorkflowToolExecutor dispatching workflow tool steps.');
	}

	server.registerTool(
		'workflow_run',
		{
			title: 'Run Workflow',
			description: 'Run a workflows-v2 document end to end and report how far it got. '
				+ 'Pass name (a saved workflow) or workflow (an inline document), plus values for its declared parameters. '
				+ 'Returns {ok, name, trace, errors?, fingerprint?}: the trace lists every completed step occurrence in order; '
				+ 'failures are typed errors in the result, never a throw. A workflow that recorded an environment fingerprint '
				+ 'fails closed with FINGERPRINT_MISMATCH unless the current environment confirms; pass '
				+ 'allow_fingerprint_mismatch:true to skip that guard deliberately.',
			inputSchema: z.object({
				name: z.string().min(1).optional()
					.describe('Name of a saved workflow (see workflow_list / workflow_save).'),
				workflow: z.record(z.string(), z.unknown()).optional()
					.describe('An inline workflows-v2 document; alternative to name.'),
				parameters: z.record(z.string(), z.unknown()).optional()
					.describe('Values for the workflow\'s declared parameters.'),
				allow_fingerprint_mismatch: z.boolean().optional()
					.describe('Run even when the recorded environment fingerprint does not match (default false = fail closed).'),
			}).strict(),
			annotations: {
				readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false,
			},
		},
		async (args) => runWorkflowRun(args as WorkflowRunInput, options),
	);

	server.registerTool(
		'workflow_list',
		{
			title: 'List Workflows',
			description: 'List saved workflows (.json documents in the workflow store) with name, description, '
				+ 'parameters and step count. Never throws: a missing store is an empty answer, unreadable or invalid '
				+ 'files are reported in an invalid list, and optional dir scopes the listing to a store subdirectory '
				+ '(paths escaping the store, UNC paths and alternate data streams are rejected as data).',
			inputSchema: z.object({
				dir: z.string().min(1).optional()
					.describe('Optional subdirectory of the workflow store to list (relative, or absolute but inside the store).'),
			}).strict(),
			annotations: {
				readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false,
			},
		},
		(args) => runWorkflowList(args as WorkflowListInput, options),
	);

	server.registerTool(
		'workflow_save',
		{
			title: 'Save Workflow',
			description: 'Validate a workflows-v2 document strictly and save it under name (which must equal '
				+ 'workflow.name). Writes atomically (temp file + rename); a previous version is ARCHIVED as '
				+ 'name.json.<timestamp>.bak, never deleted. Traversal, UNC and alternate-data-stream names are '
				+ 'rejected, and validation failures are reported as typed errors without writing anything.',
			inputSchema: z.object({
				name: z.string().min(1)
					.describe('Workflow name — must equal workflow.name. Allowed characters: A-Z a-z 0-9 space _ -'),
				workflow: z.record(z.string(), z.unknown())
					.describe('The workflows-v2 document to save; validated strictly before anything is written.'),
			}).strict(),
			annotations: {
				readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false,
			},
		},
		(args) => runWorkflowSave(args as WorkflowSaveInput, options),
	);

	server.registerTool(
		'workflow_migrate',
		{
			title: 'Migrate Macro To Workflow',
			description: 'Migrate a v1 macro (a saved macro name, or an inline json document) to a workflows-v2 '
				+ 'document IN MEMORY. Nothing is written and the v1 file is never modified; pass the returned '
				+ 'workflow to workflow_save to persist it. The current environment fingerprint (when the host '
				+ 'captured one) is attached to the result.',
			inputSchema: z.object({
				name: z.string().min(1).optional()
					.describe('Name of a saved v1 macro (see macro_list).'),
				json: z.record(z.string(), z.unknown()).optional()
					.describe('An inline v1 macro document; alternative to name.'),
			}).strict(),
			annotations: {
				readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false,
			},
		},
		(args) => runWorkflowMigrate(args as WorkflowMigrateInput, options),
	);
}
