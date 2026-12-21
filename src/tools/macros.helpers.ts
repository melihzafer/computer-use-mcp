/**
 * Pure helpers for the macros tool.
 * NO @nut-tree-fork/nut-js imports — fully unit-testable without native modules.
 */

import {desktopToImage, type Frame} from '../core/screenspace.js';

// ─── Macro file schema ────────────────────────────────────────────────────────

export type MacroAction = {
	action: string;
	coordinate?: [number, number];
	text?: string;
	duration?: number;
	start_coordinate?: [number, number];
	region?: [number, number, number, number];
	display?: number;
};

export type Macro = {
	name: string;
	created_at: string;
	description?: string;
	actions: MacroAction[];
};

export type MacroSummary = {
	name: string;
	action_count: number;
	description?: string;
	created_at: string;
};

// ─── Name sanitization ────────────────────────────────────────────────────────

/**
 * İzin verilen karakterler: harf, rakam, boşluk, alt çizgi, tire.
 * Path traversal saldırılarını tamamen engeller.
 *
 * Rules:
 * 1. Strip any character that is not [A-Za-z0-9 _-]
 * 2. Trim surrounding whitespace
 * 3. Reject if empty after sanitize
 * 4. Hard-reject BEFORE sanitize if raw name contains path-traversal chars:
 *    '/', '\', '..', drive letters (X:), null bytes
 *    so we fail loudly instead of silently mangling the name.
 */
export function sanitizeMacroName(raw: string): string {
	// Null byte kontrolü
	if (raw.includes('\0')) {
		throw new Error('Macro name must not contain null bytes. Use a simple name like "my-macro".');
	}

	// Path traversal hard-reject: slash, backslash, drive letter (C:)
	if (raw.includes('/') || raw.includes('\\')) {
		throw new Error(`Macro name must not contain path separators ('/' or '\\'). Got: "${raw}". Use a simple name like "my-macro".`);
	}

	if (/[A-Za-z]:/.test(raw)) {
		throw new Error(`Macro name must not contain drive letters (e.g. "C:"). Got: "${raw}". Use a simple name like "my-macro".`);
	}

	// '..' her yerde yasaklı
	if (raw.includes('..')) {
		throw new Error(`Macro name must not contain '..' (path traversal). Got: "${raw}". Use a simple name like "my-macro".`);
	}

	// İzin verilen karakterlere süzgeç
	const sanitized = raw.replace(/[^A-Za-z0-9 _-]/g, '').trim();

	if (sanitized.length === 0) {
		throw new Error(`Macro name "${raw}" is empty after sanitization (allowed characters: A-Z a-z 0-9 space _ -). Provide a descriptive name like "open-browser" or "login_flow".`);
	}

	// Son güvenlik: çıktı yalnızca izin verilen karakterleri içermeli
	if (!/^[A-Za-z0-9 _-]+$/.test(sanitized)) {
		throw new Error(`Macro name contains invalid characters after sanitization. Got: "${sanitized}". Allowed: A-Z a-z 0-9 space _ -`);
	}

	return sanitized;
}

// ─── Macro file validation ────────────────────────────────────────────────────

function isValidIso8601(value: unknown): value is string {
	if (typeof value !== 'string') {
		return false;
	}

	const d = new Date(value);
	return !isNaN(d.getTime());
}

/**
 * Makro JSON dosyasını doğrular ve tip-güvenli Macro nesnesine dönüştürür.
 * validActionNames: ActionEnum değerlerinin string seti (nut-js'e bağımlılıktan kaçınmak için dışarıdan geçirilir)
 */
