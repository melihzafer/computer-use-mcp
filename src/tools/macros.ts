import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {spawn} from 'node:child_process';
import {
	mkdirSync,
	writeFileSync,
	readFileSync,
	readdirSync,
	existsSync,
	unlinkSync,
	writeFileSync as writeFile,
} from 'node:fs';
import os from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {screen} from '@nut-tree-fork/nut-js';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {getSizeToApiScale} from './computer.helpers.js';
import {ActionEnum, executeComputerAction} from './computer.execute.js';
import {
	sanitizeMacroName,
	parseMacroFile,
	macroSummary,
	physicalToApiCoordinate,
	parseRecorderLines,
	eventsToActions,
	buildRecorderScript,
	type Macro,
} from './macros.helpers.js';

// ─── Storage ──────────────────────────────────────────────────────────────────

function getMacroDir(): string {
	return process.env.COMPUTER_USE_MACRO_DIR
		?? join(os.homedir(), '.computer-use-mcp', 'macros');
}

function ensureMacroDir(): string {
	const dir = getMacroDir();
	mkdirSync(dir, {recursive: true});
	return dir;
}

function getMacroPath(sanitized: string): string {
	return join(getMacroDir(), `${sanitized}.json`);
}

function getControlFilePath(): string {
	return join(getMacroDir(), '.recording.json');
}

// ─── Geçerli aksiyon isimleri (ActionEnum'dan) ────────────────────────────────

const VALID_ACTION_NAMES: ReadonlySet<string> = new Set(ActionEnum.options);

// ─── Aksiyon şeması (batch.ts ile aynı) ──────────────────────────────────────

const coordinateSchema = z.array(z.number()).length(2);

const actionSchema = z.object({
	action: ActionEnum,
	coordinate: coordinateSchema.optional(),
	text: z.string().optional(),
	duration: z.number().optional(),
	start_coordinate: coordinateSchema.optional(),
	region: z.array(z.number()).length(4).optional(),
	display: z.number().int().min(0).optional(),
}).strict();

// ─── Kayıt kontrol dosyası tipi ───────────────────────────────────────────────

type RecordingState = {
	name: string;
	pid: number;
	eventsFile: string;
	sentinelFile: string;
	started_at: string;
	capture_moves: boolean;
};

// ─── Bayat kayıt kurtarma yardımcısı ─────────────────────────────────────────

