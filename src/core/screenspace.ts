/**
 * The V2 coordinate model (M3.1 / WS3.1): one Frame per capture, and every
 * image pixel is tied to the frame it came from.
 *
 * The model in one paragraph: a Frame ties one captured image to the
 * absolute desktop grid. `origin` is the display's top-left corner in that
 * grid — the coordinates the platform's input APIs address (physical pixels
 * on Windows), negative for displays placed left of or above the primary.
 * `size` is the captured image size in pixels, and it is the ONLY size a
 * frame stores: there is deliberately no logical-size field anywhere in
 * this module. `scale` is the number of captured pixels per desktop unit,
 * measured by the capture path as `size.width / displayDesktopWidth` —
 * "scale comes from the captured size", never from a manual DPI env var.
 * The display's extent in desktop units is therefore always derivable as
 * `size / scale`.
 *
 * Consequences the topologies must pin down: at scale 1 the capture and the
 * desktop are the same grid, so conversion is 1:1. A capture at physical
 * resolution over a 125/150/200% logical input grid carries scale
 * 1.25/1.5/2 — the mixed-DPI case v1 patched with `COMPUTER_USE_DPI_SCALE`.
 * A Retina-style 2x capture over a points grid also carries scale 2, with
 * double the pixels. `imageToDesktop`/`desktopToImage` are exact linear
 * maps: no rounding happens here — the executor rounds once, at the final
 * input step, so the M3 exit bound (within 1 px at every scale) stays
 * honest.
 *
 * A frame is usable only while the layout it was captured under still
 * exists: `frameFingerprint` hashes the display topology into the
 * `layoutHash` a frame carries, and `isFrameValid` rejects the frame once
 * the current hash no longer matches (display plugged in, resolution
 * changed, origin moved).
 *
 * Pure and framework-free: no I/O, no clock, no crypto, imports nothing.
 * The in-memory frame store that mints and caches frames lives in
 * `core/session.ts`.
 */

// ─── Types: points, sizes, frames ─────────────────────────────────────────────

/**
 * A point in either coordinate space of the model. Which one is implied by
 * the function it flows through: `imageToDesktop` takes an image-space
 * point and returns a desktop-space one, `desktopToImage` the reverse,
 * `clampToFrame` works in image space.
 */
export type Point = {
	x: number;
	y: number;
};

/** A size in pixels or desktop units, depending on context. */
export type Size = {
	width: number;
	height: number;
};

/**
 * One captured image tied to the desktop grid: the single coordinate
 * authority for V2. Frames are plain immutable data — minted (validated
 * and deep-frozen) by {@link createFrame}, cached by the session store,
 * never reconstructed from client input.
 */
export type Frame = {
	/** Server-minted frame id (see `core/session.ts`); opaque and unique per process. */
	frameId: string;
	/** The display the image was captured from. */
	displayId: string;
	/** Display top-left in absolute desktop coordinates; may be negative. */
	origin: Point;
	/** Captured image size in pixels — the only size a frame stores. */
	size: Size;
	/** Captured pixels per desktop unit, uniform on both axes; 1 means 1:1. */
	scale: number;
	/** Display DPI as reported by the platform (typically 96 × scale on Windows). */
	dpi: number;
	/** Layout fingerprint at capture time; a mismatch invalidates the frame. */
	layoutHash: string;
	/** Capture time in epoch milliseconds, supplied by the capture path. */
	capturedAt: number;
};

/** One display's tile of the desktop grid, as `frameFingerprint` sees it. */
export type DisplayLayout = {
	/** The display this entry describes; doubles as `Frame.displayId`. */
	displayId: string;
	/** Display top-left in absolute desktop coordinates; may be negative. */
	origin: Point;
	/** Display extent in desktop units — its tile of the desktop grid. */
	size: Size;
	/** Display scale factor; the same value a frame of it would carry. */
	scale: number;
};

// ─── Value predicates ──────────────────────────────────────────────────────────

/** Finite-number check that also holds for `unknown` values from hand-built data. */
function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

/** Positive finite-number check usable on possibly-absent fields. */
function isPositiveNumber(value: unknown): boolean {
	return isFiniteNumber(value) && value > 0;
}