export function parseMacroFile(raw: unknown, validActionNames: ReadonlySet<string>): Macro {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		throw new Error('Macro file is malformed: expected a JSON object at the top level.');
	}

	const obj = raw as Record<string, unknown>;

	if (typeof obj.name !== 'string' || obj.name.trim().length === 0) {
		throw new Error('Macro file is malformed: "name" must be a non-empty string.');
	}

	if (!isValidIso8601(obj.created_at)) {
		throw new Error('Macro file is malformed: "created_at" must be an ISO 8601 date string.');
	}

	if (obj.description !== undefined && typeof obj.description !== 'string') {
		throw new Error('Macro file is malformed: "description" must be a string if present.');
	}

	if (!Array.isArray(obj.actions)) {
		throw new Error('Macro file is malformed: "actions" must be an array.');
	}

	if ((obj.actions as unknown[]).length === 0) {
		throw new Error('Macro file is malformed: "actions" must contain at least one action.');
	}

	validateActions(obj.actions as unknown[], validActionNames);

	return {
		name: obj.name,
		created_at: obj.created_at,
		...(obj.description !== undefined ? {description: obj.description} : {}),
		actions: obj.actions as MacroAction[],
	};
}

/**
 * Her aksiyonun geçerli bir action alanına sahip olduğunu doğrular.
 */
export function validateActions(actions: unknown[], validActionNames: ReadonlySet<string>): void {
	for (let i = 0; i < actions.length; i++) {
		const step = actions[i];
		if (typeof step !== 'object' || step === null || Array.isArray(step)) {
			throw new Error(`Action at index ${i} is not an object.`);
		}

		const stepObj = step as Record<string, unknown>;
		if (typeof stepObj.action !== 'string') {
			throw new Error(`Action at index ${i} is missing the "action" string field.`);
		}

		const actionName = stepObj.action;
		if (!validActionNames.has(actionName)) {
			throw new Error(`Action at index ${i} has unknown action type "${actionName}". Valid actions: ${[...validActionNames].join(', ')}.`);
		}
	}
}

// ─── Macro summary ────────────────────────────────────────────────────────────

export function macroSummary(macro: Macro): MacroSummary {
	return {
		name: macro.name,
		action_count: macro.actions.length,
		...(macro.description !== undefined ? {description: macro.description} : {}),
		created_at: macro.created_at,
	};
}

// ─── Recording policy (pure, testable) ───────────────────────────────────────

export const RECORDING_ENABLE_ENV = 'COMPUTER_USE_ENABLE_RECORDING';

/**
 * record_start kapısı. Politika motorunun çözümlenmiş `enableRecording`
 * değerini (boolean) veya ham env değerini ('1' / 'true', büyük-küçük harf
 * ve boşluk duyarsız) kabul eder; böylece policy kapısı (assertActionAllowed)
 * ile bu ikinci kapı aynı sonucu verir. MCPB manifest'i boolean'ı "true"
 * olarak gönderdiği için yalnızca '1' kabul etmek kullanıcı ayarını yok sayıyordu.
 */
export function isRecordingEnabled(value: boolean | string | undefined): boolean {
	if (typeof value === 'boolean') {
		return value;
	}

	if (typeof value !== 'string') {
		return false;
	}

	const v = value.trim().toLowerCase();
	return v === '1' || v === 'true';
}

// ─── Foreground app lookup (pure, injectable) ────────────────────────────────

export type ForegroundAppResult =
	| {ok: true; pid: number; name: string}
	| {ok: false; reason: string};

export type ForegroundAppLookup = () => Promise<{pid?: number; name?: string | null} | null | undefined>;

/**
 * Ön plandaki uygulamanın PID/adını bulur; geçici hatalarda (PowerShell
 * zaman aşımı, odağın kısa süreliğine masaüstünde olması) birkaç kez dener.
 * ASLA fırlatmaz — sonucu {ok:false, reason} olarak döndürür; çağıran
 * anlaşılır bir hata verir. PID yine de bulunamazsa kapsamsız keylogger
 * başlatılmaz (fail-closed güvenlik kararı korunur).
 */
export async function resolveForegroundApp(
	lookup: ForegroundAppLookup,
	options: {attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<unknown>} = {},
): Promise<ForegroundAppResult> {
	const attempts = Math.max(1, options.attempts ?? 3);
	const delayMs = options.delayMs ?? 300;
	const sleep = options.sleep ?? (async (ms: number) => new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	}));
	let reason = 'unknown error';

	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			// eslint-disable-next-line no-await-in-loop -- sequential retry is intentional
			const active = await lookup();
			const pid = Number(active?.pid ?? 0) || 0;
			if (pid > 0) {
				const name = typeof active?.name === 'string' && active.name !== '' ? active.name : 'unknown app';
				return {ok: true, pid, name};
			}

			reason = 'no foreground window process was reported (focus may be on the desktop or a transient shell window)';
		} catch (error: unknown) {
			reason = `foreground lookup failed: ${error instanceof Error ? error.message : String(error)}`;
		}

		if (attempt < attempts) {
			// eslint-disable-next-line no-await-in-loop -- sequential retry is intentional
			await sleep(delayMs);
		}
	}

	return {ok: false, reason};
}

