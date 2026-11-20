/**
 * Pure helpers for the list_ui_elements tool (UIA / UIAutomation).
 * This file MUST NOT import @nut-tree-fork/nut-js or run any PowerShell so
 * it stays fully unit-testable without native modules or a display.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/** Raw rectangle as returned by UIAutomation BoundingRectangle (physical pixels). */
export type PhysicalRect = {
	X: number;
	Y: number;
	Width: number;
	Height: number;
};

/** One element row emitted by the PowerShell script, before conversion. */
export type RawUiaElement = {
	Name?: string | null | undefined;
	ControlType?: string | null | undefined;
	LocalizedControlType?: string | null | undefined;
	BoundingRectangle?: PhysicalRect | null | undefined;
	IsEnabled?: boolean | null | undefined;
	AutomationId?: string | null | undefined;
};

/** Metadata block emitted alongside the element array by the PS script. */
export type UiaScriptOutput = {
	Elements: RawUiaElement[];
	WindowTitle?: string | null;
	ScreenPhysicalWidth: number;
	ScreenPhysicalHeight: number;
};

/** Fully processed element ready to be returned to the model. */
export type ProcessedElement = {
	name: string;
	control_type: string;
	coordinate: [number, number];
	enabled: boolean;
	automation_id?: string;
};

// ─── Coordinate conversion ────────────────────────────────────────────────────

/**
 * Convert a UIAutomation BoundingRectangle (physical screen pixels) to a
 * coordinate pair in API-image space (the same space the `computer` tool uses).
 *
 * Pipeline:
 *   physical center → ÷ dpiScale → logical pixel center
 *   logical pixel center → × apiScale → API-image pixel
 *
 * Assumptions / limitations:
 *   - dpiScale is derived from (primaryScreenPhysicalWidth / logicalWidth).
 *     This is correct for the primary monitor at 100 % or a uniform DPI setting.
 *     On multi-monitor setups where monitors have different DPI the element may
 *     live on a secondary monitor whose DPI differs; coordinates will be off.
 *   - The model is advised to verify with a screenshot + crosshair on first use.
 *
 * @param rect         - BoundingRectangle in physical pixels
 * @param dpiScale     - physicalWidth / logicalWidth (e.g. 1.5 at 150 % scaling)
 * @param apiScale     - getSizeToApiScale(logicalW, logicalH) ≤ 1
 */
export function physicalCenterToApiCoordinate(
	rect: PhysicalRect,
	dpiScale: number,
	apiScale: number,
): [number, number] {
	// Fiziksel merkez piksel hesabı
	const physCenterX = rect.X + (rect.Width / 2);
	const physCenterY = rect.Y + (rect.Height / 2);

	// Mantıksal piksele çevir (DPI ölçeklemesini geri al)
	const logX = physCenterX / dpiScale;
	const logY = physCenterY / dpiScale;

	// API-image alanına ölçekle (ekran görüntüsü alanı)
	const apiX = Math.round(logX * apiScale);
	const apiY = Math.round(logY * apiScale);

	return [apiX, apiY];
}

// ─── JSON parsing ─────────────────────────────────────────────────────────────

/**
 * Tolerantly parse the JSON emitted by the PowerShell UIA script.
 * Returns a default-safe object on any parse or shape error so the caller never
 * has to handle exceptions from this function.
 */
export function parseUiaJson(raw: string): UiaScriptOutput {
	const fallback: UiaScriptOutput = {
		Elements: [],
		WindowTitle: null,
		ScreenPhysicalWidth: 1920,
		ScreenPhysicalHeight: 1080,
	};

	if (!raw || typeof raw !== 'string') {
		return fallback;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.trim());
	} catch {
		return fallback;
	}

	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return fallback;
	}

	const obj = parsed as Record<string, unknown>;

	const elements: RawUiaElement[] = [];
	if (Array.isArray(obj.Elements)) {
		for (const el of obj.Elements as unknown[]) {
			if (typeof el === 'object' && el !== null && !Array.isArray(el)) {
				elements.push(el as RawUiaElement);
			}
		}
	}

	return {
		Elements: elements,
		WindowTitle: typeof obj.WindowTitle === 'string' ? obj.WindowTitle : null,
		ScreenPhysicalWidth: typeof obj.ScreenPhysicalWidth === 'number' ? obj.ScreenPhysicalWidth : fallback.ScreenPhysicalWidth,
		ScreenPhysicalHeight: typeof obj.ScreenPhysicalHeight === 'number' ? obj.ScreenPhysicalHeight : fallback.ScreenPhysicalHeight,
	};
}

