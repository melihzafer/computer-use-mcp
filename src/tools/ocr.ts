import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {writeFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {fencedJsonResult, sanitizeUntrustedField, sanitizeUntrustedText} from '../safety/untrusted.js';
import {runPowerShellJson} from '../platform/win/ps.js';
import {isSidecarTransportFailure, perception} from '../platform/win/perceptionClient.js';
import {SidecarError} from '../platform/win/sidecarClient.js';
import {recognizeOcr} from '../platform/ocr/engine.js';
import {DeepOcrError, isDeepUnavailableError} from '../platform/ocr/deepOcrClient.js';
import {
	mapRegionApiToCapture,
	mapOcrLinesToApi,
	OCR_PS_SCRIPT,
	buildOcrScriptArgs,
	isValidBcp47,
	coerceOcrResult,
	getSizeToApiScale,
	type OcrOutputLine,
} from './ocr.helpers.js';

const MAX_LINES = 300;

/**
 * DEFAULT_OCR_ENGINE ortam değişkeni: sunucu genelinde varsayılan motoru
 * sabitler ('windows' | 'chrome'). Geçersiz değer windows'a düşer ve çıktıya
 * görünür bir not taşır — sessiz yanlış konfigürasyon değil.
 */
const DEFAULT_OCR_ENGINE_ENV = 'DEFAULT_OCR_ENGINE';

/**
 * Deep yığın kurulmadığında fallback_reason / hata notuna eklenen kurulum
 * ipucu. npm script'leri package.json'da tanımlı (ocr:deep:install,
 * ocr:deep:selftest).
 */
const DEEP_INSTALL_HINT
	= 'To install it, run "npm run ocr:deep:install" (requires Python 3.12+; also set COMPUTER_USE_PYTHON '
		+ 'when the requirements live in a venv) and verify with "npm run ocr:deep:selftest".';

/** Seçilebilir OCR motorları; kablo düzeyinde z.enum ile aynı değerler. */
type OcrEngineChoice = 'windows' | 'chrome';

/** Crop kökeni (capture px) + capture→API ölçeği — satır kutularını API uzayına taşır. */
type OcrCropMapping = {
	cropOriginX: number;
	cropOriginY: number;
	captureToApi: number;
};

/**
 * Effective motor: açık `engine` argümanı > DEFAULT_OCR_ENGINE ortam değişkeni
 * ('windows' | 'chrome') > windows. Ayarlanmamış/boş değer windows demektir;
 * GEÇERSİZ değer de windows'a düşer ama not üretir, böylece yanlış konfigürasyon
 * cevapta görünür olur ve sessizce kaybolmaz.
 */
function resolveEffectiveEngine(explicit: OcrEngineChoice | undefined): {engine: OcrEngineChoice; note?: string} {
	if (explicit === 'windows' || explicit === 'chrome') {
		return {engine: explicit};
	}

	const raw = process.env[DEFAULT_OCR_ENGINE_ENV]?.trim().toLowerCase();
	if (raw === 'chrome') {
		return {engine: 'chrome'};
	}

	if (raw !== undefined && raw !== '' && raw !== 'windows') {
		return {
			engine: 'windows',
			note: `DEFAULT_OCR_ENGINE=${JSON.stringify(raw)} is not a valid engine ('windows' or 'chrome'); using the windows engine. Fix the environment variable or pass engine explicitly.`,
		};
	}

	return {engine: 'windows'};
}

/** Not parçalarını (env çözümlemesi, satır cap'ı) tek `note` alanında birleştirir. */
function joinNotes(...parts: (string | undefined)[]): string | undefined {
	const joined = parts.filter((part) => part !== undefined && part !== '').join(' ');
	return joined === '' ? undefined : joined;
}

/**
 * M6: tanınan satırların metinleri ekranı kontrol eden herhangi bir kaynak
 * tarafından yazılır — structuredContent kopyaları tek satırlık güvenilmeyen
 * alan olarak sanitise edilir (kontrol karakterleri boşluğa çöker, sahte
 * satır enjeksiyonu imkânsız). Koordinat/kutu/confidence alanları sunucu
 * üretimlidir.
 */
function sanitizeOcrLines(lines: readonly OcrOutputLine[]): OcrOutputLine[] {
	return lines.map((line) => ({...line, text: sanitizeUntrustedField(line.text)}));
}

/**
 * M1 PowerShell yolu: temp PNG + statik betik. Hem windows akışının sidecar
 * taşıma hatası sonrası hem de chrome akışının (fallback açıkken) sidecar
 * taşıma hatasında birebir aynı fonksiyon koşar — iki akıştan gelen başarı
 * şekli bayt düzeyinde aynıdır ve daima engine_used:'windows' raporlar.
 */
async function runPowerShellOcrPath(
	pngBuffer: Buffer,
	languageTag: string,
	mapping: OcrCropMapping,
	extra: {fallbackReason?: string | undefined; note?: string | undefined} = {},
) {
	const tmpPath = join(tmpdir(), `ocr-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
	try {
		writeFileSync(tmpPath, pngBuffer);

		// Statik OCR betiği — dinamik değerler CU_ARGS env kanalından gider
		let payload: unknown;
		try {
			payload = await runPowerShellJson(
				OCR_PS_SCRIPT,
				buildOcrScriptArgs(tmpPath, languageTag),
				{timeout: 20_000, maxBuffer: 32 * 1024 * 1024},
			);
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			return jsonResult({
				text: '',
				lines: [],
				line_count: 0,
				language_used: null,
				engine_used: 'windows',
				note: `OCR failed to run. PowerShell error: ${msg}. Try using get_screenshot instead to read text visually.`,
			});
		}

		// Hata asla sessiz boş çıktıya dönüşmez — coerceOcrResult atmaz
		const ocrResult = coerceOcrResult(payload);
		if (!ocrResult.ok) {
			const langsNote = ocrResult.available_languages.length > 0
				? ` Installed OCR languages: ${ocrResult.available_languages.join(', ')}.`
				: '';
			return jsonResult({
				text: '',
				lines: [],
				line_count: 0,
				language_used: null,
				engine_used: 'windows',
				note: `${ocrResult.error}${langsNote} Try using get_screenshot instead to read text visually.`,
			});
		}

		const mapped = mapOcrLinesToApi(ocrResult.lines, mapping.cropOriginX, mapping.cropOriginY, mapping.captureToApi, MAX_LINES);

		auditLog({tool: 'ocr', outcome: 'allowed'});

		const note = joinNotes(extra.note, mapped.note);
		return fencedJsonResult({
			text: sanitizeUntrustedText(ocrResult.text),
			line_count: mapped.line_count,
			lines: sanitizeOcrLines(mapped.lines),
			language_used: ocrResult.language_used,
			engine_used: 'windows',
			...(extra.fallbackReason !== undefined ? {fallback_reason: extra.fallbackReason} : {}),
			...(note !== undefined ? {note} : {}),
		}, 'ocr');
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Temizleme hatalarını yoksay
		}
	}
}

/**
 * Chrome (deep Screen AI) yolu. Karar noktası tek: `recognizeOcr`.
 *
 * - Derin yığın CEVAP VERİRSE sonuç engine:'chrome' ile döner ve satır
 *   confidenceleri aynen taşınır.
 * - Derin yığın KULLANILAMIYORSA (kurulum/taşıma sınıfı hata) ve
 *   allowFallback izin veriyorsa recognizeOcr'un kendi fallback'i windows
 *   motoruna (sidecar) düşer: sonuç engine:'windows' + fallback_reason
 *   ile döner ve burada install ipucu eklenir. O sidecar da taşıma
 *   hatası verirse hata buraya SidecarError olarak düşer → windows
 *   akışındaki gibi M1 PowerShell yoluna devam edilir.
 * - Derin VERİ/PROTOKOL hatası hiçbir koşulda fallback yemez — sessiz
 *   düşüş gerçek hatayı örter (perceptionClient.ts ile aynı kural).
 * - allowFallback=false iken derin yığın kullanılamıyorsa hata aynen
 *   yüzeye çıkar; windows denenmez.
 */
async function runDeepOcrPath(
	pngBuffer: Buffer,
	languageTag: string,
	mapping: OcrCropMapping,
	allowFallback: boolean,
) {
	try {
		const ocr = await recognizeOcr({
			pngBase64: pngBuffer.toString('base64'),
			language: languageTag !== '' ? languageTag : undefined,
			engine: 'chrome',
			allowFallback,
		});

		const mapped = mapOcrLinesToApi(ocr.lines, mapping.cropOriginX, mapping.cropOriginY, mapping.captureToApi, MAX_LINES);

		auditLog({tool: 'ocr', outcome: 'allowed'});

		return fencedJsonResult({
			text: sanitizeUntrustedText(ocr.text),
			line_count: mapped.line_count,
			lines: sanitizeOcrLines(mapped.lines),
			language_used: ocr.language_used,
			// engine 'windows' buraya yalnızca recognizeOcr'un kendi
			// fallback'iyle gelir (derin yığın kullanılamadı) — o durumda
			// fallback_reason zorunludur ve install ipucuyla genişletilir.
			engine_used: ocr.engine,
			...(ocr.fallback_reason !== undefined
				? {fallback_reason: `${ocr.fallback_reason} ${DEEP_INSTALL_HINT}`}
				: {}),
			...(mapped.note !== undefined ? {note: mapped.note} : {}),
		}, 'ocr');
	} catch (error) {
		// recognizeOcr'un İÇ windows fallback'i sidecar'da başarısız oldu.
		// Bu hata yalnızca "derin kullanılamadı + allowFallback" akışında
		// üretilebilir, dolayısıyla PS fallback'i meşru bir devam yolu.
		if (error instanceof SidecarError) {
			if (!isSidecarTransportFailure(error)) {
				return jsonResult({
					text: '',
					lines: [],
					line_count: 0,
					language_used: null,
					engine_used: 'windows',
					note: `Chrome Screen AI OCR was unavailable and the native sidecar answered with a data error (${error.code}): ${error.message}. Try using get_screenshot instead to read text visually.`,
				});
			}

			return runPowerShellOcrPath(pngBuffer, languageTag, mapping, {
				fallbackReason: `Chrome Screen AI OCR was unavailable and the native sidecar failed to answer (${error.code}: ${error.message}); used the PowerShell Windows OCR fallback instead. ${DEEP_INSTALL_HINT}`,
			});
		}

		if (error instanceof DeepOcrError) {
			// Kullanılamama sınıfı + allowFallback=false (aksi halde recognizeOcr
			// zaten windows'a düşerdi) — windows denenmedi notu ile yüzeye çıkar.
			if (isDeepUnavailableError(error)) {
				return jsonResult({
					text: '',
					lines: [],
					line_count: 0,
					language_used: null,
					engine_used: 'chrome',
					note: `Chrome Screen AI OCR is unavailable (${error.code}): ${error.message}. allow_fallback is false, so the built-in Windows engine was not tried. ${DEEP_INSTALL_HINT} Retry without allow_fallback (or with true) to fall back to windows automatically, or pass engine:"windows".`,
				});
			}

			// Veri/protokol hatası — düşüş yok, gerçek hata görünür kalır.
			return jsonResult({
				text: '',
				lines: [],
				line_count: 0,
				language_used: null,
				engine_used: 'chrome',
				note: `Chrome Screen AI OCR failed with a data error (${error.code}): ${error.message}. This is not an availability problem, so the windows engine was not tried. Pass engine:"windows" to use the built-in engine, or use get_screenshot to read the text visually.`,
			});
		}

		const msg = error instanceof Error ? error.message : String(error);
		return jsonResult({
			text: '',
			lines: [],
			line_count: 0,
			language_used: null,
			engine_used: 'chrome',
			note: `Chrome Screen AI OCR failed unexpectedly: ${msg}. Pass engine:"windows" to use the built-in engine, or use get_screenshot to read the text visually.`,
		});
	}
}

export function registerOcr(server: McpServer): void {
	server.registerTool(
		'ocr',
		{
			title: 'Read Screen Text (OCR)',
			description: 'Read text from the screen (or a region) and return the text and the coordinate of each line, without spending vision tokens on a screenshot. Engine: "windows" (default) uses the fast built-in Windows OCR; "chrome" uses the deep Screen AI engine, which reads small, dense or stylized text the windows engine often misses and reports per-line confidence, falling back to windows when unavailable unless allow_fallback is false. Every response reports engine_used (plus fallback_reason when a chrome call fell back to windows). Windows only.',
			inputSchema: z.object({
				region: z.array(z.number()).length(4).optional().describe('[x, y, width, height] in screenshot/API-image coordinates. If omitted, OCRs the whole screen.'),
				language: z.string().optional().describe('BCP-47 language tag (e.g. \'en-US\', \'tr-TR\'). Defaults to the system OCR default. If unavailable, the response lists installed languages.'),
				engine: z.enum(['windows', 'chrome']).optional().describe('OCR engine: "windows" (default) is the fast built-in Windows engine; "chrome" is the deep Screen AI engine — better for small, dense or stylized text the windows engine missed. Falls back to windows when unavailable unless allow_fallback is false.'),
				allow_fallback: z.boolean().optional().describe('When engine is "chrome" and the deep stack is unavailable, answer with the windows engine instead of failing. Default true.'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			assertActionAllowed('ocr');

			// Windows dışı platformlarda çökmeden graceful mesaj dön
			if (process.platform !== 'win32') {
				return jsonResult({
					text: '',
					lines: [],
					line_count: 0,
					language_used: null,
					note: 'On-screen OCR currently requires Windows (uses the built-in Windows.Media.Ocr engine). Use the get_screenshot action of the computer tool and read the image instead.',
				});
			}

			const {region, language, engine, allow_fallback} = args as {
				region?: [number, number, number, number];
				language?: string;
				engine?: OcrEngineChoice;
				allow_fallback?: boolean;
			};

			// BCP-47 ön doğrulama — bozuk etiket için PowerShell/deep turu yapma
			if (language !== undefined && !isValidBcp47(language)) {
				return jsonResult({
					text: '',
					lines: [],
					line_count: 0,
					language_used: null,
					note: `Invalid language tag '${language}': not a well-formed BCP-47 tag. Use a tag like 'en-US' or 'tr-TR', or omit language to use the system default.`,
				});
			}

			const languageTag = language !== undefined ? language.trim() : '';
			const allowFallback = allow_fallback ?? true;

			// Motor çözümlemesi: açık argüman > DEFAULT_OCR_ENGINE > windows.
			// Geçersiz env değeri windows'a düşer ve başarı notunda görünür.
			const {engine: effectiveEngine, note: engineEnvNote} = resolveEffectiveEngine(engine);

			// Ekranı yakala
			const {screen, imageToJimp} = await import('@nut-tree-fork/nut-js');
			const capturedImage = imageToJimp(await screen.grab());
			const capW = capturedImage.getWidth();
			const capH = capturedImage.getHeight();

			// captureToApi: API image koordinat uzayına ölçek
			const captureToApi = getSizeToApiScale(capW, capH);

			// Region varsa capture koordinatlarına dönüştür ve crop et
			let cropOriginX = 0;
			let cropOriginY = 0;
			let workImage = capturedImage;

			if (region) {
				const [cx, cy, cw, ch] = mapRegionApiToCapture(region, captureToApi, capW, capH);
				cropOriginX = cx;
				cropOriginY = cy;
				workImage = capturedImage.clone().crop(cx, cy, cw, ch);
			}

			// PNG bytes bir kez üretilir: sidecar/deep yolunda base64 olarak
			// gider, PowerShell fallback'inde temp dosyaya yazılır.
			const pngBuffer = await workImage.getBufferAsync('image/png');

			const mapping: OcrCropMapping = {cropOriginX, cropOriginY, captureToApi};

			// ─── Deep (chrome) yolu: karar recognizeOcr'da, kurallar tek yerde ───
			if (effectiveEngine === 'chrome') {
				return runDeepOcrPath(pngBuffer, languageTag, mapping, allowFallback);
			}

			// ─── Windows yolu (bugün olduğu gibi: önce sidecar, taşıma hatasında PS) ───

			// M5a: önce yerel sidecar (ocr.recognize) — temp dosya yok.
			// Taşıma hatasında (spawn/timeout/exit) M1 PowerShell yolu; sidecar
			// VERİ hatasında (protocol/remote) fallback YOK — not olarak taşınır.
			const attempt = await perception.tryOcrRecognize({
				pngBase64: pngBuffer.toString('base64'),
				language: languageTag !== '' ? languageTag : undefined,
			});

			if (attempt.ok) {
				const ocr = attempt.value;
				const mapped = mapOcrLinesToApi(ocr.lines, cropOriginX, cropOriginY, captureToApi, MAX_LINES);

				auditLog({tool: 'ocr', outcome: 'allowed'});

				// M6: OCR çıktısı güvenilmeyen metindir — fence içinde döner.
				// Tam metin uzun payload muamelesi görür (bidi/zero-width
				// temizlenir, gizli kalıntılar redakte edilir); satır metinleri
				// tek satırlık alan. structuredContent şeması aynı kalır.
				const note = joinNotes(engineEnvNote, mapped.note);
				return fencedJsonResult({
					text: sanitizeUntrustedText(ocr.text),
					line_count: mapped.line_count,
					lines: sanitizeOcrLines(mapped.lines),
					language_used: ocr.language_used,
					engine_used: 'windows',
					...(note !== undefined ? {note} : {}),
				}, 'ocr');
			}

			if (!isSidecarTransportFailure(attempt.error)) {
				return jsonResult({
					text: '',
					lines: [],
					line_count: 0,
					language_used: null,
					engine_used: 'windows',
					note: `OCR failed via the native sidecar (${attempt.error.code}): ${attempt.error.message}. Try using get_screenshot instead to read text visually.`,
				});
			}

			// Taşıma hatası — M1 PowerShell yolu (temp dosya + statik betik)
			return runPowerShellOcrPath(pngBuffer, languageTag, mapping, {note: engineEnvNote});
		},
	);
}
