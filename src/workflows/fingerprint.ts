/**
 * Environment fingerprinting for workflows v2 (M8.1 / WS8.1).
 *
 * A workflow recorded on one desktop can misfire on another — a
 * different monitor layout moves every coordinate, a different window
 * set changes what a title match means. The fingerprint captures the
 * parts of the environment recorded targets depend on, as a STABLE
 * hash:
 *
 * - displays, SORTED BY ID, each contributing its id, origin (x, y),
 *   size (width, height), scale and dpi. Enumeration order never changes
 *   the hash: a shuffled AllScreens walk produces the same value,
 *   because the canonical form is sorted before hashing.
 * - window titles (optional), each passed through `sanitizeUntrusted`
 *   (perception/refs.ts) — window titles are untrusted text, and the
 *   sanitiser strips bidi/zero-width characters, collapses control
 *   characters and neutralises `[eN]` ref-token spoofing, so none of
 *   those can smuggle a difference past a later comparison. Sanitised
 *   titles are length-framed, sorted by CODE UNITS (never locale: a
 *   locale-aware sort would break stability across machines) and blank
 *   titles are dropped (an empty title carries no stable identity).
 * - the hash is two 32-bit FNV-1a passes over the canonical form — one
 *   forward, one over the reversed text with a second seed — combined
 *   into 16 hex characters. Deterministic, synchronous,
 *   dependency-free. NOT a security boundary: collisions are possible
 *   in principle and the fingerprint only guards workflow replay, the
 *   same class of problem as replaying a v1 macro on a changed desktop.
 *
 * Pure and total: no I/O, no clock, never throws. Malformed display
 * entries are skipped (mirroring displays.helpers' normalizeDisplays
 * tolerance: non-finite geometry or non-positive size makes an entry
 * unusable), a non-finite scale canonicalises to 1 and a non-finite dpi
 * to 0, so junk degrades instead of exploding.
 */
import {sanitizeUntrusted} from '../perception/refs.js';

// ─── Input and output shapes ────────────────────────────────────────────────────

/**
 * One display for fingerprinting. A structural subset of the displays
 * tool's `DisplayInfo`, so `DisplayInfo[]` feeds straight in; `scale`
 * and `dpi` are optional because not every platform reports them.
 */
export type FingerprintDisplay = {
	/** Sort key; the primary display is conventionally id 0. */
	id: number;
	/** Origin in physical pixels. */
	x: number;
	y: number;
	width: number;
	height: number;
	/** Per-monitor scale; non-finite/non-positive canonicalises to 1. */
	scale?: number | undefined;
	/** Physical DPI when the platform reports it; non-finite canonicalises to 0. */
	dpi?: number | undefined;
};

/** What {@link environmentFingerprint} observes. */
export type FingerprintInput = {
	displays: readonly FingerprintDisplay[];
	/** Window titles in any order; sanitised, blank-dropped, sorted. */
	windowTitles?: readonly string[] | undefined;
};

/** Composition version; bump when the canonical form changes meaning. */
export const FINGERPRINT_VERSION = 1;

/** A captured environment: a composition version plus a stable hash. */
export type EnvironmentFingerprint = {
	/** Composition version; fingerprints from different versions never compare equal. */
	version: number;
	/** 16 lowercase hex characters: two 32-bit FNV-1a passes over the canonical form. */
	hash: string;
};

// ─── Canonical form ────────────────────────────────────────────────────────────

const FNV_OFFSET_BASIS = 0x811c_9dc5;
const FNV_PRIME = 0x0100_0193;
/**
 * Second pass seed: a different offset basis decorrelates the backward
 * pass. Hashing is the one place this module needs real bitwise
 * operators — xor and the unsigned shift ARE the FNV-1a algorithm.
 */
/* eslint-disable no-bitwise -- FNV-1a is defined in terms of xor/shift */
const FNV_SECOND_SEED = FNV_OFFSET_BASIS ^ 0x9e37_79b9;

/** One 32-bit FNV-1a pass over `text`, hex-encoded. */
function fnv1a(text: string, seed: number): string {
	let hash = seed;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, FNV_PRIME);
	}

	return (hash >>> 0).toString(16).padStart(8, '0');
}
/* eslint-enable no-bitwise */

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Code-unit comparison — locale-independent and therefore stable across
 * machines, unlike `localeCompare` whose collation order varies by
 * locale (Turkish and English machines must hash the same titles the
 * same way).
 */
