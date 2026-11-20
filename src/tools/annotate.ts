import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {writeFileSync, readFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {screen, imageToJimp} from '@nut-tree-fork/nut-js';
import sharp from 'sharp';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {getSizeToApiScale} from './computer.helpers.js';
// M3.6: PNG encode sözleşmesi artık çekirdek pipeline'dan — computer.helpers
// kopyası ile bilinçli katman çiftellikti; tüketici burada çekirdeğe geçer.
import {PNG_ENCODE_OPTIONS} from '../core/imagePipeline.js';
import {deriveDpiScale, physicalScreenshotFrame} from './screenspace.helpers.js';
import {runPowerShellJson} from '../platform/win/ps.js';
import {
	UIA_PS_SCRIPT,
	buildUiaScriptArgs,
	coerceUiaOutput,
	filterElements,
	INTERACTIVE_CONTROL_TYPES,
} from './uia.helpers.js';
import {
	ANNOTATE_DRAW_PS_SCRIPT,
	physicalRectToApiRect,
	apiRectCenter,
	buildLegend,
	clampAnnotateMaxElements,
	type LegendEntry,
} from './annotate.helpers.js';

export function registerAnnotatedScreenshot(server: McpServer): void {
	server.registerTool(
		'annotated_screenshot',
		{
			title: 'Annotated Screenshot',
			description: 'Take a screenshot of the primary display with numbered red boxes over interactive elements, plus a text legend mapping each number to element name, type, and click coordinate. Coordinates in the legend are in the same space as the computer tool\'s left_click — pass them directly. Use this to identify what to click without guessing from a plain screenshot. Windows only for annotations; on other platforms returns a plain screenshot note.',
			inputSchema: z.object({
				max_elements: z.number()
					.optional()
					.describe('Maximum elements to annotate (default 40, cap 100). Fewer = faster and cleaner.'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args): Promise<CallToolResult> => {
			const {max_elements} = args as {max_elements?: number};

			assertActionAllowed('annotated_screenshot');

			// Windows dışında açıklayıcı mesaj döndür
			if (process.platform !== 'win32') {
				auditLog({tool: 'annotated_screenshot', outcome: 'allowed'});
				return {
					content: [{
						type: 'text',
						text: JSON.stringify({
							note: 'annotated_screenshot with UI element boxes is currently only supported on Windows. Use the computer tool\'s get_screenshot action instead, then identify elements by visual inspection.',
						}),
					}],
				};
			}

			const maxEl = clampAnnotateMaxElements(max_elements);

			// Geçici dosya yolları
			const ts = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const rawPngPath = join(tmpdir(), `annot-raw-${ts}.png`);
			const annotPngPath = join(tmpdir(), `annot-out-${ts}.png`);

			try {
				// 1. Ekran görüntüsü al — computer execute ile aynı yaklaşım
				const rawImage = imageToJimp(await screen.grab());
				const rawW = rawImage.getWidth();
				const rawH = rawImage.getHeight();
				const apiScale = getSizeToApiScale(rawW, rawH);

				// API boyutuna ölçekle
				if (apiScale < 1) {
					rawImage.resize(
						Math.floor(rawW * apiScale),
						Math.floor(rawH * apiScale),
					);
				}

				const apiW = rawImage.getWidth();
				const apiH = rawImage.getHeight();

				// 2. PNG geçici dosyaya yaz
				const pngBuffer = await rawImage.getBufferAsync('image/png');
				writeFileSync(rawPngPath, pngBuffer);

				// 3. UIA element taraması — paylaşılan statik betik + CU_ARGS
				const [logicalW, logicalH] = await Promise.all([screen.width(), screen.height()]);
				const uiaMaxRaw = Math.min(maxEl * 4, 800);

				let payload: unknown;
				try {
					payload = await runPowerShellJson(
						UIA_PS_SCRIPT,
						buildUiaScriptArgs({
							mode: 'foreground',
							cap: uiaMaxRaw,
							controlTypes: INTERACTIVE_CONTROL_TYPES,
						}),
						{timeout: 15_000, maxBuffer: 32 * 1024 * 1024},
					);
				} catch {
					// UIA başarısız — annotasyonsuz plain görüntü döndür
					// (F2: PNG_ENCODE_OPTIONS — quality/palette yok, renk kaybı olmaz)
					const optimized = await sharp(rawPngPath).png(PNG_ENCODE_OPTIONS).toBuffer();
					auditLog({tool: 'annotated_screenshot', outcome: 'allowed'});
					return {
						content: [
							{
								type: 'text',
								text: JSON.stringify({
									image_width: apiW,
									image_height: apiH,
									element_count: 0,
									note: 'UI element enumeration failed (PowerShell timeout). Returning plain screenshot. Use list_ui_elements for diagnostics.',
									legend: 'No interactive elements found.',
								}),
							},
							{type: 'image', data: optimized.toString('base64'), mimeType: 'image/png'},
						],
					};
				}

				const parsed = coerceUiaOutput(payload);

				// 4. Elemanları API rect'e dönüştür (M3.6): fiziksel dörtgen →
				// görüntü uzayı frame ile. apiScale bu yakalamanın GERÇEK boyutundan
				// (rawW/rawH, yukarıda), görüntü boyutu da resize sonrası apiW/apiH;
				// dpi türetimi tek kopya: deriveDpiScale.
				const frame = physicalScreenshotFrame({
					logicalWidth: logicalW,
					logicalHeight: logicalH,
					dpiScale: deriveDpiScale(parsed.ScreenPhysicalWidth, logicalW),
					apiScale,
					imageWidth: apiW,
					imageHeight: apiH,
					capturedAt: Date.now(),
				});

				const filtered = filterElements(parsed.Elements, {
					controlTypes: INTERACTIVE_CONTROL_TYPES,
					maxElements: maxEl,
				});

				const legendEntries: LegendEntry[] = [];
				const rectData: {x: number; y: number; w: number; h: number; i: number}[] = [];

				for (let i = 0; i < filtered.length; i++) {
					const el = filtered[i]!;
					const rect = el.BoundingRectangle!;
					const apiRect = physicalRectToApiRect(rect, frame);
					const center = apiRectCenter(apiRect);

					const rawType = el.ControlType ?? el.LocalizedControlType ?? 'Unknown';
					const controlType = rawType.replace(/^ControlType\./i, '');
					const name = ((el.Name ?? '').trim() || (el.AutomationId ?? '').trim()) || controlType;

					legendEntries.push({
						index: i + 1,
						name,
						control_type: controlType,
						coordinate: center,
					});

					rectData.push({
						x: apiRect.x,
						y: apiRect.y,
						w: apiRect.width,
						h: apiRect.height,
						i: i + 1,
					});
				}

				// 5. Annotasyon — statik System.Drawing betiği (rects CU_ARGS'tan gider)
				let annotPngBuffer: Buffer;

				if (rectData.length > 0) {
					try {
						await runPowerShellJson(
							ANNOTATE_DRAW_PS_SCRIPT,
							[rawPngPath, annotPngPath, rectData],
							{timeout: 15_000, maxBuffer: 4 * 1024 * 1024},
						);
						annotPngBuffer = readFileSync(annotPngPath);
					} catch {
						// Çizim başarısız — plain görüntü kullan
						annotPngBuffer = readFileSync(rawPngPath);
					}
				} else {
					// Hiç element yoksa plain görüntü
					annotPngBuffer = readFileSync(rawPngPath);
				}

				// 6. Optimize et (F2: PNG_ENCODE_OPTIONS — quality/palette yok;
				// sharp quality'i yalnızca palette PNG'lere uygular ve görüntüyü
				// 256 renge indirirdi)
				const optimized = await sharp(annotPngBuffer)
					.png(PNG_ENCODE_OPTIONS)
					.toBuffer();

				const legend = buildLegend(legendEntries);

				auditLog({tool: 'annotated_screenshot', outcome: 'allowed'});

				return {
					content: [
						{
							type: 'text',
							text: JSON.stringify({
								image_width: apiW,
								image_height: apiH,
								element_count: legendEntries.length,
								legend,
							}),
						},
						{type: 'image', data: optimized.toString('base64'), mimeType: 'image/png'},
					],
				};
			} finally {
				// Geçici dosyaları temizle
				for (const p of [rawPngPath, annotPngPath]) {
					try {
						unlinkSync(p);
					} catch {/* ignore */}
				}
			}
		},
	);
}
