import {readFileSync} from 'node:fs';
import {describe, it, expect} from 'vitest';
import {
	clampAnnotateMaxElements,
	physicalRectToApiRect,
	apiRectCenter,
	formatLegendLine,
	buildLegend,
	ANNOTATE_DRAW_PS_SCRIPT,
	type ApiRect,
	type LegendEntry,
} from './annotate.helpers.js';
import type {PhysicalRect} from './uia.helpers.js';
import {physicalScreenshotFrame} from './screenspace.helpers.js';

// ─── annotate.ts PNG encode contract (M1 F2) ──────────────────────────────────

describe('annotate.ts PNG encode options (M1 F2)', () => {
	const source = readFileSync(new URL('./annotate.ts', import.meta.url), 'utf8');

	it('imports the shared PNG_ENCODE_OPTIONS from core/imagePipeline.js', () => {
		// M3.6: PNG encode sözleşmesi artık çekirdek pipeline'dan —
		// computer.helpers kopyasıyla bilinçli katman çiftellikti.
		expect(source).toContain('PNG_ENCODE_OPTIONS} from \'../core/imagePipeline.js\'');
		expect(source).not.toContain('PNG_ENCODE_OPTIONS} from \'./computer.helpers.js\'');
	});

	it('encodes BOTH sharp output sites with PNG_ENCODE_OPTIONS and nothing else', () => {
		// F2: eskiden her iki site inline kalite seçenekleri kullanıyordu; sharp
		// `quality`'yi yalnızca paletli PNG'lere uygular ve görüntüyü 256 renge
		// indirgerdi. Sözleşme: annotate.ts içindeki HER .png(...) çağrısı
		// ortak lossless sabitini kullanmalı — inline seçenek kalmamalı.
		const pngCalls = source.match(/\.png\(/g) ?? [];
		expect(pngCalls.length).toBe(2);
		const sharedCalls = source.match(/\.png\(PNG_ENCODE_OPTIONS\)/g) ?? [];
		expect(sharedCalls.length).toBe(pngCalls.length);
	});
});

// ─── ANNOTATE_DRAW_PS_SCRIPT (static contract) ────────────────────────────────

describe('ANNOTATE_DRAW_PS_SCRIPT', () => {
	it('is fully static: no runtime interpolation survives in the script text', () => {
		expect(ANNOTATE_DRAW_PS_SCRIPT).not.toContain('${');
	});

	it('is sentinel-framed and reads args from the CU_ARGS env channel', () => {
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('<<CU_PS_JSON_BEGIN_V1>>');
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('<<CU_PS_JSON_END_V1>>');
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('$env:CU_ARGS');
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('[System.Convert]::FromBase64String($env:CU_ARGS)');
	});

	it('guards the CU_ARGS arity', () => {
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('CU_ARGS must decode to 3 values');
	});

	it('draws with System.Drawing and saves as PNG', () => {
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('Add-Type -AssemblyName System.Drawing');
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('DrawRectangle');
		expect(ANNOTATE_DRAW_PS_SCRIPT).toContain('[System.Drawing.Imaging.ImageFormat]::Png');
	});
});

// ─── clampAnnotateMaxElements ─────────────────────────────────────────────────

describe('clampAnnotateMaxElements', () => {
	it('returns 40 for undefined', () => {
		expect(clampAnnotateMaxElements(undefined)).toBe(40);
	});

	it('returns 40 for NaN', () => {
		expect(clampAnnotateMaxElements(NaN)).toBe(40);
	});

	it('clamps to 1 for zero', () => {
		expect(clampAnnotateMaxElements(0)).toBe(1);
	});

	it('clamps to 1 for negatives', () => {
		expect(clampAnnotateMaxElements(-10)).toBe(1);
	});

	it('clamps to 100 for values above cap', () => {
		expect(clampAnnotateMaxElements(101)).toBe(100);
		expect(clampAnnotateMaxElements(9999)).toBe(100);
	});

	it('passes through values within range', () => {
		expect(clampAnnotateMaxElements(1)).toBe(1);
		expect(clampAnnotateMaxElements(40)).toBe(40);
		expect(clampAnnotateMaxElements(100)).toBe(100);
	});

	it('floors floats', () => {
		expect(clampAnnotateMaxElements(40.9)).toBe(40);
	});
});

// ─── physicalRectToApiRect ────────────────────────────────────────────────────

describe('physicalRectToApiRect', () => {
	it('passes through with a 1:1 frame (100% DPI, no API downscale)', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1, apiScale: 1, capturedAt: 0,
		});
		const rect: PhysicalRect = {
			X: 100, Y: 200, Width: 80, Height: 30,
		};
		const result = physicalRectToApiRect(rect, frame);
		expect(result).toEqual({
			x: 100, y: 200, width: 80, height: 30,
		});
	});

	it('applies DPI scale', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.5, apiScale: 1, capturedAt: 0,
		});
		const rect: PhysicalRect = {
			X: 300, Y: 150, Width: 100, Height: 50,
		};
		// dpiScale=1.5: logical X=200, Y=100, W=66.7, H=33.3
		const result = physicalRectToApiRect(rect, frame);
		expect(result.x).toBe(200);
		expect(result.y).toBe(100);
		expect(result.width).toBe(Math.round(100 / 1.5));
		expect(result.height).toBe(Math.round(50 / 1.5));
	});

	it('applies API scale', () => {
		const apiScale = 1568 / 1920;
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1, apiScale, capturedAt: 0,
		});
		const rect: PhysicalRect = {
			X: 0, Y: 0, Width: 1920, Height: 1080,
		};
		const result = physicalRectToApiRect(rect, frame);
		expect(result.x).toBe(0);
		expect(result.y).toBe(0);
		expect(result.width).toBe(Math.round(1920 * apiScale));
		expect(result.height).toBe(Math.round(1080 * apiScale));
	});

	it('applies both DPI and API scale', () => {
		const dpiScale = 1.25;
		const apiScale = 0.8;
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale, apiScale, capturedAt: 0,
		});
		const rect: PhysicalRect = {
			X: 600, Y: 400, Width: 200, Height: 100,
		};
		const result = physicalRectToApiRect(rect, frame);
		expect(result.x).toBe(Math.round((600 / dpiScale) * apiScale));
		expect(result.y).toBe(Math.round((400 / dpiScale) * apiScale));
		expect(result.width).toBe(Math.max(1, Math.round((200 / dpiScale) * apiScale)));
		expect(result.height).toBe(Math.max(1, Math.round((100 / dpiScale) * apiScale)));
	});

	it('ensures minimum width and height of 1', () => {
		// frame scale = 0.1 / 10 = 0.01 → 1x1 fiziksel dörtgen bir görüntü
		// pikselinin altına iner
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 10, apiScale: 0.1, capturedAt: 0,
		});
		const rect: PhysicalRect = {
			X: 0, Y: 0, Width: 1, Height: 1,
		};
		const result = physicalRectToApiRect(rect, frame);
		expect(result.width).toBeGreaterThanOrEqual(1);
		expect(result.height).toBeGreaterThanOrEqual(1);
	});

	it('returns integer values', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.3, apiScale: 0.75, capturedAt: 0,
		});
		const rect: PhysicalRect = {
			X: 7, Y: 13, Width: 33, Height: 17,
		};
		const result = physicalRectToApiRect(rect, frame);
		expect(Number.isInteger(result.x)).toBe(true);
		expect(Number.isInteger(result.y)).toBe(true);
		expect(Number.isInteger(result.width)).toBe(true);
		expect(Number.isInteger(result.height)).toBe(true);
	});

	it('maps a negative-origin secondary display via frame.origin', () => {
		// Birincilin sol-üstünde 125% ikincil monitör: mantıksal yerleşim
		// (-1920, -1080) → fiziksel köken (-2400, -1350). UIA dörtgenleri
		// fiziksel piksel; köken frame'den gelir, özel durum yok.
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080,
			originX: -2400, originY: -1350,
			dpiScale: 1.25, apiScale: 1, capturedAt: 0,
		});
		// Monitörün tamamı (2400x1350 fiziksel) → görüntüde (0,0) 1920x1080
		const wholeDisplay: PhysicalRect = {
			X: -2400, Y: -1350, Width: 2400, Height: 1350,
		};
		expect(physicalRectToApiRect(wholeDisplay, frame)).toEqual({
			x: 0, y: 0, width: 1920, height: 1080,
		});
		// Monitör içinde bir eleman: kökenden +250/+125 fiziksel → 0.8 ile
		// (200, 100), boyut 125x125 → (100, 100)
		const element: PhysicalRect = {
			X: -2150, Y: -1225, Width: 125, Height: 125,
		};
		expect(physicalRectToApiRect(element, frame)).toEqual({
			x: 200, y: 100, width: 100, height: 100,
		});
	});

	it('matches the v1 divide-then-scale formula at 125/150/200% DPI', () => {
		const apiScale = 1568 / 1920;
		for (const dpiScale of [1.25, 1.5, 2]) {
			const frame = physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale, apiScale, capturedAt: 0,
			});
			for (const rect of [
				{
					X: 61, Y: 23, Width: 377, Height: 241,
				},
				{
					X: 1901, Y: 1023, Width: 13, Height: 29,
				},
			]) {
				const result = physicalRectToApiRect(rect, frame);
				expect(result.x).toBe(Math.round((rect.X / dpiScale) * apiScale));
				expect(result.y).toBe(Math.round((rect.Y / dpiScale) * apiScale));
				expect(result.width).toBe(Math.max(1, Math.round((rect.Width / dpiScale) * apiScale)));
				expect(result.height).toBe(Math.max(1, Math.round((rect.Height / dpiScale) * apiScale)));
			}
		}
	});
});