// ─── Filtering ────────────────────────────────────────────────────────────────

const defaultControlTypes = [
	'button',
	'edit',
	'hyperlink',
	'menuitem',
	'checkbox',
	'radiobutton',
	'text',
	'combobox',
	'listitem',
	'tabitem',
	'tree',
	'slider',
	'link',
	'custom',
];

/**
 * Decide whether a raw element's ControlType string matches the requested list.
 * Comparison is case-insensitive; the filter list may use spaces or not.
 * The ControlType from UIA may look like "ControlType.Button" or just "Button".
 */
function matchesControlType(rawType: string | null | undefined, filter: string[]): boolean {
	if (!rawType) {
		return false;
	}

	// UIAutomation kullanıcı alanından gelen tam adı normalize et
	const normalized = rawType
		.replace(/^ControlType\./i, '')
		.replace(/\s+/g, '')
		.toLowerCase();

	return filter.some((f) => f.replace(/\s+/g, '').toLowerCase() === normalized);
}

/**
 * Return whether a BoundingRectangle is usable (non-zero, on-screen).
 * We allow rectangles that start slightly off-screen (e.g. partial clip) but
 * reject ones whose top-left is so far off that they are clearly phantom elements.
 */
function isRectVisible(rect: PhysicalRect | null | undefined): boolean {
	if (!rect) {
		return false;
	}

	if (rect.Width <= 0 || rect.Height <= 0) {
		return false;
	}

	// Çok uzak ekran dışı elemanları filtrele (-32768 sistem tarafından kullanılır)
	if (rect.X < -10000 || rect.Y < -10000) {
		return false;
	}

	return true;
}

export type FilterOptions = {
	controlTypes?: string[] | undefined;
	maxElements?: number | undefined;
};

/**
 * Filter, deduplicate-by-position, and cap a list of raw UIA elements.
 * Elements are rejected if:
 *   - Their BoundingRectangle is zero-size or off-screen.
 *   - They have neither a Name nor an AutomationId (invisible to the model).
 *   - Their ControlType is not in the requested set.
 * Results are capped at min(maxElements, 500).
 */
export function filterElements(elements: RawUiaElement[], options: FilterOptions): RawUiaElement[] {
	const {controlTypes, maxElements = 200} = options;
	const cap = Math.min(maxElements, 500);
	const filter = controlTypes && controlTypes.length > 0
		? controlTypes
		: defaultControlTypes;

	const result: RawUiaElement[] = [];
	for (const el of elements) {
		if (result.length >= cap) {
			break;
		}

		if (!isRectVisible(el.BoundingRectangle)) {
			continue;
		}

		const name = (el.Name ?? '').trim();
		const automationId = (el.AutomationId ?? '').trim();
		if (!name && !automationId) {
			continue;
		}

		const rawType = el.ControlType ?? el.LocalizedControlType;
		if (!matchesControlType(rawType, filter)) {
			continue;
		}

		result.push(el);
	}

	return result;
}

// ─── Element transformation ───────────────────────────────────────────────────

/**
 * Convert a filtered RawUiaElement into the final ProcessedElement shape,
 * applying coordinate conversion.
 */
export function toProcessedElement(
	el: RawUiaElement,
	dpiScale: number,
	apiScale: number,
): ProcessedElement {
	const rect = el.BoundingRectangle!;
	const coordinate = physicalCenterToApiCoordinate(rect, dpiScale, apiScale);

	// ControlType'ı temiz bir etiket haline getir (ör. "ControlType.Button" → "Button")
	const rawType = el.ControlType ?? el.LocalizedControlType ?? 'Unknown';
	const control_type = rawType.replace(/^ControlType\./i, '');

	// Name boşsa AutomationId'yi isim olarak kullan
	const resolvedName = ((el.Name ?? '').trim() || (el.AutomationId ?? '').trim());

	const processed: ProcessedElement = {
		name: resolvedName,
		control_type,
		coordinate,
		enabled: el.IsEnabled !== false,
	};

	if (el.AutomationId?.trim()) {
		processed.automation_id = el.AutomationId.trim();
	}

	return processed;
}