function loadRecordingState(): RecordingState | null {
	const controlPath = getControlFilePath();
	if (!existsSync(controlPath)) {
		return null;
	}

	try {
		const raw = JSON.parse(readFileSync(controlPath, 'utf8')) as RecordingState;
		return raw;
	} catch {
		return null;
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		// Sinyal 0 gönder — işlem canlıysa hata olmaz
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function cleanupRecording(state: RecordingState): void {
	// Sentinel dosyasını oluştur → poller durur
	try {
		writeFile(state.sentinelFile, 'stop');
	} catch {/* ignore */}

	// Yine de PID'i öldürmeye çalış
	try {
		if (isProcessAlive(state.pid)) {
			process.kill(state.pid);
		}
	} catch {/* ignore */}

	// Geçici dosyaları temizle
	for (const p of [state.eventsFile, state.sentinelFile, getControlFilePath()]) {
		try {
			if (existsSync(p)) {
				unlinkSync(p);
			}
		} catch {/* ignore */}
	}
}

// ─── Araçlar ──────────────────────────────────────────────────────────────────

export function registerMacros(server: McpServer): void {
	// ── macro_save ────────────────────────────────────────────────────────────
	server.registerTool(
		'macro_save',
		{
			title: 'Save Macro',
			description: 'Save a named sequence of computer actions as a reusable macro (teach mode). '
				+ 'Build the actions the same way as computer_batch. Replay later with macro_run.',
			inputSchema: z.object({
				name: z.string().min(1).describe('Macro name. Allowed characters: A-Z a-z 0-9 space _ -'),
				actions: z.array(actionSchema).min(1).max(200)
					.describe('Ordered list of actions (1–200). Same schema as computer_batch.'),
				description: z.string().optional().describe('Optional human-readable description of what this macro does.'),
				overwrite: z.boolean().optional().describe('Set true to replace an existing macro with the same name (default false).'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {name, actions, description, overwrite = false} = args as {
				name: string;
				actions: z.infer<typeof actionSchema>[];
				description?: string;
				overwrite?: boolean;
			};

			assertActionAllowed('macro_save');

			const sanitized = sanitizeMacroName(name);
			const dir = ensureMacroDir();
			const filePath = join(dir, `${sanitized}.json`);

			if (existsSync(filePath) && !overwrite) {
				throw new Error(`A macro named "${sanitized}" already exists. `
					+ 'Pass overwrite:true to replace it, or choose a different name.');
			}

			const macro: Macro = {
				name: sanitized,
				created_at: new Date().toISOString(),
				...(description !== undefined ? {description} : {}),
				actions: actions as Macro['actions'],
			};

			writeFileSync(filePath, JSON.stringify(macro, null, 2), 'utf8');

			auditLog({tool: 'macro_save', outcome: 'allowed', detail: `name=${sanitized}, steps=${actions.length}`});

			return jsonResult({
				ok: true,
				name: sanitized,
				path: filePath,
				action_count: actions.length,
			});
		},
	);

	// ── macro_list ────────────────────────────────────────────────────────────
	server.registerTool(
		'macro_list',
		{
			title: 'List Macros',
			description: 'List all saved macros with their name, action count, description, and creation date.',
			inputSchema: z.object({}).strict(),
			annotations: {readOnlyHint: true},
		},
		async () => {
			assertActionAllowed('macro_list');

			const dir = getMacroDir();

			if (!existsSync(dir)) {
				return jsonResult({macros: [], count: 0, dir});
			}

			let files: string[];
			try {
				files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
			} catch {
				return jsonResult({macros: [], count: 0, dir});
			}

			const macros = [];
			for (const file of files) {
				try {
					const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown;
					const macro = parseMacroFile(raw, VALID_ACTION_NAMES);
					macros.push(macroSummary(macro));
				} catch {
					// Okunamamayan/geçersiz dosyaları atla
				}
			}

			auditLog({tool: 'macro_list', outcome: 'allowed'});

			return jsonResult({macros, count: macros.length, dir});
		},
	);

	// ── macro_run ─────────────────────────────────────────────────────────────
	server.registerTool(
		'macro_run',
		{
			title: 'Run Macro',
			description: 'Replay a saved macro by name. '
				+ 'Each step is subject to the same security guards as the computer tool. '
				+ 'Use dry_run:true first to preview the action list without executing.',
			inputSchema: z.object({
				name: z.string().min(1).describe('Name of the macro to run.'),
				stop_on_error: z.boolean().optional().describe('Stop at the first failed step (default true).'),
				dry_run: z.boolean().optional().describe('Return the action list WITHOUT executing (default false). Use to preview before running.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {name, stop_on_error: stopOnError = true, dry_run: dryRun = false} = args as {
				name: string;
				stop_on_error?: boolean;
				dry_run?: boolean;
			};

			assertActionAllowed('macro_run');

			const sanitized = sanitizeMacroName(name);
			const filePath = getMacroPath(sanitized);

			if (!existsSync(filePath)) {
				throw new Error(`No macro named "${sanitized}" found. `
					+ 'Use macro_list to see available macros, or macro_save to create one.');
			}

			const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
			const macro = parseMacroFile(raw, VALID_ACTION_NAMES);

			// Kuru çalıştırma: aksiyon listesini döndür, yürütme yok
			if (dryRun) {
				auditLog({tool: 'macro_run', outcome: 'allowed', detail: `dry_run name=${sanitized}`});
				return jsonResult({
					ok: true,
					dry_run: true,
					name: sanitized,
					action_count: macro.actions.length,
					actions: macro.actions,
					note: 'dry_run=true: actions were NOT executed. Remove dry_run or set it to false to replay.',
				});
			}

			// Batch.ts mantığını taklit eden yürütme
			type StepResult = {index: number; action: string; ok: boolean; error?: string};
			const steps: StepResult[] = [];
			let lastImage: {data: string; mimeType: string} | undefined;

			for (let i = 0; i < macro.actions.length; i++) {
				const step = macro.actions[i]!;
				try {
					const execArgs: Parameters<typeof executeComputerAction>[0] = {action: step.action as Parameters<typeof executeComputerAction>[0]['action']};
					if (step.coordinate !== undefined) {
						execArgs.coordinate = step.coordinate;
					}

					if (step.text !== undefined) {
						execArgs.text = step.text;
					}

					if (step.duration !== undefined) {
						execArgs.duration = step.duration;
					}

					if (step.start_coordinate !== undefined) {
						execArgs.start_coordinate = step.start_coordinate;
					}

					if (step.region !== undefined) {
						execArgs.region = step.region;
					}

					if (step.display !== undefined) {
						execArgs.display = step.display;
					}

					// Sıralı yürütme — aksiyonlar sırayla çalışmalı
					// eslint-disable-next-line no-await-in-loop
					const result = await executeComputerAction(execArgs);

					steps.push({index: i, action: step.action, ok: true});

					// Son ekran görüntüsünü sakla
					const imgContent = result.content?.find((c): c is {type: 'image'; data: string; mimeType: string} => c.type === 'image');
					if (imgContent) {
						lastImage = {data: imgContent.data, mimeType: imgContent.mimeType};
					}
				} catch (err) {
					const errorMsg = err instanceof Error ? err.message : String(err);
					steps.push({
						index: i, action: step.action, ok: false, error: errorMsg,
					});

					if (stopOnError) {
						const remaining = macro.actions.length - i - 1;
						const content: CallToolResult['content'] = [
							{
								type: 'text',
								text: JSON.stringify({
									ok: false,
									macro: sanitized,
									stopped_at_step: i,
									error: errorMsg,
									steps,
									total: macro.actions.length,
									completed: i,
									remaining,
									note: `Stopped at step ${i} (action: ${step.action}). `
										+ `${remaining} step(s) not executed. `
										+ 'Set stop_on_error:false to collect all errors instead.',
								}, null, 2),
							},
						];
						if (lastImage) {
							content.push({type: 'image', data: lastImage.data, mimeType: lastImage.mimeType});
						}

						return {content};
					}
				}
			}

			const allOk = steps.every((s) => s.ok);
			const failedCount = steps.filter((s) => !s.ok).length;

			const summaryObj = {
				ok: allOk,
				macro: sanitized,
				total: macro.actions.length,
				completed: steps.filter((s) => s.ok).length,
				failed: failedCount,
				steps,
				...(lastImage ? {note: 'Final screenshot included. Only the last get_screenshot/zoom image is kept.'} : {}),
			};

			const content: CallToolResult['content'] = [
				{type: 'text', text: JSON.stringify(summaryObj, null, 2)},
			];
			if (lastImage) {
				content.push({type: 'image', data: lastImage.data, mimeType: lastImage.mimeType});
			}

			auditLog({
				tool: 'macro_run', outcome: 'allowed',
				detail: `name=${sanitized}, steps=${macro.actions.length}, ok=${allOk}`,
			});

			return {content};
		},
	);

	// ── record_start ──────────────────────────────────────────────────────────
	server.registerTool(
		'record_start',
		{
			title: 'Start Recording',
			description: 'Start recording mouse clicks and keyboard input as a macro (Windows only). '
				+ 'Best-effort: captures clicks and key presses. '
				+ 'Stop recording and save with record_stop.',
			inputSchema: z.object({
				name: z.string().min(1).describe('Name to save the macro under when record_stop is called.'),
				capture_moves: z.boolean().optional()
					.describe('Also capture mouse move events (default false — very noisy).'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {name, capture_moves: captureMoves = false} = args as {
				name: string;
				capture_moves?: boolean;
			};

			assertActionAllowed('record_start');

			// Windows dışında en iyi çaba notu döndür
			if (process.platform !== 'win32') {
				return jsonResult({
					ok: false,
					recording: false,
					note: 'record_start requires Windows (win32). '
						+ 'On this platform, use macro_save with an explicit actions list instead. '
						+ 'Example: macro_save({ name: "my-macro", actions: [...] })',
				});
			}

			const sanitized = sanitizeMacroName(name);
			const dir = ensureMacroDir();
			const controlPath = getControlFilePath();

			// Mevcut kaydı kontrol et — bayat/ölü kayıt kurtarma
			const existing = loadRecordingState();
			if (existing !== null) {
				if (isProcessAlive(existing.pid)) {
					throw new Error(`A recording is already in progress (macro: "${existing.name}", started: ${existing.started_at}). `
						+ 'Call record_stop first to save or discard it.');
				}

				// Ölü işlem — bayat kontrol dosyasını temizle
				cleanupRecording(existing);
			}

			// Geçici dosya yolları
			const eventsFile = join(dir, `.recording_events_${Date.now()}.jsonl`);
			const sentinelFile = join(dir, `.recording_stop_${Date.now()}.sentinel`);

			// Boş events dosyası oluştur
			writeFileSync(eventsFile, '', 'utf8');

			// PowerShell kaydedici betiği oluştur
			const script = buildRecorderScript(eventsFile, sentinelFile, captureMoves);

			// Ayrılmış arka plan işlemi olarak başlat
			const child = spawn(
				'powershell.exe',
				['-NonInteractive', '-NoProfile', '-Command', script],
				{detached: true, stdio: 'ignore'},
			);
			child.unref();

			const pid = child.pid ?? 0;

			// Kontrol dosyasını yaz
			const state: RecordingState = {
				name: sanitized,
				pid,
				eventsFile,
				sentinelFile,
				started_at: new Date().toISOString(),
				capture_moves: captureMoves,
			};
			writeFileSync(controlPath, JSON.stringify(state, null, 2), 'utf8');

			auditLog({tool: 'record_start', outcome: 'allowed', detail: `name=${sanitized}`});

			return jsonResult({
				ok: true,
				name: sanitized,
				recording: true,
				hint: 'Perform the actions now, then call record_stop. '
					+ 'Only clicks and key presses are captured; complex gestures may be missed. '
					+ 'Best-effort only: rapid input or non-printable characters may not be captured accurately.',
			});
		},
	);

	// ── record_stop ───────────────────────────────────────────────────────────
	server.registerTool(
		'record_stop',
		{
			title: 'Stop Recording',
			description: 'Stop an active recording session and save the captured input as a named macro (Windows only). '
				+ 'Best-effort: review the macro with macro_run dry_run:true before running.',
			inputSchema: z.object({
				description: z.string().optional().describe('Optional description for the saved macro.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {description} = args as {description?: string};

			assertActionAllowed('record_stop');

			if (process.platform !== 'win32') {
				return jsonResult({
					ok: false,
					note: 'record_stop requires Windows (win32). Use macro_save with an explicit actions list instead.',
				});
			}

			const state = loadRecordingState();
			if (state === null) {
				throw new Error('No active recording found. '
					+ 'Call record_start first, or the recording may have been lost after a server restart.');
			}

			// Sentinel dosyasını oluştur → poller durur
			try {
				writeFile(state.sentinelFile, 'stop');
			} catch {/* ignore */}

			// Pollerın flush etmesi için kısa bekleme
			await sleep(300);

			// Olayları oku
			let lines: string[] = [];
			try {
				if (existsSync(state.eventsFile)) {
					lines = readFileSync(state.eventsFile, 'utf8').split('\n');
				}
			} catch {
				lines = [];
			}

			const rawEvents = parseRecorderLines(lines);

			// Koordinat dönüşüm ölçeğini hesapla (fiziksel → API görüntü alanı)
			let dpiScale = 1;
			let apiScale = 1;
			try {
				// Win32'de nut-js mantıksal piksel döndürür
				const logicalWidth = await screen.width();
				const logicalHeight = await screen.height();
				apiScale = getSizeToApiScale(logicalWidth, logicalHeight);
				// Fiziksel piksel / mantıksal piksel = DPI ölçeği
				// GetCursorPos fiziksel piksel döndürür; nut-js.screen mantıksal piksel
				// Windows'ta standart DPI 96 (scale=1.0), 150% = 1.5, vb.
				// process.env.COMPUTER_USE_DPI_SCALE geçersiz kılma için kullanılabilir
				const envDpi = process.env.COMPUTER_USE_DPI_SCALE;
				dpiScale = envDpi !== undefined ? parseFloat(envDpi) || 1 : 1;
			} catch {
				// Ölçek alınamazsa varsayılan 1 kullan
			}

			const convert = (p: {x: number; y: number}) =>
				physicalToApiCoordinate(p, dpiScale, apiScale);

			const actions = eventsToActions(rawEvents, convert);

			// Temizle
			cleanupRecording(state);

			if (actions.length === 0) {
				return jsonResult({
					ok: false,
					name: state.name,
					note: 'No actions were captured. The recording may have been too short, '
						+ 'or no clicks/keys were detected. Use macro_save to define actions manually.',
				});
			}

			// Makroyu kaydet
			const dir = ensureMacroDir();
			const filePath = join(dir, `${state.name}.json`);

			const macro: Macro = {
				name: state.name,
				created_at: state.started_at,
				...(description !== undefined ? {description} : {}),
				actions,
			};

			writeFileSync(filePath, JSON.stringify(macro, null, 2), 'utf8');

			auditLog({
				tool: 'record_stop', outcome: 'allowed',
				detail: `name=${state.name}, actions=${actions.length}`,
			});

			return jsonResult({
				ok: true,
				name: state.name,
				action_count: actions.length,
				path: filePath,
				note: 'Recording saved. Best-effort capture: some rapid keystrokes or gestures may be missing. '
					+ 'Review with macro_run dry_run:true before running, and edit with macro_save overwrite:true if needed.',
			});
		},
	);
}
