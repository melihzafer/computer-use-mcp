/**
 * Engine-agnostic OCR facade.
 *
 * {@link recognizeOcr} turns one base64 PNG into a {@link NormalizedOcrResult}
 * through either engine and one explicit fallback rule:
 *
 * - `windows` — the built-in Windows.Media.Ocr engine via the perception
 *   sidecar. A {@link SidecarError} surfaces as-is; this layer never hides it.
 * - `chrome` — Chrome's Screen AI engine via the deep Python server. When the
 *   deep stack is *unavailable* (PYTHON_TOO_OLD / LOCRO_MISSING /
 *   SCREEN_AI_MISSING / OCR_INIT_FAILED, or a transport failure: spawn,
 *   timeout, crash) and `allowFallback` permits it, the Windows engine answers
 *   instead and the result carries a `fallback_reason`. A deep PROTOCOL or
 *   DATA error (OCR_FAILED, INVALID_PARAMS, malformed response) never falls
 *   back — a silent retry would mask a real bug, exactly like the sidecar
 *   fallback rule in perceptionClient.ts.
 *
 * Both engines describe the SAME coordinate space: pixels of the submitted
 * image. Results are therefore crop-independent — a caller that OCRs a crop
 * maps origins itself and may hand the very same PNG to both engines.
 *
 * Every dependency is injectable so the unit tests run both engines against
 * fakes without spawning anything.
 */
import {perception} from '../win/perceptionClient.js';
import type {SidecarAttempt} from '../win/perceptionClient.js';
import type {SidecarOcrResult} from '../win/sidecarClient.js';
import {getDeepOcrClient, isDeepUnavailableError, DeepOcrError} from './deepOcrClient.js';
import type {DeepOcrResult} from './types.js';
import type {
	NormalizedOcrResult, OcrEngine, OcrLine, OcrWord,
} from './types.js';

/** Input of {@link recognizeOcr}. */
export type RecognizeOcrInput = {
	/** The PNG payload as base64 — the only image currency both engines accept. */
	pngBase64: string;
	/**
	 * BCP-47 tag for the windows engine ('' / omitted uses the system
	 * default). Accepted by the chrome engine for API symmetry; Screen AI's
	 * model is multilingual and reports no language back.
	 */
	language?: string | undefined;
	/** Which engine to use. */
	engine: OcrEngine;
	/**
	 * Chrome-engine-only: retry with the Windows engine when the deep stack
	 * is unavailable. Data/protocol errors never fall back regardless.
	 * Defaults to true.
	 */
	allowFallback?: boolean;
};

/**
 * Injectable engine dependencies. Defaults: the process-wide perception
 * client and the process-wide deep client (both spawn lazily).
 */
export type OcrEngineDeps = {
	/** Windows engine entry point; defaults to perception.tryOcrRecognize. */
	windowsOcr?: (input: {pngBase64: string; language?: string | undefined}) => Promise<SidecarAttempt<SidecarOcrResult>>;
	/** Chrome engine entry point; defaults to the shared deep client's ocr(). */
	deepOcr?: (input: {pngBase64: string; language?: string | undefined}) => Promise<DeepOcrResult>;
};

const defaultWindowsOcr: NonNullable<OcrEngineDeps['windowsOcr']> = async (input) => perception.tryOcrRecognize(input);

const defaultDeepOcr: NonNullable<OcrEngineDeps['deepOcr']> = async (input) => getDeepOcrClient().ocr(input.pngBase64, input.language);

/** Trim a caller-supplied language tag; empty becomes undefined ("default"). */
export function normalizeLanguageTag(language: string | undefined): string | undefined {
	const trimmed = language !== undefined ? language.trim() : '';
	return trimmed === '' ? undefined : trimmed;
}

/**
 * Normalize a windows-engine result. Windows OCR reports no confidences, so
 * every line/word confidence is null.
 */
export function normalizeWindowsResult(ocr: SidecarOcrResult): NormalizedOcrResult {
	const lines: OcrLine[] = ocr.lines.map((line) => ({
		text: line.text,
		x: line.x,
		y: line.y,
		width: line.width,
		height: line.height,
		confidence: null,
		words: line.words.map((word): OcrWord => ({
			text: word.text,
			x: word.x,
			y: word.y,
			width: word.width,
			height: word.height,
			confidence: null,
		})),
	}));

	return {
		engine: 'windows',
		text: ocr.text,
		lines,
		language_used: ocr.language_used,
		available_languages: [...ocr.available_languages],
	};
}

/**
 * Normalize a deep (chrome) result. The Python server has already rescaled
 * every box from Screen AI's downscaled page space into original-image pixels
 * (by orig_w / page.width, orig_h / page.height), so boxes pass through
 * untouched — the caller receives coordinates of the image it submitted.
 * Screen AI reports no language: language_used stays null.
 */
export function normalizeDeepResult(result: DeepOcrResult): NormalizedOcrResult {
	const lines: OcrLine[] = result.lines.map((line) => ({
		text: line.text,
		x: line.x,
		y: line.y,
		width: line.width,
		height: line.height,
		confidence: line.confidence,
		words: line.words.map((word): OcrWord => ({
			text: word.text,
			x: word.x,
			y: word.y,
			width: word.width,
			height: word.height,
			confidence: word.confidence,
		})),
	}));

	return {
		engine: 'chrome',
		text: result.text,
		lines,
		language_used: result.language_used,
		available_languages: [],
	};
}

/**
 * The fallback note reported when the chrome engine could not run: the deep
 * error's stable code plus its message.
 */
export function deepFallbackReason(error: unknown): string {
	const code = error instanceof DeepOcrError ? error.code : 'BACKEND_UNAVAILABLE';
	const message = error instanceof Error ? error.message : String(error);
	return `Chrome Screen AI OCR unavailable (${code}: ${message}); used the built-in Windows OCR engine instead.`;
}

/**
 * Recognize text in one base64 PNG with the requested engine, applying the
 * fallback rule described in the module doc. Rejects with a typed
 * {@link DeepOcrError} (chrome path) or {@link SidecarError} (windows path).
 */
export async function recognizeOcr(input: RecognizeOcrInput, deps: OcrEngineDeps = {}): Promise<NormalizedOcrResult> {
	const windowsOcr = deps.windowsOcr ?? defaultWindowsOcr;
	const deepOcr = deps.deepOcr ?? defaultDeepOcr;
	const language = normalizeLanguageTag(input.language);
	const allowFallback = input.allowFallback ?? true;

	if (input.engine === 'windows') {
		const attempt = await windowsOcr({pngBase64: input.pngBase64, language});
		if (!attempt.ok) {
			throw attempt.error;
		}

		return normalizeWindowsResult(attempt.value);
	}

	try {
		const raw = await deepOcr({pngBase64: input.pngBase64, language});
		return normalizeDeepResult(raw);
	} catch (error) {
		if (!allowFallback || !isDeepUnavailableError(error)) {
			throw error;
		}

		const fallbackReason = deepFallbackReason(error);
		const attempt = await windowsOcr({pngBase64: input.pngBase64, language});
		if (!attempt.ok) {
			throw attempt.error;
		}

		return {...normalizeWindowsResult(attempt.value), fallback_reason: fallbackReason};
	}
}