/** Kaydın azami süresi (5 dakika). Daha uzun kayıtlar bu değere kırpılır. */
export const MAX_RECORDING_DURATION_MS = 5 * 60 * 1000;

/**
 * İstenen kayıt süresini doğrular ve azami süreye kırpar.
 * Geçersiz/eksik değerler varsayılan azami süreyi kullanır.
 */
export function clampRecordingDurationMs(requested: number | undefined): number {
	if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
		return MAX_RECORDING_DURATION_MS;
	}

	return Math.min(MAX_RECORDING_DURATION_MS, Math.floor(requested));
}

/**
 * record_stop'un mevcut bir makroyu üzerine yazmaması için benzersiz isim bulur.
 * `base.json` varsa `base-2.json`, `base-3.json`, ... denenir.
 */
export function resolveUniqueMacroName(
	base: string,
	exists: (candidate: string) => boolean,
): {name: string; suffix: number} {
	if (!exists(base)) {
		return {name: base, suffix: 0};
	}

	for (let suffix = 2; suffix <= 1000; suffix++) {
		const candidate = `${base}-${suffix}`;
		if (!exists(candidate)) {
			return {name: candidate, suffix};
		}
	}

	throw new Error(`Could not find a free macro name for "${base}" after 1000 attempts.`);
}

// ─── Coordinate conversion ────────────────────────────────────────────────────

export type Point = {x: number; y: number};
export type CoordinateConverter = (physical: Point) => Point;

/**
 * Fiziksel ekran piksellerini (GetCursorPos) API görüntü koordinatlarına çevirir.
 *
 * M3.6: dönüşüm core/screenspace frame'i üzerinden — frame.scale, görüntü
 * pikselinin fiziksel masaüstü birimine oranıdır (physicalScreenshotFrame:
 * apiScale / dpiScale). v1'in elle "dpi'ya böl × api ölçekle" zinciri bu tek
 * doğrusal eşlemeye indirgendi; değerler v1 ile özdeş. Negatif kökenli
 * monitörler frame.origin'den gelir.
 *
 * Frame, çağıranın ölçtüğü geometriden physicalScreenshotFrame ile kurulur
 * (bkz. macros.ts record_stop).
 */
export function physicalToApiCoordinate(
	physical: Point,
	frame: Frame,
): Point {
	const image = desktopToImage(physical, frame);
	return {
		x: Math.round(image.x),
		y: Math.round(image.y),
	};
}

// ─── Raw recorder events ──────────────────────────────────────────────────────

export type RawMouseEvent = {
	type: 'left_click' | 'right_click' | 'middle_click' | 'mouse_move';
	x: number;
	y: number;
	ts: number;
};

export type RawKeyEvent = {
	type: 'keydown' | 'keyup';
	key: string; // tek karakter veya özel tuş adı ('Return', 'BackSpace', vb.)
	ts: number;
};

export type RawEvent = RawMouseEvent | RawKeyEvent;

// Kaydedici JSONL'dan çıkan ham olay satırını temsil eder
export type RecorderLine = Record<string, unknown>;

/**
 * JSONL satırlarını RawEvent dizisine dönüştürür.
 * Tanınamayan satırlar sessizce atlanır.
 */
