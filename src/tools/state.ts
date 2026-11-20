import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {getWindows, getActiveWindow, screen} from '@nut-tree-fork/nut-js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {runPowerShellJson} from '../platform/win/ps.js';
import {isSidecarTransportFailure, perception} from '../platform/win/perceptionClient.js';
import type {Frame} from '../core/screenspace.js';
import {deriveDpiScale, logicalScreenshotFrame, physicalScreenshotFrame} from './screenspace.helpers.js';
import {windowRegionToImageRect} from './window.helpers.js';
import {
	UIA_PS_SCRIPT,
	buildUiaScriptArgs,
	coerceUiaOutput,
	filterElements,
	toProcessedElement,
	sidecarElementsToRaw,
	INTERACTIVE_CONTROL_TYPES,
} from './uia.helpers.js';
import {clampMaxElements} from './state.helpers.js';

export function registerDesktopState(server: McpServer): void {
	server.registerTool(
		'desktop_state',
		{
			title: 'Desktop State',
			description: 'One-call desktop overview: active window title, list of all open windows (with positions in screenshot pixel space), and interactive UI elements of the focused window. Use this as a fast alternative to multiple round-trips (get_screenshot + list_windows + list_ui_elements). Windows-only for UI elements; window list works everywhere.',
			inputSchema: z.object({
				include_elements: z.boolean()
					.optional()
					.describe('Include focused window\'s interactive UI elements (default true).'),
				max_elements: z.number()
					.optional()
					.describe('Maximum UI elements to return (default 60, cap 200).'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {include_elements = true, max_elements} = args as {
				include_elements?: boolean;
				max_elements?: number;
			};

			assertActionAllowed('desktop_state');

			// Nut-js ekran ölçeği — M3.6: pencere bölgeleri mantıksal gridde
			// yaşar; görüntü uzayına eşleme tek yetkili modelle yapılır
			// (logicalScreenshotFrame, apiScale varsayılanı v1 ile aynı).
			const [logicalW, logicalH] = await Promise.all([screen.width(), screen.height()]);
			const windowFrame: Frame = logicalScreenshotFrame({
				logicalWidth: logicalW,
				logicalHeight: logicalH,
				capturedAt: Date.now(),
			});

			// Aktif pencere başlığı
			let activeTitle: string | null = null;
			try {
				const activeWin = await getActiveWindow();
				activeTitle = await activeWin.getTitle();
			} catch {
				// Aktif pencere tespiti best-effort
			}

			// Tüm açık pencereleri listele
			let openWindows: {title: string; x: number; y: number; width: number; height: number; is_active: boolean}[] = [];
			try {
				const windows = await getWindows();
				const mapWindow = async (win: Awaited<ReturnType<typeof getWindows>>[number]) => {
					try {
						const title = await win.getTitle();
						if (!title || title.trim() === '') {
							return null;
						}

						const region = await win.getRegion();
						// M3.6: masaüstü bölge → görüntü pikseli, frame üzerinden —
						// değerler v1'in Math.round(region × apiScale) ile birebir.
						const rect = windowRegionToImageRect({
							left: region.left,
							top: region.top,
							width: region.width,
							height: region.height,
						}, windowFrame);
						return {
							title,
							x: rect.x,
							y: rect.y,
							width: rect.width,
							height: rect.height,
							is_active: activeTitle !== null && title === activeTitle,
						};
					} catch {
						return null;
					}
				};

				const resolved = await Promise.all(windows.map(mapWindow));
				openWindows = resolved.filter((w): w is NonNullable<typeof w> => w !== null);
			} catch {
				// Pencere listesi başarısız olursa boş döndür
			}

			// Windows dışında UI element taraması yapma
			if (!include_elements || process.platform !== 'win32') {
				auditLog({tool: 'desktop_state', outcome: 'allowed'});
				return jsonResult({
					active_window_title: activeTitle,
					open_windows: openWindows,
					...(process.platform !== 'win32' && include_elements
						? {note: 'UI element inspection via UIAutomation is only supported on Windows.'}
						: {}),
				});
			}

			// Odaklanmış pencere için UIA taraması — M5a: önce yerel sidecar
			// (uia.snapshot, ön plan penceresi); taşıma hatasında paylaşılan
			// statik betik + CU_ARGS. Sidecar VERİ hatasında fallback YOK.
			const maxEl = clampMaxElements(max_elements);
			// Kontrol tipi filtresi betik içinde FindAll'a uygulanır; JS tarafındaki
			// ad/dikdörtgen filtresi için biraz fazladan eleman getir, sonra kes.
			const rawMax = Math.min(maxEl * 4, 800);

			const attempt = await perception.tryWindowSnapshot({
				maxElements: rawMax,
				controlTypes: INTERACTIVE_CONTROL_TYPES,
			});

			if (attempt.ok && attempt.value.found) {
				const {value} = attempt;
				// UIA dörtgenleri FİZİKSEL piksel (M3.6) — sidecar dpiScale'i
				// displays'ten taşır; görüntü uzayına çevrim yine tek yetkili
				// physicalScreenshotFrame ile (v1 değerleriyle özdeş).
				const frame: Frame = physicalScreenshotFrame({
					logicalWidth: logicalW,
					logicalHeight: logicalH,
					dpiScale: value.dpiScale,
					capturedAt: Date.now(),
				});

				const filtered = filterElements(sidecarElementsToRaw(value.elements), {
					controlTypes: INTERACTIVE_CONTROL_TYPES,
					maxElements: maxEl,
				});

				const truncated = value.truncated || filtered.length >= maxEl;

				const elements = filtered.map((el) => {
					const processed = toProcessedElement(el, frame);
					// Sadece temel alanları döndür (desktop_state için minimal çıktı)
					return {
						name: processed.name,
						control_type: processed.control_type,
						coordinate: processed.coordinate,
						enabled: processed.enabled,
					};
				});

				auditLog({tool: 'desktop_state', outcome: 'allowed'});

				return jsonResult({
					active_window_title: activeTitle,
					open_windows: openWindows,
					focused_elements: elements,
					element_count: elements.length,
					...(truncated ? {elements_truncated: true} : {}),
					...(value.windowTitle ? {focused_window_title: value.windowTitle} : {}),
				});
			}

			if (attempt.ok || !isSidecarTransportFailure(attempt.error)) {
				// Soft hata (found:false) veya sidecar VERİ hatası (protocol/remote):
				// PS fallback YOK — element listesi olmadan açıklayıcı not ile dön.
				// (found:true yukarıda döndü; ok:true kolunda yalnızca found:false
				// kalır — TS daralması için found ternary içinde açıkça kontrol edilir.)
				const failureNote = attempt.ok
					? `UI element enumeration failed (${attempt.value.found ? 'window not found' : attempt.value.error}). Use list_ui_elements for diagnostics.`
					: `UI element enumeration failed (native sidecar ${attempt.error.code}: ${attempt.error.message}). Use list_ui_elements for diagnostics.`;
				auditLog({tool: 'desktop_state', outcome: 'allowed'});
				return jsonResult({
					active_window_title: activeTitle,
					open_windows: openWindows,
					focused_elements: [],
					element_count: 0,
					note: failureNote,
				});
			}

			// Taşıma hatası — mevcut PowerShell yolu (değişmedi).
			let payload: unknown;
			try {
				payload = await runPowerShellJson(
					UIA_PS_SCRIPT,
					buildUiaScriptArgs({
						mode: 'foreground',
						cap: rawMax,
						controlTypes: INTERACTIVE_CONTROL_TYPES,
					}),
					{timeout: 15_000, maxBuffer: 32 * 1024 * 1024},
				);
			} catch {
				// PowerShell başarısız olursa element listesi olmadan döndür
				auditLog({tool: 'desktop_state', outcome: 'allowed'});
				return jsonResult({
					active_window_title: activeTitle,
					open_windows: openWindows,
					focused_elements: [],
					element_count: 0,
					note: 'UI element enumeration failed (PowerShell timeout or unavailable). Use list_ui_elements for diagnostics.',
				});
			}

			const parsed = coerceUiaOutput(payload);

			// UIA dörtgenleri FİZİKSEL piksel (M3.6): görüntü uzayına çevrim
			// physicalScreenshotFrame ile — frame.scale = apiScale / dpiScale,
			// v1'in böl-çarp zinciriyle özdeş değerler; 100%'da birebir aynı.
			// dpi türetimi tek kopya: deriveDpiScale.
			const frame: Frame = physicalScreenshotFrame({
				logicalWidth: logicalW,
				logicalHeight: logicalH,
				dpiScale: deriveDpiScale(parsed.ScreenPhysicalWidth, logicalW),
				capturedAt: Date.now(),
			});

			const filtered = filterElements(parsed.Elements, {
				controlTypes: INTERACTIVE_CONTROL_TYPES,
				maxElements: maxEl,
			});

			const totalBeforeFilter = parsed.Elements.length;
			const truncated = totalBeforeFilter >= rawMax || filtered.length >= maxEl;

			const elements = filtered.map((el) => {
				const processed = toProcessedElement(el, frame);
				// Sadece temel alanları döndür (desktop_state için minimal çıktı)
				return {
					name: processed.name,
					control_type: processed.control_type,
					coordinate: processed.coordinate,
					enabled: processed.enabled,
				};
			});

			auditLog({tool: 'desktop_state', outcome: 'allowed'});

			return jsonResult({
				active_window_title: activeTitle,
				open_windows: openWindows,
				focused_elements: elements,
				element_count: elements.length,
				...(truncated ? {elements_truncated: true} : {}),
				...(parsed.WindowTitle ? {focused_window_title: parsed.WindowTitle} : {}),
			});
		},
	);
}
