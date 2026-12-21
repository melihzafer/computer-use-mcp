import {errorMessage, toolError} from '../core/errors.js';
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
import {loadPolicy} from '../policy/engine.js';
import {encodePowerShellCommand, PS_ARGS_ENV_VAR, runPowerShellJson} from '../platform/win/ps.js';
import {jsonResult} from '../utils/response.js';
import {resolveDpiScale} from './computer.helpers.js';
import {physicalScreenshotFrame, readPrimaryDisplayScale} from './screenspace.helpers.js';
import type {Frame} from '../core/screenspace.js';
import {ActionEnum, executeComputerAction} from './computer.execute.js';
import {showNotification, attributedTitle} from './notify.js';
import {
	sanitizeMacroName,
	parseMacroFile,
	macroSummary,
	physicalToApiCoordinate,
	parseRecorderLines,
	eventsToActions,
	buildRecorderScript,
	clampRecordingDurationMs,
	isRecordingEnabled,
	resolveForegroundApp,
	MAX_RECORDING_DURATION_MS,
	RECORDING_ENABLE_ENV,
	resolveUniqueMacroName,
	type Macro,
	type RecorderConfig,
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

/**
 * Placeholder extents for the 1:1 fallback frame in record_stop. The
 * conversion only reads frame.scale and frame.origin; these exist solely
 * so createFrame's geometric validation passes when the real nut-js dims
 * could not be read.
 */
const FALLBACK_LOGICAL_WIDTH = 1920;
const FALLBACK_LOGICAL_HEIGHT = 1080;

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
	max_duration_ms: number;
	target_pid: number;
	active_app: string;
};

/** İlk çağrıda Add-Type derlemesi yavaş olabilir; varsayılan 10 sn yerine 20 sn. */
const ACTIVE_APP_TIMEOUT_MS = 20_000;

/**
 * STATIC script — kayıt başlarken ön plandaki pencerenin PID/adi alınır.
 * Bu PID recorder'a geçirilir ve olaylar yalnızca o uygulama öndeyken yakalanır.
 */