export function parseRecorderLines(lines: string[]): RawEvent[] {
	const events: RawEvent[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}

		try {
			const obj = JSON.parse(trimmed) as RecorderLine;
			const t = obj.type;
			if (
				(t === 'left_click' || t === 'right_click' || t === 'middle_click' || t === 'mouse_move')
				&& typeof obj.x === 'number'
				&& typeof obj.y === 'number'
			) {
				events.push({
					type: t,
					x: obj.x,
					y: obj.y,
					ts: typeof obj.ts === 'number' ? obj.ts : 0,
				});
			} else if ((t === 'keydown' || t === 'keyup') && typeof obj.key === 'string') {
				events.push({
					type: t,
					key: obj.key,
					ts: typeof obj.ts === 'number' ? obj.ts : 0,
				});
			}
		} catch {
			// Geçersiz JSON satırını atla
		}
	}

	return events;
}

// Tek karakter mi? (type aksiyonuna birleştirme için)
function isSinglePrintableChar(key: string): boolean {
	return key.length === 1 && key >= ' ' && key !== '\x7f';
}

/**
 * BackSpace tuşunu işler: son type aksiyonundan karakter çıkar veya key aksiyonu ekler.
 */
function applyBackSpace(actions: MacroAction[]): void {
	const last = actions[actions.length - 1];
	if (last?.action === 'type' && last.text && last.text.length > 1) {
		last.text = last.text.slice(0, -1);
	} else if (last?.action === 'type' && last.text?.length === 1) {
		actions.pop();
	} else {
		actions.push({action: 'key', text: 'BackSpace'});
	}
}

/**
 * Ham kayıt olaylarını makro aksiyonlarına dönüştürür.
 * - Ardışık karakter tuşlarını tek bir `type` aksiyonuna birleştirir
 * - Özel tuşlar → `key` aksiyonu
 * - Tıklamalar → koordinatlı tıklama aksiyonu
 * - Fare hareketi → mouse_move aksiyonu
 * - convert: fiziksel koordinatları API koordinat uzayına dönüştürür
 */
export function eventsToActions(
	events: RawEvent[],
	convert: CoordinateConverter,
): MacroAction[] {
	const actions: MacroAction[] = [];
	let charBuffer = '';

	function flushChars() {
		if (charBuffer.length > 0) {
			actions.push({action: 'type', text: charBuffer});
			charBuffer = '';
		}
	}

	for (const ev of events) {
		if (ev.type === 'keydown') {
			const {key} = ev;
			if (isSinglePrintableChar(key)) {
				charBuffer += key;
			} else {
				// Özel tuş: önce char buffer'ı boşalt
				flushChars();
				if (key === 'BackSpace' && actions.length > 0) {
					// En iyi çaba: önceki type aksiyonundan son karakteri çıkar
					applyBackSpace(actions);
				} else {
					actions.push({action: 'key', text: key});
				}
			}
		} else if (ev.type === 'keyup') {
			// keyup olaylarını yoksay — zaten keydown üzerinden işliyoruz
		} else if (ev.type === 'mouse_move') {
			const {x, y} = ev;
			flushChars();
			const converted = convert({x, y});
			actions.push({action: 'mouse_move', coordinate: [converted.x, converted.y]});
		} else {
			// Tıklama olayı
			const {type, x, y} = ev as RawMouseEvent;
			flushChars();
			const converted = convert({x, y});
			actions.push({action: type, coordinate: [converted.x, converted.y]});
		}
	}

	// Kalan karakter tamponunu boşalt
	flushChars();

	return actions;
}

// ─── Recorder PowerShell script (STATIC) ──────────────────────────────────────

/** Recorder'a CU_ARGS ile geçirilen yapılandırma. */
export type RecorderConfig = {
	eventsFile: string;
	sentinelFile: string;
	captureMoves: boolean;
	maxDurationMs: number;
	targetPid: number;
	/** Add-Type derlemesi bitince betiğin yazdığı hazır işareti (opsiyonel). */
	readyFile?: string;
};

/**
 * Arka plan PowerShell kaydedici betiğini döndürür.
 *
 * Betik TAMAMEN STATİKTİR: dosya yolları, hedef PID, capture ayarı ve azami
 * süre TS tarafından betik metnine ASLA interpolate edilmez; hepsi CU_ARGS
 * (base64 UTF-8 JSON) üzerinden okunur.
 *
 * Bu bir KİSTROKE LOGGER'dır: ekran görüntüsü ALMAZ. Yalnızca fare tıklamaları
 * ve tuş basışlarını JSONL olarak yazar. Olaylar, kayıt başladığında öneki
 * olan pencereye (targetPid) göre süzülür: başka bir uygulamaya geçildiğinde
 * olaylar kaydedilmez. Ayrıca maxDurationMs süresi dolunca kendiliğinden durur.
 */
