/**
 * Pure helpers for the annotated_screenshot tool.
 * Bu dosya @nut-tree-fork/nut-js veya node:child_process içermez.
 */

import type {PhysicalRect} from './uia.helpers.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** API-image koordinat uzayında dörtgen (annotasyon için). */
export type ApiRect = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type AnnotationElement = {
	name: string;
	control_type: string;
	api_rect: ApiRect;
	center: [number, number];
};

export type LegendEntry = {
	index: number;
	name: string;
	control_type: string;
	coordinate: [number, number];
};

// ─── max_elements clamping ────────────────────────────────────────────────────

/**
 * max_elements değerini [1, 100] aralığına sıkıştır.
 * Verilmezse varsayılan 40 döner.
 */
export function clampAnnotateMaxElements(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return 40;
	}

	return Math.min(100, Math.max(1, Math.floor(value)));
}

// ─── Coordinate transform ─────────────────────────────────────────────────────

/**
 * Fiziksel piksel BoundingRectangle'ı API-image piksel ApiRect'e dönüştür.
 *
 * Pipeline:
 *   physical rect → ÷ dpiScale → logical rect → × apiScale → API rect
 *
 * physicalCenterToApiCoordinate ile aynı mantık, ancak tüm dörtgeni dönüştürür.
 */
export function physicalRectToApiRect(
	rect: PhysicalRect,
	dpiScale: number,
	apiScale: number,
): ApiRect {
	const logX = rect.X / dpiScale;
	const logY = rect.Y / dpiScale;
	const logW = rect.Width / dpiScale;
	const logH = rect.Height / dpiScale;

	return {
		x: Math.round(logX * apiScale),
		y: Math.round(logY * apiScale),
		width: Math.max(1, Math.round(logW * apiScale)),
		height: Math.max(1, Math.round(logH * apiScale)),
	};
}

/**
 * ApiRect'in merkezini hesapla (API-image uzayı, integer).
 */
export function apiRectCenter(rect: ApiRect): [number, number] {
	return [
		Math.round(rect.x + (rect.width / 2)),
		Math.round(rect.y + (rect.height / 2)),
	];
}

// ─── Legend formatting ────────────────────────────────────────────────────────

/**
 * Tek bir legend satırı oluştur.
 * Format: "1. OK (Button) — click [140, 215]"
 */
export function formatLegendLine(entry: LegendEntry): string {
	return `${entry.index}. ${entry.name} (${entry.control_type}) — click [${entry.coordinate[0]}, ${entry.coordinate[1]}]`;
}

/**
 * Tüm legend satırlarını birleştir.
 */
export function buildLegend(entries: LegendEntry[]): string {
	if (entries.length === 0) {
		return 'No interactive elements found.';
	}

	return entries.map((e) => formatLegendLine(e)).join('\n');
}