const ACTIVE_APP_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CUActiveWindow {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
$hwnd = [CUActiveWindow]::GetForegroundWindow()
$foregroundPid = [uint32]0
[CUActiveWindow]::GetWindowThreadProcessId($hwnd, [ref]$foregroundPid) | Out-Null
$name = $null
if ($foregroundPid -gt 0) {
    $proc = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$foregroundPid) -ErrorAction SilentlyContinue
    if ($proc) { $name = [string]$proc.Name }
}
$payload = [pscustomobject]@{ pid = [int]$foregroundPid; name = $name }
Write-Output '<<CU_PS_JSON_BEGIN_V1>>'
Write-Output (ConvertTo-Json $payload -Compress -Depth 5)
Write-Output '<<CU_PS_JSON_END_V1>>'
`;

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

/** Kaydedici hazır işaretini yazana (veya süreç ölene / süre dolana) kadar bekler. */
async function waitForRecorderReady(readyFile: string, pid: number, timeoutMs = 30_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(readyFile)) {
			return true;
		}

		if (pid > 0 && !isProcessAlive(pid)) {
			return false;
		}

		// eslint-disable-next-line no-await-in-loop -- sıralı yoklama bilinçli
		await sleep(100);
	}

	return false;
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
	for (const p of [state.eventsFile, `${state.eventsFile}.ready`, state.sentinelFile, getControlFilePath()]) {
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
					const errorMsg = errorMessage(err);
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
			description: 'Start a KEYSTROKE LOGGER as a macro (Windows, opt-in). Requires COMPUTER_USE_ENABLE_RECORDING=1 (or true) / enableRecording in the policy. '
				+ 'Records mouse clicks and key presses in the application that is focused at start time — NO screenshots are taken. '
				+ 'Switching to another app pauses capture. A visible desktop notification marks the session, which ends automatically '
				+ 'after at most 5 minutes. Stop and save with record_stop.',
			inputSchema: z.object({
				name: z.string().min(1).describe('Name to save the macro under when record_stop is called.'),
				capture_moves: z.boolean().optional()
					.describe('Also capture mouse move events (default false — very noisy).'),
				max_duration_ms: z.number().optional()
					.describe('Optional timeout in milliseconds, capped at 300000 (5 min). Recording stops automatically at this limit.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {
				name,
				capture_moves: captureMoves = false,
				max_duration_ms: maxDurationMs,
			} = args as {
				name: string;
				capture_moves?: boolean;
				max_duration_ms?: number;
			};

			assertActionAllowed('record_start');

			// Opt-in gate — bu bir keystroke logger'dır; açıkça etkinleştirilmelidir.
			// Politika değeri (env/dosya/profil birleşimi) veya env '1'/'true' kabul
			// edilir; assertActionAllowed ile aynı sonucu verir.
			if (!isRecordingEnabled(loadPolicy().policy.enableRecording) && !isRecordingEnabled(process.env[RECORDING_ENABLE_ENV])) {
				throw new Error('record_start is disabled. It is a keystroke logger (key presses and clicks in the active app; no screenshots) '
					+ `and must be explicitly enabled (${RECORDING_ENABLE_ENV}=1 or true in the server environment, `
					+ 'or enableRecording in the policy file). '
					+ 'Use macro_save with an explicit actions list instead.');
			}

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
			const durationMs = clampRecordingDurationMs(maxDurationMs);

			// Kayıt yalnızca başlangıçtaki ön plandaki uygulamayla sınırlıdır.
			// Arama geçici hatalarda (zaman aşımı, odak kısa süreliğine masaüstünde)
			// yeniden denenir; yine bulunamazsa fail-closed: global (kapsamsız)
			// keylogger başlatılmaz ve sebep açıkça bildirilir.
			const foreground = await resolveForegroundApp(async () => runPowerShellJson<{pid?: number; name?: string | null}>(
				ACTIVE_APP_SCRIPT,
				undefined,
				{timeout: ACTIVE_APP_TIMEOUT_MS},
			));
			if (!foreground.ok) {
				throw new Error('Could not determine the active application '
					+ `(${foreground.reason}). Refusing to start an unscoped keystroke logger. `
					+ 'Focus an application window and retry.');
			}

			const targetPid = foreground.pid;
			const activeApp = foreground.name;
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

			// STATIC script + CU_ARGS: yollar/PID/süre betik metnine girmez.
			const config: RecorderConfig = {
				eventsFile,
				sentinelFile,
				captureMoves,
				maxDurationMs: durationMs,
				targetPid,
				readyFile: `${eventsFile}.ready`,
			};
			const script = buildRecorderScript();
			const recorderEnv: NodeJS.ProcessEnv = {
				...process.env,
				[PS_ARGS_ENV_VAR]: Buffer.from(JSON.stringify([config]), 'utf8').toString('base64'),
			};

			// Arka plan işlemi olarak başlat; spawn hatasını bekle. NOT: detached:true
			// KULLANMA — Windows'ta konsolsuz (DETACHED_PROCESS) powershell.exe
			// betiği hiç çalıştırmadan çıkar ve kayıt sessizce boş kalır.
			const childPid = await new Promise<number>((resolve, reject) => {
				let settled = false;
				const child = spawn(
					'powershell.exe',
					['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
					{stdio: 'ignore', windowsHide: true, env: recorderEnv},
				);
				child.once('error', (err: Error) => {
					if (settled) {
						return;
					}

					settled = true;
					reject(new Error(`Could not start the recorder: ${err.message}`));
				});
				child.once('spawn', () => {
					if (settled) {
						return;
					}

					settled = true;
					child.unref();
					resolve(child.pid ?? 0);
				});
			});

			// Add-Type derlemesi saniyeler sürebilir; kayıt gerçekten izlemeye başlayana
			// kadar bekle, yoksa kullanıcının ilk girdileri kaçar.
			const recorderReady = await waitForRecorderReady(config.readyFile ?? '', childPid);
			if (!recorderReady) {
				// Süreç ölmüş ya da hiç hazır olmamış: "recording:true" demek sessizce
				// boş kayıt demektir. Temizle ve gerçek sebebi bildir.
				let detail = '';
				try {
					detail = readFileSync(`${eventsFile}.err`, 'utf8').trim().slice(0, 300);
				} catch {/* hata dosyası yok */}

				try {
					if (childPid > 0 && isProcessAlive(childPid)) {
						process.kill(childPid);
					}
				} catch {/* ignore */}

				for (const p of [eventsFile, `${eventsFile}.ready`, `${eventsFile}.err`, sentinelFile]) {
					try {
						if (existsSync(p)) {
							unlinkSync(p);
						}
					} catch {/* ignore */}
				}

				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'BACKEND_UNAVAILABLE',
					`The recorder process did not start capturing input${detail === '' ? '' : ` (${detail})`}.`,
					{hint: 'Nothing was recorded. Retry record_start; if it keeps failing, check that powershell.exe can run scripts (execution policy / AV).'},
				);
			}

			// Kontrol dosyasını yaz
			const state: RecordingState = {
				name: sanitized,
				pid: childPid,
				eventsFile,
				sentinelFile,
				started_at: new Date().toISOString(),
				capture_moves: captureMoves,
				max_duration_ms: durationMs,
				target_pid: targetPid,
				active_app: activeApp,
			};
			writeFileSync(controlPath, JSON.stringify(state, null, 2), 'utf8');

			// Görünür bildirim: kullanıcı kaydın aktif olduğunu bilsin.
			// F6: başlık attributedTitle() ile öneklanir — bildirim bu
			// sunucudan geldiği açıkça belli olsun (showNotification
			// attribution eklemez).
			let notification = 'desktop notification unavailable';
			try {
				const notice = await showNotification(
					attributedTitle('Recording active'),
					`Recording "${sanitized}" in ${activeApp} for up to ${Math.round(durationMs / 1000)}s. `
					+ 'Keystrokes and clicks only — no screenshots. Switch apps to pause capture; call record_stop to finish.',
				);
				notification = notice.ok ? `visible desktop notification shown (${notice.method})` : (notice.note ?? 'notification failed');
			} catch {
				// Bildirim en iyi çabadır; kaydı engellemez
			}

			auditLog({tool: 'record_start', outcome: 'allowed', detail: `name=${sanitized}`});

			return jsonResult({
				ok: true,
				name: sanitized,
				recording: true,
				scope: {process_id: targetPid, application: activeApp},
				max_duration_ms: durationMs,
				recorder_ready: recorderReady,
				notification,
				hint: 'This is a KEYSTROKE LOGGER: it captures clicks and key presses in the focused app only — NO screenshots. '
					+ `It stops automatically after ${Math.round(durationMs / 1000)}s. Call record_stop to save. `
					+ 'Best-effort: rapid input or non-printable characters may be missed. '
					+ 'Passwords typed in the scoped app may be captured — review the macro before replaying.',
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

			// Koordinat dönüşüm frame'i (M3.6): GetCursorPos FİZİKSEL masaüstü
			// pikseli yazar; görüntü uzayına çevrim tek doğrusal eşlemeyle
			// yapılır — physicalScreenshotFrame (frame.scale = apiScale/dpiScale,
			// v1'in "dpi'ya böl × api ölçekle" zinciriyle özdeş değerler).
			// apiScale varsayılanı frame kurucusunun içinde bütçe ölçeğinden
			// gelir; bu dosyada ikinci bir ölçek kopyası yoktur.
			let frame: Frame;
			try {
				// Win32'de nut-js mantıksal piksel döndürür
				const logicalWidth = await screen.width();
				const logicalHeight = await screen.height();
				// resolveDpiScale: COMPUTER_USE_DPI_SCALE override'u önce,
				// sonra OS'in birincil monitör ölçeği (listWindowsDisplays),
				// sonra 1.
				const dpiScale = resolveDpiScale(
					process.env.COMPUTER_USE_DPI_SCALE,
					await readPrimaryDisplayScale(),
				);
				frame = physicalScreenshotFrame({
					logicalWidth,
					logicalHeight,
					dpiScale,
					capturedAt: Date.now(),
				});
			} catch {
				// Ölçek alınamazsa varsayılan 1:1 kullan — v1 davranışı
				frame = physicalScreenshotFrame({
					logicalWidth: FALLBACK_LOGICAL_WIDTH,
					logicalHeight: FALLBACK_LOGICAL_HEIGHT,
					apiScale: 1,
					dpiScale: 1,
					capturedAt: Date.now(),
				});
			}

			const convert = (p: {x: number; y: number}) =>
				physicalToApiCoordinate(p, frame);

			const actions = eventsToActions(rawEvents, convert);

			// Temizle
			cleanupRecording(state);

			// Görünür bildirim: kayıt sona erdi (en iyi çaba; F6 attribution)
			try {
				await showNotification(
					attributedTitle('Recording stopped'),
					`Recording "${state.name}" finished with ${actions.length} action(s).`,
				);
			} catch {
				// Bildirim en iyi çabadır
			}

			if (actions.length === 0) {
				return jsonResult({
					ok: false,
					name: state.name,
					note: 'No actions were captured. The recording may have been too short, '
						+ 'or no clicks/keys were detected. Use macro_save to define actions manually.',
				});
			}

			// Makroyu kaydet — asla üzerine yazma; çakışan isimlere otomatik suffix ekle
			const dir = ensureMacroDir();
			const unique = resolveUniqueMacroName(
				state.name,
				(candidate) => existsSync(join(dir, `${candidate}.json`)),
			);
			const filePath = join(dir, `${unique.name}.json`);

			const macro: Macro = {
				name: unique.name,
				created_at: state.started_at,
				...(description !== undefined ? {description} : {}),
				actions,
			};

			writeFileSync(filePath, JSON.stringify(macro, null, 2), 'utf8');

			auditLog({
				tool: 'record_stop', outcome: 'allowed',
				detail: `name=${unique.name}, actions=${actions.length}`,
			});

			const elapsedMs = Date.now() - Date.parse(state.started_at);
			const reachedLimit = Number.isFinite(elapsedMs)
				&& elapsedMs >= (typeof state.max_duration_ms === 'number' ? state.max_duration_ms : MAX_RECORDING_DURATION_MS);

			return jsonResult({
				ok: true,
				name: unique.name,
				...(unique.suffix > 0 ? {renamed_from: state.name} : {}),
				action_count: actions.length,
				path: filePath,
				...(reachedLimit ? {note: 'The recording reached its maximum duration and stopped automatically.'} : {}),
				hint: 'Best-effort capture: some rapid keystrokes or gestures may be missing. '
					+ 'Review with macro_run dry_run:true before running, and edit with macro_save overwrite:true if needed.',
			});
		},
	);
}
