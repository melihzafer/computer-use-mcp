import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {screen} from '@nut-tree-fork/nut-js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {fencedJsonResult, sanitizeUntrustedField} from '../safety/untrusted.js';
import {deriveDpiScale, physicalScreenshotFrame} from './screenspace.helpers.js';
import {PowerShellError, runPowerShellJson} from '../platform/win/ps.js';
import {isSidecarTransportFailure, perception} from '../platform/win/perceptionClient.js';
import {
	UIA_PS_SCRIPT,
	buildUiaScriptArgs,
	coerceUiaOutput,
	filterElements,
	toProcessedElement,
	sidecarElementsToRaw,
	DEFAULT_CONTROL_TYPES,
	type ProcessedElement,
} from './uia.helpers.js';

/**
 * M6: işlenmiş elemanın güvenilmeyen dizgilerini (isim, automation_id,
 * control_type — hepsi ekranı kontrol eden uygulamanın yazdığı metin) tek
 * satırlık alan olarak sanitise et. Koordinat/enabled sunucu üretimlidir.
 */
function sanitizeProcessedElement(el: ProcessedElement): ProcessedElement {
	return {
		...el,
		name: sanitizeUntrustedField(el.name),
		control_type: sanitizeUntrustedField(el.control_type),
		...(el.automation_id !== undefined ? {automation_id: sanitizeUntrustedField(el.automation_id)} : {}),
	};
}

/** M6: pencere başlığı ekran içeriğidir — null korumalı sanitise. */
function sanitizeWindowTitle(title: string | null): string | null {
	return title === null ? null : sanitizeUntrustedField(title);
}

