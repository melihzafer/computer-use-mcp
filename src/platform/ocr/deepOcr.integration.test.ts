/**
 * Integration test: the REAL deep OCR server (Python + clv-locro + Chrome's
 * Screen AI DLL) against the REAL Windows OCR sidecar, on one generated PNG.
 *
 * Gated behind CU_INTEGRATION=1 AND win32 AND a working deep stack. When the
 * stack is absent (python/locro/Screen AI missing — the default state of a
 * fresh checkout) the suite reports itself as pending/skipped and the unit
 * tests with fakes remain the source of truth.
 *
 * "stdout is clean" assertion: the deep client tags every stdout line that is
 * not a well-formed protocol response via the `deep-protocol` event; over a
 * full capabilities + ocr round-trip that event must never fire — proving
 * the Python server's duplicated-stdout-fd design keeps native chatter off
 * the protocol stream.
 */
import {
	afterAll, beforeAll, describe, expect, it,
} from 'vitest';
import sharp from 'sharp';
import {DeepOcrClient} from './deepOcrClient.js';
import {recognizeOcr} from './engine.js';
import type {DeepCapabilities} from './types.js';

const integrationRequested = process.env.CU_INTEGRATION === '1';
const onWindows = process.platform === 'win32';
const gateNote = !integrationRequested
	? 'pending: set CU_INTEGRATION=1 to run the deep OCR integration test'
	: 'pending: the deep OCR integration test only runs on win32';

describe.skipIf(!integrationRequested || !onWindows)(`deep OCR integration (${gateNote})`, () => {
	let client: DeepOcrClient;
	let caps: DeepCapabilities | null = null;
	let protocolJunk = 0;

	beforeAll(async () => {
		client = new DeepOcrClient();
		client.on('deep-protocol', () => {
			protocolJunk += 1;
		});
		// capabilities initialises the Screen AI pipeline (DLL + model load):
		// the client allows 120 s, the hook gets a little more.
		caps = await client.capabilities().catch((): DeepCapabilities | null => null);
	}, 180_000);

	afterAll(async () => {
		if (client !== undefined) {
			await client.kill();
		}
	});

	/** White 800x260 canvas with a large black "Hello 42". */
	async function generatePng(): Promise<{pngBase64: string; width: number; height: number}> {
		const svg = Buffer.from([
			'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="260">',
			'<rect width="800" height="260" fill="white"/>',
			'<text x="40" y="160" font-family="Arial, Helvetica, sans-serif" font-size="96" fill="black">Hello 42</text>',
			'</svg>',
		].join(''));
		const data = await sharp(svg).png().toBuffer();
		return {pngBase64: data.toString('base64'), width: 800, height: 260};
	}

	it('capabilities report a working deep stack (or mark the suite pending)', (context) => {
		if (!caps?.available) {
			const reason = caps === null
				? 'the deep OCR server could not be started (python missing?)'
				: `${caps.reason ?? 'unavailable'}: ${caps.message ?? 'no details'}`;
			console.warn(`deep OCR integration pending — ${reason}`);
			context.skip();
			return;
		}

		expect(caps.python).toMatch(/^3\.(1[2-9]|[2-9][0-9])/);
		expect(caps.max_image_dimension).toBeGreaterThan(0);
	});

	it('both engines read the generated PNG and the child stdout stays clean', async (context) => {
		if (!caps?.available) {
			const reason = caps === null
				? 'the deep OCR server could not be started'
				: `${caps.reason ?? 'unavailable'}: ${caps.message ?? 'no details'}`;
			console.warn(`deep OCR integration pending — ${reason}`);
			context.skip();
			return;
		}

		const image = await generatePng();
		const containsHello42 = (text: string): boolean => {
			const normalized = text.replaceAll(/\s+/g, ' ').toLowerCase();
			return normalized.includes('hello') && normalized.includes('42');
		};

		// Chrome engine through the instrumented client (so `deep-protocol`
		// noise is counted on THIS instance).
		const chrome = await recognizeOcr({pngBase64: image.pngBase64, engine: 'chrome', allowFallback: false}, {
			deepOcr: async (request) => client.ocr(request.pngBase64, request.language),
		});
		expect(chrome.engine).toBe('chrome');
		expect(containsHello42(chrome.text)).toBe(true);
		expect(chrome.fallback_reason).toBeUndefined();
		expect(chrome.lines.length).toBeGreaterThan(0);
		for (const line of chrome.lines) {
			expect(line.confidence === null || (line.confidence >= 0 && line.confidence <= 1)).toBe(true);
			expect(line.x).toBeGreaterThanOrEqual(-2);
			expect(line.y).toBeGreaterThanOrEqual(-2);
			expect(line.x + line.width).toBeLessThanOrEqual(image.width + 2);
			expect(line.y + line.height).toBeLessThanOrEqual(image.height + 2);
		}

		// Windows engine through the real perception sidecar, on the same PNG.
		const windows = await recognizeOcr({pngBase64: image.pngBase64, engine: 'windows'});
		expect(windows.engine).toBe('windows');
		expect(containsHello42(windows.text)).toBe(true);
		expect(windows.lines.length).toBeGreaterThan(0);

		// The protocol stream contract: every byte the child wrote to stdout
		// parsed as a correlated protocol response — no native chatter.
		expect(protocolJunk).toBe(0);
	}, 120_000);
});
