/**
 * Pure helpers for the desktop_state tool.
 * Bu dosya @nut-tree-fork/nut-js veya node:child_process içermez —
 * native modüller olmadan tam unit test edilebilir.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export type WindowEntry = {
	title: string;
	x: number;
	y: number;
	width: number;
	height: number;
	is_active: boolean;
};

export type UiaElementEntry = {
	name: string;
	control_type: string;
	coordinate: [number, number];
	enabled: boolean;
};

export type DesktopStateResult = {
	active_window_title: string | null;
	open_windows: WindowEntry[];
	focused_elements?: UiaElementEntry[];
	element_count?: number;
	elements_truncated?: boolean;
	note?: string;
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Clamp max_elements to valid range [1, 200].
 * Değer verilmezse 60, verilirse [1, 200] aralığına sıkıştır.
 */
export function clampMaxElements(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return 60;
	}

	return Math.min(200, Math.max(1, Math.floor(value)));
}

// ─── Canonical interactive control types ─────────────────────────────────────

/**
 * Interactive control type listesi — tek kaynak (canonical) uia.helpers.ts'te
 * tutulur; bu re-export eski import yerlerini korur.
 * Metin tipleri dahil edilmez (text_present condition için değil, interactive için).
 */
export {INTERACTIVE_CONTROL_TYPES} from './uia.helpers.js';
