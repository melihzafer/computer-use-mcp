import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {execFileSync} from 'node:child_process';
import {writeFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {
	mapRegionApiToCapture,
	mapBoxCaptureToApi,
	boxCenter,
	parseOcrJson,
	buildOcrScript,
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

			// Temp PNG dosyasına yaz
			const tmpPath = join(tmpdir(), `ocr-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
			try {
				const pngBuffer = await workImage.getBufferAsync('image/png');
				writeFileSync(tmpPath, pngBuffer);

				// PowerShell OCR scriptini çalıştır
				const script = buildOcrScript(tmpPath, language);
				let rawOutput: string;
				try {
					rawOutput = execFileSync('powershell.exe', [
						'-NoProfile',
						'-NonInteractive',
						'-STA',
						'-Command',
						script,
					], {
						maxBuffer: 32 * 1024 * 1024, // 32 MB
						timeout: 20_000,
						encoding: 'utf8',
					});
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

				// JSON parse et
				let ocrResult: ReturnType<typeof parseOcrJson>;
				try {
					ocrResult = parseOcrJson(rawOutput);
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					return jsonResult({
						text: '',
						lines: [],
						line_count: 0,
						language_used: null,
						note: `OCR script produced unexpected output: ${msg}. Try using get_screenshot instead.`,
					});
				}

				// Hata durumunu kontrol et (PowerShell script hata objesini JSON olarak döndürür)
				const resultAsAny = ocrResult as unknown as Record<string, unknown>;
				if (typeof resultAsAny.error === 'string') {
					return jsonResult({
						text: '',
						lines: [],
						line_count: 0,
						language_used: null,
						note: resultAsAny.error,
					});
				}

				// Satır koordinatlarını API uzayına dönüştür
				const mappedLines = ocrResult.lines.map((line) => {
					const captureBox = {
						x: line.x, y: line.y, width: line.width, height: line.height,
					};
					const apiBox = mapBoxCaptureToApi(captureBox, cropOriginX, cropOriginY, captureToApi);
					const center = boxCenter(apiBox);
					return {
						text: line.text,
						coordinate: center,
						box: [apiBox.x, apiBox.y, apiBox.width, apiBox.height] as [number, number, number, number],
					};
				});

				const totalLines = mappedLines.length;
				const cappedLines = mappedLines.slice(0, MAX_LINES);
				const note = totalLines > MAX_LINES
					? `${totalLines} lines found; showing first ${MAX_LINES}. Full text is in the 'text' field.`
					: undefined;

				// language_used script çıktısında olabilir; raw OcrResult'ta yoksa null
				const rawAny = ocrResult as unknown as Record<string, unknown>;
				const languageUsed: string | null = typeof rawAny.language_used === 'string'
					? rawAny.language_used
					: null;

				auditLog({tool: 'ocr', outcome: 'allowed'});

				return jsonResult({
					text: ocrResult.text,
					line_count: totalLines,
					lines: cappedLines,
					language_used: languageUsed,
					...(note ? {note} : {}),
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