/** Positive-integer check usable on possibly-absent fields. */
function isPositiveInteger(value: unknown): boolean {
	return isFiniteNumber(value) && Number.isInteger(value) && value > 0;
}

// ─── Frame creation and validity ──────────────────────────────────────────────

/**
 * Mint a frame: validate every field, copy the nested origin/size (so the
 * caller's input objects cannot alias the frozen frame) and deep-freeze
 * the result. Throws `TypeError` on degenerate input instead of minting a
 * frame whose conversions would silently produce NaN — fail fast, here.
 * Pure: the caller supplies `frameId` and `capturedAt`; this function
 * never touches the clock or any id source.
 */
export function createFrame(input: Frame): Frame {
	const {frameId, displayId, origin, size, scale, dpi, layoutHash, capturedAt} = input;
	if (typeof frameId !== 'string' || frameId === '') {
		throw new TypeError(`createFrame: frameId must be a non-empty string, got ${String(frameId)}`);
	}

	if (typeof displayId !== 'string' || displayId === '') {
		throw new TypeError(`createFrame: displayId must be a non-empty string, got ${String(displayId)}`);
	}

	if (!isFiniteNumber(origin?.x) || !isFiniteNumber(origin?.y)) {
		throw new TypeError(`createFrame: origin.x and origin.y must be finite numbers, got ${String(origin?.x)}, ${String(origin?.y)}`);
	}

	if (!isPositiveInteger(size?.width) || !isPositiveInteger(size?.height)) {
		throw new TypeError(`createFrame: size.width and size.height must be positive integers (captured pixels), got ${String(size?.width)}, ${String(size?.height)}`);
	}

	if (!isPositiveNumber(scale)) {
		throw new TypeError(`createFrame: scale must be a finite number greater than zero (captured pixels per desktop unit), got ${String(scale)}`);
	}

	if (!isPositiveNumber(dpi)) {
		throw new TypeError(`createFrame: dpi must be a finite number greater than zero, got ${String(dpi)}`);
	}

	if (typeof layoutHash !== 'string' || layoutHash === '') {
		throw new TypeError(`createFrame: layoutHash must be a non-empty string (from frameFingerprint), got ${String(layoutHash)}`);
	}

	if (!isFiniteNumber(capturedAt) || capturedAt < 0) {
		throw new TypeError(`createFrame: capturedAt must be a finite number of at least zero (epoch milliseconds), got ${String(capturedAt)}`);
	}

	return Object.freeze({
		frameId,
		displayId,
		origin: Object.freeze({x: origin.x, y: origin.y}),
		size: Object.freeze({width: size.width, height: size.height}),
		scale,
		dpi,
		layoutHash,
		capturedAt,
	});
}

/**
 * May this frame still be used for coordinate conversion? Fails closed:
 * the layout hash must match the current one exactly, and the fields the
 * conversions and result metadata depend on (origin, size, scale, dpi) must
 * be geometrically sane — which also rejects hand-built or foreign frames
 * that never went through {@link createFrame}. Junk input returns `false`
 * instead of throwing, so validation on a boundary never becomes a crash.
 */
export function isFrameValid(frame: Frame, currentLayoutHash: string): boolean {
	if (typeof frame !== 'object' || frame === null) {
		return false;
	}

	if (typeof currentLayoutHash !== 'string' || currentLayoutHash === '') {
		return false;
	}

	if (frame.layoutHash !== currentLayoutHash) {
		return false;
	}

	const {origin, size, scale, dpi} = frame;
	return isFiniteNumber(origin?.x)
		&& isFiniteNumber(origin?.y)
		&& isPositiveInteger(size?.width)
		&& isPositiveInteger(size?.height)
		&& isPositiveNumber(scale)
		&& isPositiveNumber(dpi);
}

// ─── Conversions ───────────────────────────────────────────────────────────────

/**
 * Image pixel → absolute desktop coordinates: `origin + point / scale`.
 * Exact and total: at scale 1 the capture and the desktop are the same
 * grid (1:1), negative origins need no special case, and results may be
 * fractional — the caller rounds once, at the final input step.
 */
export function imageToDesktop(point: Point, frame: Frame): Point {
	return {
		x: frame.origin.x + (point.x / frame.scale),
		y: frame.origin.y + (point.y / frame.scale),
	};
}