function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonicalise one display into its hash row, or null when the entry is
 * unusable (non-object, non-finite geometry, non-positive size — the
 * same tolerance normalizeDisplays applies to the displays payload).
 */
function displayRow(display: unknown): {id: number; row: string} | null {
	if (typeof display !== 'object' || display === null) {
		return null;
	}

	const {id, x, y, width, height} = display as Record<string, unknown>;
	if (!isFiniteNumber(id) || !isFiniteNumber(x) || !isFiniteNumber(y)
		|| !isFiniteNumber(width) || !isFiniteNumber(height)
		|| width <= 0 || height <= 0) {
		return null;
	}

	const {scale, dpi} = display as Record<string, unknown>;
	const canonicalScale = isFiniteNumber(scale) && scale > 0 ? scale : 1;
	const canonicalDpi = isFiniteNumber(dpi) ? dpi : 0;
	return {id, row: `d${id}:${x},${y},${width},${height},${canonicalScale},${canonicalDpi}`};
}

/**
 * Sanitised, sorted, length-framed title rows. The length frame makes
 * the canonical form unambiguous: a title containing `|t:` can never be
 * confused with two titles, because each row declares its own extent.
 */
function titleRows(titles: readonly string[]): string[] {
	return titles
		.map((title) => sanitizeUntrusted(title))
		.filter((title) => title.length > 0)
		.sort(compareCodeUnits)
		.map((title) => `t${title.length}:${title}`);
}

/**
 * Build the stable environment fingerprint. Displays are sorted by id
 * (equal ids keep input order — the sort is stable), invalid entries are
 * skipped, and titles (when supplied) are sanitised, blank-dropped and
 * sorted. Pure: the same environment always produces the same
 * {version, hash}.
 */
export function environmentFingerprint(input: FingerprintInput): EnvironmentFingerprint {
	const displays = (Array.isArray(input.displays) ? input.displays : [])
		.map(displayRow)
		.filter((entry): entry is {id: number; row: string} => entry !== null)
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

	const titles = titleRows(Array.isArray(input.windowTitles) ? input.windowTitles : []);

	const canonical = [
		`fp${FINGERPRINT_VERSION}`,
		...displays.map((display) => display.row),
		...titles,
	].join('|');

	const forward = fnv1a(canonical, FNV_OFFSET_BASIS);
	const backward = fnv1a([...canonical].reverse().join(''), FNV_SECOND_SEED);
	return {version: FINGERPRINT_VERSION, hash: `${forward}${backward}`};
}

// ─── Comparison ──────────────────────────────────────────────────────────────────

/**
 * Do two fingerprints describe the same environment? Both must be
 * present with an equal version AND hash. An absent side can never
 * confirm sameness, so it returns false — fail-closed, the same default
 * isToolErrorCode applies to junk. What an absent fingerprint MEANS
 * (skip the guard, or refuse to run) is the runner's policy decision;
 * this function only ever answers "confirmed same".
 */
export function sameFingerprint(
	a: EnvironmentFingerprint | undefined,
	b: EnvironmentFingerprint | undefined,
): boolean {
	if (a === undefined || b === undefined) {
		return false;
	}

	return a.version === b.version && a.hash === b.hash;
}

// ─── Structural guard ───────────────────────────────────────────────────────────

/** The exact shape a fingerprint serialises to: 16 lowercase hex characters. */
const FINGERPRINT_HASH_RE = /^[0-9a-f]{16}$/u;

/**
 * Structural guard for a fingerprint crossing a boundary (workflow JSON
 * being validated by the format layer). A positive integer version and
 * a 16-lowercase-hex hash are required — anything else fails closed.
 */
export function isValidFingerprint(value: unknown): value is EnvironmentFingerprint {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const {version, hash} = value as Record<string, unknown>;
	return typeof version === 'number' && Number.isInteger(version) && version > 0
		&& typeof hash === 'string' && FINGERPRINT_HASH_RE.test(hash);
}