export function registerUia(server: McpServer): void {
	server.registerTool(
		'list_ui_elements',
		{
			title: 'List UI Elements',
			description: 'List clickable UI elements (buttons, fields, links, menu items) of a window as text with names and coordinates. PREFER THIS over guessing pixel coordinates from a screenshot: call this, find the element by name, then click its coordinate with the computer tool. Windows only; falls back to a note elsewhere.',
			inputSchema: z.object({
				title: z.string()
					.optional()
					.describe('Window title (case-insensitive substring) to inspect. If omitted, the foreground window is used.'),
				max_elements: z.number()
					.optional()
					.describe('Maximum number of elements to return (default 200, hard cap 500). Keep small to reduce output.'),
				control_types: z.array(z.string())
					.optional()
					.describe('Filter by control type, e.g. [\'Button\',\'Edit\',\'Hyperlink\',\'MenuItem\',\'CheckBox\',\'RadioButton\',\'Text\',\'ComboBox\',\'ListItem\',\'TabItem\',\'Tree\',\'Slider\']. Defaults to a sensible interactive subset.'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {title, max_elements, control_types} = args as {
				title?: string;
				max_elements?: number;
				control_types?: string[];
			};

			assertActionAllowed('list_ui_elements');

			// Windows dışı platformlarda çalışma zamanı hatası vermek yerine bilgi mesajı döndür
			if (process.platform !== 'win32') {
				return jsonResult({
					window_title: null,
					element_count: 0,
					elements: [],
					note: 'UI element listing via UIAutomation is currently only supported on Windows. On this platform, use get_screenshot from the computer tool to see the screen and interact via coordinates instead.',
				});
			}

			const maxEl = Math.min(max_elements ?? 200, 500);
			// Kontrol tipi filtresi PowerShell tarafında FindAll'a uygulanır (cap'ten ÖNCE),
			// JS tarafında savunma olarak tekrar uygulanır.
			const effectiveControlTypes = control_types !== undefined && control_types.length > 0
				? control_types
				: [...DEFAULT_CONTROL_TYPES];

			// Koordinat dönüşümü (M3.6): UIA dörtgenleri FİZİKSEL masaüstü pikselidir;
			// her iki arka uç da logical grid boyutunu ister (frame ölçeği için).
			const [logicalW, logicalH] = await Promise.all([screen.width(), screen.height()]);

			// M5a: önce yerel sidecar (uia.snapshot) — powershell spawn'ı yok.
			// Taşıma hatasında (spawn/timeout/exit) aşağıdaki mevcut PS yolu devreye
			// girer; sidecar VERİ hatasında (protocol/remote) fallback YOK — hata
			// olduğu gibi yüzeye çıkar, PowerShell maskesi arkasına gizlenmez.
			const attempt = await perception.tryWindowSnapshot({
				title,
				maxElements: maxEl,
				controlTypes: effectiveControlTypes,
			});

			if (attempt.ok && attempt.value.found) {
				const {value} = attempt;
				const frame = physicalScreenshotFrame({
					logicalWidth: logicalW,
					logicalHeight: logicalH,
					dpiScale: value.dpiScale,
					capturedAt: Date.now(),
				});

				const filtered = filterElements(sidecarElementsToRaw(value.elements), {
					controlTypes: effectiveControlTypes,
					maxElements: maxEl,
				});

				const elements = filtered.map((el) => toProcessedElement(el, frame));

				auditLog({tool: 'list_ui_elements', outcome: 'allowed'});

				if (elements.length === 0) {
					// M6: başlık hâlâ gerçek ekran içeriği — boş liste bile fence içinde.
					return fencedJsonResult({
						window_title: sanitizeWindowTitle(value.windowTitle),
						element_count: 0,
						elements: [],
						note: 'No matching UI elements found. Try: (1) use list_windows to verify the window title and pass it as the title parameter; (2) broaden control_types; (3) use get_screenshot from the computer tool to see the current screen.',
					}, 'list_ui_elements');
				}

				// M6: eleman listesi güvenilmeyen metindir — fence içinde döner,
				// structuredContent kopyası sanitise edilir; şema aynı kalır.
				return fencedJsonResult({
					window_title: sanitizeWindowTitle(value.windowTitle),
					element_count: elements.length,
					elements: elements.map(sanitizeProcessedElement),
					note: 'Coordinates are in the same space as screenshots — pass them to the computer tool\'s left_click. Verify with a screenshot after the first click on DPI-scaled or multi-monitor displays.',
				}, 'list_ui_elements');
			}

			// Soft başlık hatası — M1 betiğinin Error yolunun karşılığı.
			// (found:true yukarıda döndü; TS daralması için found açıkça kontrol edilir.)
			if (attempt.ok && !attempt.value.found) {
				auditLog({tool: 'list_ui_elements', outcome: 'allowed'});
				return jsonResult({
					window_title: null,
					element_count: 0,
					elements: [],
					note: `${attempt.value.error} No matching UI elements found. Try: (1) use list_windows to verify the window title and pass it as the title parameter; (2) broaden control_types; (3) use get_screenshot from the computer tool to see the current screen.`,
				});
			}

			// Sidecar VERİ hatası: PS fallback yok.
			if (!attempt.ok && !isSidecarTransportFailure(attempt.error)) {
				throw new Error(`The native Windows sidecar failed to enumerate UI elements (${attempt.error.code}): ${attempt.error.message}. Use get_screenshot from the computer tool to see the current screen.`);
			}

			// Taşıma hatası — mevcut PowerShell yolu (değişmedi).
			// Statik UIA betiği — dinamik değerler CU_ARGS env kanalından gider
			let payload: unknown;
			try {
				payload = await runPowerShellJson(
					UIA_PS_SCRIPT,
					buildUiaScriptArgs({
						mode: title !== undefined ? 'title' : 'foreground',
						titleFilter: title,
						cap: maxEl,
						controlTypes: effectiveControlTypes,
					}),
					{timeout: 15_000, maxBuffer: 32 * 1024 * 1024},
				);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				// Timeout veya PowerShell yoksa açıklayıcı hata döndür
				if (err instanceof PowerShellError && err.kind === 'timeout') {
					throw new Error('PowerShell timed out while enumerating UI elements. '
						+ 'The window may have a very deep element tree. '
						+ 'Try specifying a specific window title or reducing max_elements. '
						+ 'As a fallback, use get_screenshot from the computer tool.');
				}

				throw new Error(`PowerShell failed to enumerate UI elements: ${msg}. `
					+ 'Ensure powershell.exe is available. '
					+ 'As a fallback, use get_screenshot from the computer tool to see the current screen.');
			}

			const parsed = coerceUiaOutput(payload);

			// Hata mesajı varsa modele ilet
			const errorMsg = parsed.Error;

			// Koordinat dönüşümü (M3.6): UIA dörtgenleri FİZİKSEL masaüstü pikselidir;
			// görüntü uzayına çevrim tek modelle yapılır — physicalScreenshotFrame
			// (ölçek = apiScale / dpiScale, v1'in böl-çarp zinciriyle özdeş) ve
			// core/screenspace'in desktopToImage'i. dpiScale türetimi tek kopya:
			// deriveDpiScale(ScreenPhysicalWidth / logicalW).
			const frame = physicalScreenshotFrame({
				logicalWidth: logicalW,
				logicalHeight: logicalH,
				dpiScale: deriveDpiScale(parsed.ScreenPhysicalWidth, logicalW),
				capturedAt: Date.now(),
			});

			// Elemanları filtrele ve dönüştür
			const filtered = filterElements(parsed.Elements, {
				controlTypes: effectiveControlTypes,
				maxElements: maxEl,
			});

			const elements = filtered.map((el) => toProcessedElement(el, frame));

			auditLog({tool: 'list_ui_elements', outcome: 'allowed'});

			if (elements.length === 0) {
				const noElementsNote = errorMsg
					? `PowerShell reported: ${errorMsg}. `
					: '';
				// M6: PowerShell yolu da aynı sözleşmeye tabi — başlık gerçek
				// ekran içeriği olduğu sürece fence içinde döner.
				return fencedJsonResult({
					window_title: sanitizeWindowTitle(parsed.WindowTitle ?? null),
					element_count: 0,
					elements: [],
					note: `${noElementsNote}No matching UI elements found. Try: (1) use list_windows to verify the window title and pass it as the title parameter; (2) broaden control_types; (3) use get_screenshot from the computer tool to see the current screen.`,
				}, 'list_ui_elements');
			}

			// M6: iki arka uçtan gelen başarı şekli bayt düzeyinde aynıdır.
			return fencedJsonResult({
				window_title: sanitizeWindowTitle(parsed.WindowTitle ?? null),
				element_count: elements.length,
				elements: elements.map(sanitizeProcessedElement),
				note: 'Coordinates are in the same space as screenshots — pass them to the computer tool\'s left_click. Verify with a screenshot after the first click on DPI-scaled or multi-monitor displays.',
			}, 'list_ui_elements');
		},
	);
}