// ─── apiRectCenter ────────────────────────────────────────────────────────────

describe('apiRectCenter', () => {
	it('returns center of a simple rect', () => {
		const rect: ApiRect = {
			x: 100, y: 200, width: 80, height: 40,
		};
		expect(apiRectCenter(rect)).toEqual([140, 220]);
	});

	it('rounds fractional centers', () => {
		const rect: ApiRect = {
			x: 0, y: 0, width: 3, height: 3,
		};
		// center = (1.5, 1.5) → rounds to (2, 2)
		const [x, y] = apiRectCenter(rect);
		expect(Number.isInteger(x)).toBe(true);
		expect(Number.isInteger(y)).toBe(true);
	});

	it('handles zero-origin rect', () => {
		const rect: ApiRect = {
			x: 0, y: 0, width: 200, height: 100,
		};
		expect(apiRectCenter(rect)).toEqual([100, 50]);
	});
});

// ─── formatLegendLine ─────────────────────────────────────────────────────────

describe('formatLegendLine', () => {
	it('formats a simple entry', () => {
		const entry: LegendEntry = {
			index: 1,
			name: 'OK',
			control_type: 'Button',
			coordinate: [140, 215],
		};
		expect(formatLegendLine(entry)).toBe('1. OK (Button) — click [140, 215]');
	});

	it('formats with index > 9', () => {
		const entry: LegendEntry = {
			index: 12,
			name: 'Submit Form',
			control_type: 'Button',
			coordinate: [400, 300],
		};
		expect(formatLegendLine(entry)).toBe('12. Submit Form (Button) — click [400, 300]');
	});

	it('preserves special characters in name', () => {
		const entry: LegendEntry = {
			index: 3,
			name: 'File > Open',
			control_type: 'MenuItem',
			coordinate: [50, 100],
		};
		expect(formatLegendLine(entry)).toContain('File > Open');
	});
});

// ─── buildLegend ─────────────────────────────────────────────────────────────

describe('buildLegend', () => {
	it('returns no-elements message for empty array', () => {
		expect(buildLegend([])).toBe('No interactive elements found.');
	});

	it('formats a single entry', () => {
		const entries: LegendEntry[] = [
			{
				index: 1, name: 'OK', control_type: 'Button', coordinate: [140, 215],
			},
		];
		expect(buildLegend(entries)).toBe('1. OK (Button) — click [140, 215]');
	});

	it('joins multiple entries with newlines', () => {
		const entries: LegendEntry[] = [
			{
				index: 1, name: 'OK', control_type: 'Button', coordinate: [140, 215],
			},
			{
				index: 2, name: 'Cancel', control_type: 'Button', coordinate: [240, 215],
			},
			{
				index: 3, name: 'Search', control_type: 'Edit', coordinate: [400, 50],
			},
		];
		const result = buildLegend(entries);
		const lines = result.split('\n');
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe('1. OK (Button) — click [140, 215]');
		expect(lines[1]).toBe('2. Cancel (Button) — click [240, 215]');
		expect(lines[2]).toBe('3. Search (Edit) — click [400, 50]');
	});
});
