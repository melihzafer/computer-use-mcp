/**
 * Shared types for the OCR engine layer.
 *
 * Two engines produce the same normalized shape:
 * - `windows`: the built-in Windows.Media.Ocr engine behind the native
 *   sidecar (src/platform/win/perceptionClient.ts). No confidences.
 * - `chrome`: Chrome's Screen AI library behind the deep Python server
 *   (scripts/ocr-deep/server.py, client in deepOcrClient.ts). Boxes arrive
 *   already rescaled into original-image pixels with word confidences.
 *
 * This module is types-only: importing it has no side effects.
 */

/** The OCR back-ends behind {@link "../engine.js".recognizeOcr}. */
export type OcrEngine = 'windows' | 'chrome';

/** Axis-aligned box in pixels of the OCR input image. */
export type OcrBox = {
	x: number;
	y: number;
	width: number;
	height: number;
};

/** One recognized word; `confidence` is null when the engine reports none. */
export type OcrWord = OcrBox & {
	text: string;
	confidence: number | null;
};

/** One recognized line with its words; `confidence` is null when the engine reports none. */
export type OcrLine = OcrBox & {
	text: string;
	confidence: number | null;
	words: OcrWord[];
};

/**
 * The engine-neutral recognition result. Coordinates are always pixels of
 * the submitted image (never screen coordinates) — a caller that crops a
 * region applies its own origin mapping, so results are crop-independent.
 */
export type NormalizedOcrResult = {
	engine: OcrEngine;
	text: string;
	lines: OcrLine[];
	/** BCP-47 tag of the recognizer actually used; null when unknown (chrome reports null). */
	language_used: string | null;
	/** Installed recognizer tags (windows only; chrome's model is multilingual). */
	available_languages: string[];
	/**
	 * Present only when the requested chrome engine was unavailable and the
	 * Windows engine answered instead. Explains WHY the fallback happened.
	 */
	fallback_reason?: string;
};

// ─── Deep (chrome / Screen AI) wire types ─────────────────────────────────────

/**
 * Capabilities of the deep stack as reported by `capabilities`
 * (scripts/ocr-deep/server.py). `available:false` carries a machine-readable
 * `reason` (one of the unavailable error codes) plus a human `message`.
 */
export type DeepCapabilities = {
	/** True once the Screen AI pipeline initialised (DLL + models loaded). */
	available: boolean;
	/** Interpreter version string, e.g. '3.14.3'. */
	python: string;
	/** [major, minor, patch] of the interpreter. */
	python_version_info?: number[];
	/** Installed clv-locro version, when discoverable. */
	locro_version: string | null;
	/** Detected chrome_screen_ai.dll path, when found. */
	screen_ai_dll: string | null;
	/** Screen AI's internal image size cap (e.g. 2048). */
	max_image_dimension: number | null;
	/** When available is false: the failure code, e.g. PYTHON_TOO_OLD. */
	reason?: string | null;
	/** When available is false: the human explanation. */
	message?: string | null;
};

/** Wire shape of one word in a deep `ocr` response (already orig-space). */
export type DeepOcrWord = OcrWord;

/** Wire shape of one line in a deep `ocr` response (already orig-space). */
export type DeepOcrLine = OcrLine;

/**
 * Wire shape of a deep `ocr` response. The Python server has already
 * rescaled every box from the (possibly downscaled) OCR page into
 * original-image pixels — page_* vs orig_* metadata documents that
 * rescale for diagnostics.
 */
export type DeepOcrResult = {
	text: string;
	/** Chrome's Screen AI model is multilingual and reports no language. */
	language_used: string | null;
	lines: DeepOcrLine[];
	/** The (possibly downscaled) page Screen AI actually OCR'd. */
	page_width: number | null;
	page_height: number | null;
	/** The submitted image's size, boxes' coordinate space. */
	orig_width: number | null;
	orig_height: number | null;
};

// ─── Deep failure taxonomy ────────────────────────────────────────────────────

/**
 * Fine-grained failure categories for {@link "../deepOcrClient.js".DeepOcrError};
 * `kind` drives the fallback rule, `code` is the stable protocol value.
 */
export type DeepOcrFailureKind =
	| 'platform' // host is not win32; the deep server only exists on Windows
	| 'spawn' // python could not be started or written to
	| 'timeout' // no response within the per-request deadline
	| 'exit' // process exited (or was killed) with requests pending
	| 'respawn-limit' // watchdog budget exhausted for this minute
	| 'unavailable' // the remote answered: stack not installed (fallback allowed)
	| 'protocol' // malformed protocol message
	| 'remote-data'; // the remote answered ok:false with a data error

/**
 * Stable machine-readable codes. Client-side failures are always
 * `BACKEND_UNAVAILABLE` or `PLATFORM_UNSUPPORTED` (the values of the frozen
 * ToolErrorCode registry), matching the native sidecar client's convention.
 * Remote failures carry the Python server's own codes verbatim:
 * `PYTHON_TOO_OLD`, `LOCRO_MISSING`, `SCREEN_AI_MISSING`, `OCR_INIT_FAILED`,
 * `OCR_FAILED`, `INVALID_PARAMS`.
 */
export type DeepOcrErrorCode =
	| 'BACKEND_UNAVAILABLE'
	| 'PLATFORM_UNSUPPORTED'
	| 'PYTHON_TOO_OLD'
	| 'LOCRO_MISSING'
	| 'SCREEN_AI_MISSING'
	| 'OCR_INIT_FAILED'
	| 'OCR_FAILED'
	| 'INVALID_PARAMS'
	| (string & Record<never, never>);