export function buildRecorderScript(): string {
	return `
# stdio:ignore işlemde konsol handle'ı olmayabilir; atama "handle is invalid"
# ile betiği başlamadan öldürürdü. Başarısız olursa yut.
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { $null = $_ }
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
$cfg = $cuArgs[0]
$eventsFile = [string]$cfg.eventsFile
$sentinelFile = [string]$cfg.sentinelFile
$captureMoves = [bool]$cfg.captureMoves
$maxMs = [int]$cfg.maxDurationMs
$targetPid = [int]$cfg.targetPid
$readyFile = [string]$cfg.readyFile

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class Win32Input {
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
}
'@

function Write-Event($obj) {
    $json = ConvertTo-Json $obj -Compress
    Add-Content -Path $eventsFile -Value $json -Encoding UTF8
}

# Yalnızca kayıt başladığındaki ön plandaki uygulama aktifken olay yakala
function Test-TargetFocus {
    if ($targetPid -le 0) { return $false }
    $hwnd = [Win32Input]::GetForegroundWindow()
    $foregroundPid = [uint32]0
    [Win32Input]::GetWindowThreadProcessId($hwnd, [ref]$foregroundPid) | Out-Null
    return ([int]$foregroundPid -eq $targetPid)
}

# Add-Type derlemesi bitti: sunucuya "artık girdiyi izliyorum" de.
if ($readyFile) { Set-Content -Path $readyFile -Value 'ready' -Encoding ASCII }

$startTime = Get-Date
$deadline = $startTime.AddMilliseconds($maxMs)
$prevLeft   = 0
$prevRight  = 0
$prevMiddle = 0
$prevPos    = $null
$prevKeys   = @{}

# Özel tuşlar
$specialKeys = @{
    0x08 = 'BackSpace'; 0x09 = 'Tab'; 0x0D = 'Return'; 0x1B = 'Escape';
    0x2E = 'Delete'; 0x25 = 'Left'; 0x27 = 'Right'; 0x26 = 'Up'; 0x28 = 'Down';
    0x70 = 'F1'; 0x71 = 'F2'; 0x72 = 'F3'; 0x73 = 'F4'; 0x74 = 'F5';
    0x75 = 'F6'; 0x76 = 'F7'; 0x77 = 'F8'; 0x78 = 'F9'; 0x79 = 'F10';
    0x7A = 'F11'; 0x7B = 'F12'
}

try {
    while ($true) {
        if (Test-Path $sentinelFile) { break }
        if ((Get-Date) -ge $deadline) { break }
        if (-not (Test-TargetFocus)) {
            Start-Sleep -Milliseconds 50
            continue
        }

        $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

        # Sol tıklama
        $left = [Win32Input]::GetAsyncKeyState(0x01)
        if (($left -band 1) -and -not $prevLeft) {
            $pt = New-Object Win32Input+POINT
            [Win32Input]::GetCursorPos([ref]$pt) | Out-Null
            Write-Event @{ type='left_click'; x=$pt.X; y=$pt.Y; ts=$ts }
        }
        $prevLeft = ($left -band 1)

        # Sağ tıklama
        $right = [Win32Input]::GetAsyncKeyState(0x02)
        if (($right -band 1) -and -not $prevRight) {
            $pt = New-Object Win32Input+POINT
            [Win32Input]::GetCursorPos([ref]$pt) | Out-Null
            Write-Event @{ type='right_click'; x=$pt.X; y=$pt.Y; ts=$ts }
        }
        $prevRight = ($right -band 1)

        # Orta tıklama
        $middle = [Win32Input]::GetAsyncKeyState(0x04)
        if (($middle -band 1) -and -not $prevMiddle) {
            $pt = New-Object Win32Input+POINT
            [Win32Input]::GetCursorPos([ref]$pt) | Out-Null
            Write-Event @{ type='middle_click'; x=$pt.X; y=$pt.Y; ts=$ts }
        }
        $prevMiddle = ($middle -band 1)

        # Fare hareketi (yalnızca captureMoves=true ise)
        if ($captureMoves) {
            $curPt = New-Object Win32Input+POINT
            [Win32Input]::GetCursorPos([ref]$curPt) | Out-Null
            if ($prevPos -eq $null -or $curPt.X -ne $prevPos.X -or $curPt.Y -ne $prevPos.Y) {
                Write-Event @{ type='mouse_move'; x=$curPt.X; y=$curPt.Y; ts=$ts }
                $prevPos = $curPt
            }
        }

        # Özel tuşlar
        foreach ($vk in $specialKeys.Keys) {
            $state = [Win32Input]::GetAsyncKeyState($vk)
            $wasDown = $prevKeys[$vk]
            $isDown  = ($state -band 0x8000) -ne 0
            $tapped  = (($state -band 1) -ne 0) -and (-not $isDown) -and (-not $wasDown)
            if (($isDown -and -not $wasDown) -or $tapped) {
                Write-Event @{ type='keydown'; key=$specialKeys[$vk]; ts=$ts }
            }
            if (-not $isDown -and $wasDown) {
                Write-Event @{ type='keyup'; key=$specialKeys[$vk]; ts=$ts }
            }
            $prevKeys[$vk] = $isDown
        }

        # Yazdırılabilir ASCII karakterler (Shift durumunu kontrol et)
        $shift = ([Win32Input]::GetAsyncKeyState(0x10) -band 0x8000) -ne 0
        for ($vk = 0x41; $vk -le 0x5A; $vk++) {
            $state = [Win32Input]::GetAsyncKeyState($vk)
            $wasDown = $prevKeys[$vk]
            $isDown  = ($state -band 0x8000) -ne 0
            $tapped  = (($state -band 1) -ne 0) -and (-not $isDown) -and (-not $wasDown)
            if (($isDown -and -not $wasDown) -or $tapped) {
                $ch = [char]$vk
                if (-not $shift) { $ch = [char]::ToLower($ch) }
                Write-Event @{ type='keydown'; key=[string]$ch; ts=$ts }
            }
            if (-not $isDown -and $wasDown) {
                Write-Event @{ type='keyup'; key=[string][char]$vk; ts=$ts }
            }
            $prevKeys[$vk] = $isDown
        }
        # Rakamlar 0-9
        for ($vk = 0x30; $vk -le 0x39; $vk++) {
            $state = [Win32Input]::GetAsyncKeyState($vk)
            $wasDown = $prevKeys[$vk]
            $isDown  = ($state -band 0x8000) -ne 0
            $tapped  = (($state -band 1) -ne 0) -and (-not $isDown) -and (-not $wasDown)
            if (($isDown -and -not $wasDown) -or $tapped) {
                $ch = [char]($vk - 0x30 + [int][char]'0')
                Write-Event @{ type='keydown'; key=[string]$ch; ts=$ts }
            }
            if (-not $isDown -and $wasDown) {
                Write-Event @{ type='keyup'; key=[string][char]$vk; ts=$ts }
            }
            $prevKeys[$vk] = $isDown
        }
        # Boşluk
        $state = [Win32Input]::GetAsyncKeyState(0x20)
        $wasDown = $prevKeys[0x20]
        $isDown  = ($state -band 0x8000) -ne 0
        $tapped  = (($state -band 1) -ne 0) -and (-not $isDown) -and (-not $wasDown)
        if (($isDown -and -not $wasDown) -or $tapped) {
            Write-Event @{ type='keydown'; key=' '; ts=$ts }
        }
        if (-not $isDown -and $wasDown) {
            Write-Event @{ type='keyup'; key=' '; ts=$ts }
        }
        $prevKeys[0x20] = $isDown

        Start-Sleep -Milliseconds 15
    }
} catch {
    # Hata durumunda çık; teşhis için hatayı <eventsFile>.err dosyasına bırak.
    try { Add-Content -Path ($eventsFile + '.err') -Value ($_ | Out-String) -Encoding UTF8 } catch { $null = $_ }
}
`.trim();
}
