import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {writeFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {runPowerShellJson} from '../platform/win/ps.js';
import {isSidecarTransportFailure, perception} from '../platform/win/perceptionClient.js';
import {
	mapRegionApiToCapture,
	mapOcrLinesToApi,
	OCR_PS_SCRIPT,
	buildOcrScriptArgs,
	isValidBcp47,
	coerceOcrResult,
	getSizeToApiScale,
} from './ocr.helpers.js';

const MAX_LINES = 300;

export function registerOcr(server: McpServer): void {
	server.registerTool(
		'ocr',
		{
			title: 'Read Screen Text (OCR)',
			description: 'Read text from the screen (or a region) using the built-in Windows OCR engine, returning the text and the coordinate of each line. Use this to read small or long text, or to find where a label/button text is, without spending vision tokens on a screenshot. Windows only.',
			inputSchema: z.object({
				region: z.array(z.number()).length(4).optional().describe('[x, y, width, height] in screenshot/API-image coordinates. If omitted, OCRs the whole screen.'),
				language: z.string().optional().describe('BCP-47 language tag (e.g. \'en-US\', \'tr-TR\'). Defaults to the system OCR default. If unavailable, the response lists installed languages.'),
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

			const {region, language} = args as {
				region?: [number, number, number, number];
				language?: string;
			};

			// BCP-47 ön doğrulama — bozuk etiket için PowerShell turu yapma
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

			// PNG bytes bir kez üretilir: sidecar yolunda base64 olarak gider,
			// PowerShell fallback'inde temp dosyaya yazılır.
			const pngBuffer = await workImage.getBufferAsync('image/png');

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

				return jsonResult({
					text: ocr.text,
					line_count: mapped.line_count,
					lines: mapped.lines,
					language_used: ocr.language_used,
					...(mapped.note !== undefined ? {note: mapped.note} : {}),
				});
			}

			if (!isSidecarTransportFailure(attempt.error)) {
				return jsonResult({
					text: '',
					lines: [],
					line_count: 0,
					language_used: null,
					note: `OCR failed via the native sidecar (${attempt.error.code}): ${attempt.error.message}. Try using get_screenshot instead to read text visually.`,
				});
			}

			// Taşıma hatası — M1 PowerShell yolu (temp dosya + statik betik)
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
						note: `${ocrResult.error}${langsNote} Try using get_screenshot instead to read text visually.`,
					});
				}

				const mapped = mapOcrLinesToApi(ocrResult.lines, cropOriginX, cropOriginY, captureToApi, MAX_LINES);

				auditLog({tool: 'ocr', outcome: 'allowed'});

				return jsonResult({
					text: ocrResult.text,
					line_count: mapped.line_count,
					lines: mapped.lines,
					language_used: ocrResult.language_used,
					...(mapped.note !== undefined ? {note: mapped.note} : {}),
				});
			} finally {
				try {
					unlinkSync(tmpPath);
				} catch {
					// Temizleme hatalarını yoksay
				}
			}
		},
	);
}