/**
 * Absolute desktop coordinates → image pixel: `(point - origin) × scale`.
 * The exact inverse of {@link imageToDesktop}. A point on another display
 * maps outside `[0, size)`; the caller decides whether to
 * {@link clampToFrame} it onto this frame or reject the action.
 */
export function desktopToImage(point: Point, frame: Frame): Point {
	return {
		x: (point.x - frame.origin.x) * frame.scale,
		y: (point.y - frame.origin.y) * frame.scale,
	};
}

/**
 * Clamp an image-space point onto the frame's pixel plane,
 * `[0, width - 1] × [0, height - 1]`. Works in image space — the
 * desktop origin is irrelevant — so a desktop point must be converted
 * with {@link desktopToImage} first. The outermost valid pixels (not the
 * exclusive edge) are the limit, so a clamped point always converts back
 * to a clickable desktop coordinate.
 */
export function clampToFrame(point: Point, frame: Frame): Point {
	return {
		x: Math.min(Math.max(point.x, 0), frame.size.width - 1),
		y: Math.min(Math.max(point.y, 0), frame.size.height - 1),
	};
}

// ─── Layout fingerprinting ──────────────────────────────────────────────────────

/** FNV-1a 32-bit offset basis and prime — no crypto, pure arithmetic. */
const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;

function fnv1a32(text: string): number {
	let hash = FNV1A_OFFSET_BASIS;
	for (let index = 0; index < text.length; index++) {
		// eslint-disable-next-line no-bitwise
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, FNV1A_PRIME);
	}

	// eslint-disable-next-line no-bitwise
	return hash >>> 0;
}

/** Deterministic entry order (by display id, then position) so enumeration quirks cannot change the hash. */
function compareDisplayLayouts(a: DisplayLayout, b: DisplayLayout): number {
	if (a.displayId !== b.displayId) {
		return a.displayId < b.displayId ? -1 : 1;
	}

	if (a.origin.x !== b.origin.x) {
		return a.origin.x - b.origin.x;
	}

	return a.origin.y - b.origin.y;
}

/** Canonical serialization of one display entry: id, origin, extent, scale. */
function serializeDisplayLayout(entry: DisplayLayout): string {
	return `${entry.displayId}:${entry.origin.x},${entry.origin.y}:${entry.size.width}x${entry.size.height}:${entry.scale}`;
}

/**
 * Hash a display topology into the `layoutHash` a frame carries: FNV-1a
 * (32-bit, lowercase hex, zero-padded) over the canonical serialization of
 * the displays, sorted so the hash is enumeration-order independent — the
 * same physical layout yields the same hash no matter how the platform
 * enumerated it, and any change to a display's id, origin, extent, scale
 * (or the display count) yields a different one. Pure and deterministic;
 * no crypto dependency. Degenerate entries throw instead of hashing
 * garbage. Collisions are theoretically possible (32 bits) and merely
 * miss an invalidation, never mint a false frame: `isFrameValid` stays
 * the gate.
 */
export function frameFingerprint(layout: readonly DisplayLayout[]): string {
	const entries = [...layout];
	for (const entry of entries) {
		if (typeof entry.displayId !== 'string' || entry.displayId === '') {
			throw new TypeError(`frameFingerprint: displayId must be a non-empty string, got ${String(entry?.displayId)}`);
		}

		if (!isFiniteNumber(entry.origin?.x) || !isFiniteNumber(entry.origin?.y)) {
			throw new TypeError(`frameFingerprint: origin.x and origin.y must be finite numbers, got ${String(entry?.origin?.x)}, ${String(entry?.origin?.y)}`);
		}

		if (!isPositiveNumber(entry.size?.width) || !isPositiveNumber(entry.size?.height)) {
			throw new TypeError(`frameFingerprint: size.width and size.height must be finite numbers greater than zero, got ${String(entry?.size?.width)}, ${String(entry?.size?.height)}`);
		}

		if (!isPositiveNumber(entry.scale)) {
			throw new TypeError(`frameFingerprint: scale must be a finite number greater than zero, got ${String(entry.scale)}`);
		}
	}

	entries.sort(compareDisplayLayouts);
	const serialized = entries.map(serializeDisplayLayout).join(';');
	return fnv1a32(serialized).toString(16).padStart(8, '0');
}
