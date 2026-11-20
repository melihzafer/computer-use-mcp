/**
 * Pure helpers for the displays tool.
 * MUST NOT import @nut-tree-fork/nut-js — unit-testable without native modules.
 */

export type DisplayInfo = {
	id: number;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	primary: boolean;
	is_primary: boolean;
};

type RawScreen = {
	DeviceName?: string;
	X?: number;
	Y?: number;
	Width?: number;
	Height?: number;
	Primary?: boolean;
};

/**
 * Parse the JSON produced by PowerShell AllScreens into DisplayInfo[].
 * Tolerant: skips entries with missing/invalid fields, never throws.
 * Coordinate system: AllScreens.Bounds uses physical pixels.
 */
export function parseDisplaysJson(raw: string): DisplayInfo[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.trim());
	} catch {
		return [];
	}

	// PowerShell ConvertTo-Json returns a single object when there's only 1 screen
	const arr: unknown[] = Array.isArray(parsed) ? parsed : [parsed];

	const result: DisplayInfo[] = [];
	for (const [index, item] of arr.entries()) {
		if (typeof item !== 'object' || item === null) {
			continue;
		}

		const s = item as RawScreen;
		const x = typeof s.X === 'number' ? s.X : 0;
		const y = typeof s.Y === 'number' ? s.Y : 0;
		const width = typeof s.Width === 'number' ? s.Width : 0;
		const height = typeof s.Height === 'number' ? s.Height : 0;

		if (width <= 0 || height <= 0) {
			continue;
		}

		const primary = s.Primary === true;
		result.push({
			id: index,
			name: typeof s.DeviceName === 'string' ? s.DeviceName : `Display ${index}`,
			x,
			y,
			width,
			height,
			primary,
			is_primary: primary,
		});
	}

	return result;
}

/**
 * Return the display at the given 0-based index, or throw an actionable error.
 */
export function pickDisplay(displays: DisplayInfo[], index: number): DisplayInfo {
	const found = displays.find((d) => d.id === index);
	if (!found) {
		const validIds = displays.map((d) => d.id).join(', ');
		throw new Error(`Display index ${index} is not valid. Valid ids: [${validIds}]. `
			+ 'Call list_displays to see all connected monitors.');
	}

	return found;
}
