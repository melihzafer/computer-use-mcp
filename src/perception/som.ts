/**
 * Set-of-Marks SVG overlay (M5b).
 *
 * `buildSomSvg(elements, refs, frame)` draws every element of a snapshot
 * as a box with a label chip carrying the ref the snapshot already
 * minted — the same `[eN]` the text listing shows, so the model can go
 * from a marked screenshot straight to an actionable ref.
 *
 * - Frame-aware: element bounds are physical desktop pixels; the frame's
 *   `origin` and `scale` map them into the captured image's pixel space
 *   (`(bounds - origin) × scale`), exactly like core/screenspace's
 *   conversions, so the overlay aligns with the screenshot at any DPI.
 * - Bounded output: labels are capped at {@link DEFAULT_SOM_MAX_LABELS}
 *   marks; the remainder are counted in a small corner note instead of
 *   drowning the capture. Elements with degenerate (empty/invisible)
 *   bounds and elements outside the ref assignment get no mark.
 * - Self-contained: system monospace fonts, no `<image>`, no external
 *   references — an SVG that renders offline and fetches nothing. The
 *   only text inside is the generated `[eN]` label, never untrusted
 *   element text.
 */
import {
	deterministicOrder,
	hasRealRect,
	matchEntry,
	type PerceptionElement,
	type RefAssignment,
	type RefEntry,
} from './refs.js';

/**
 * The frame a SoM is drawn over, matching core/screenspace's `Frame`
 * structurally: `origin` is the display's top-left in desktop (physical)
 * coordinates — negative for displays placed left of or above the
 * primary — `size` the captured image size in pixels, and `scale` the
 * captured pixels per desktop unit.
 */
export type SomFrame = {
	origin: {x: number; y: number};
	size: {width: number; height: number};
	scale: number;
};

/** Options accepted by {@link buildSomSvg}. */
export type BuildSomSvgOptions = {
	/** Cap on drawn marks; further elements are counted in a corner note. Default: {@link DEFAULT_SOM_MAX_LABELS}. */
	maxLabels?: number;
};

/** Default label cap: denser overlays stop helping and start hiding. */
export const DEFAULT_SOM_MAX_LABELS = 60;

/** Mark colour: high-contrast orange that reads on light and dark captures. */
const MARK_COLOR = '#e8590c';

/** Locally-installed monospace stack only — an SVG overlay never fetches assets. */
const MONOSPACE_FONT = 'Consolas, \'Cascadia Mono\', \'Courier New\', monospace';

// Label chip geometry, in SVG units of a 12px monospace label.
const CHIP_HEIGHT = 16;
const CHIP_TEXT_OFFSET_X = 4;
const CHIP_TEXT_OFFSET_Y = 12;
const CHIP_TEXT_WIDTH = 7;
const CHIP_PADDING = 8;
const BOX_STROKE_WIDTH = 2;

/** Format an SVG coordinate: two decimals, no trailing zeros, no negative zero. */
function svgNum(value: number): string {
	const rounded = Math.round(value * 100) / 100;
	return `${Object.is(rounded, -0) ? 0 : rounded}`;
}

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);

/** Fail fast on a degenerate frame, in the repo's TypeError style. */
function validateSomFrame(frame: SomFrame): void {
	const {origin, size, scale} = frame;
	if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y)) {
		throw new TypeError('buildSomSvg: frame.origin must be finite {x, y} numbers.');
	}

	if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
		throw new TypeError('buildSomSvg: frame.size must be positive finite {width, height} numbers.');
	}

	if (!Number.isFinite(scale) || scale <= 0) {
		throw new TypeError('buildSomSvg: frame.scale must be a positive finite number.');
	}
}

/** One mark: the element box plus a chip labelled with its snapshot ref. */
function renderMark(entry: RefEntry, frame: SomFrame): string {
	const {bounds} = entry.element;
	const x = (bounds.x - frame.origin.x) * frame.scale;
	const y = (bounds.y - frame.origin.y) * frame.scale;
	const width = bounds.width * frame.scale;
	const height = bounds.height * frame.scale;

	const label = `[${entry.ref}]`;
	const chipWidth = CHIP_PADDING + (CHIP_TEXT_WIDTH * label.length);
	let chipY = y - CHIP_HEIGHT - BOX_STROKE_WIDTH;
	if (chipY < 0) {
		// Kutu ekranın tepesine bitişikse etiketi kutunun içine al.
		chipY = y + BOX_STROKE_WIDTH;
	}

	chipY = clamp(chipY, 0, Math.max(0, frame.size.height - CHIP_HEIGHT));
	const chipX = clamp(x, 0, Math.max(0, frame.size.width - chipWidth));

	return [
		`<rect x="${svgNum(x)}" y="${svgNum(y)}" width="${svgNum(width)}" height="${svgNum(height)}" fill="none" stroke="${MARK_COLOR}" stroke-width="${BOX_STROKE_WIDTH}"/>`,
		`<rect x="${svgNum(chipX)}" y="${svgNum(chipY)}" width="${svgNum(chipWidth)}" height="${CHIP_HEIGHT}" fill="${MARK_COLOR}"/>`,
		`<text x="${svgNum(chipX + CHIP_TEXT_OFFSET_X)}" y="${svgNum(chipY + CHIP_TEXT_OFFSET_Y)}" font-family="${MONOSPACE_FONT}" font-size="12" fill="#ffffff">${label}</text>`,
	].join('\n');
}

/**
 * Build the SoM overlay for a snapshot: one box + chip per element, in
 * the same deterministic order the refs were assigned in, labelled with
 * the `refs` assignment's ids. Marks beyond `maxLabels` are skipped and
 * counted in a corner note; elements with no matching ref entry or with
 * degenerate bounds get no mark (the text listing still names them).
 */
export function buildSomSvg(elements: readonly PerceptionElement[], refs: RefAssignment, frame: SomFrame, options: BuildSomSvgOptions = {}): string {
	validateSomFrame(frame);
	if (options.maxLabels !== undefined && (!Number.isInteger(options.maxLabels) || options.maxLabels < 1)) {
		throw new TypeError(`buildSomSvg: maxLabels must be a positive integer when given; received ${options.maxLabels}.`);
	}

	const maxLabels = options.maxLabels ?? DEFAULT_SOM_MAX_LABELS;
	const width = svgNum(frame.size.width);
	const height = svgNum(frame.size.height);
	const lines: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
	];

	let drawn = 0;
	let unmarked = 0;
	for (const element of deterministicOrder(elements)) {
		if (!hasRealRect(element.bounds)) {
			continue;
		}

		const entry = matchEntry(refs.entries, element);
		if (entry === null) {
			// Atamanın dışındaki elemana ref paylaşamayız.
			continue;
		}

		if (drawn >= maxLabels) {
			unmarked += 1;
			continue;
		}

		lines.push(renderMark(entry, frame));
		drawn += 1;
	}

	if (unmarked > 0) {
		const noteY = Math.max(12, frame.size.height - 8);
		lines.push(`<text x="8" y="${svgNum(noteY)}" font-family="${MONOSPACE_FONT}" font-size="12" fill="#666666">+${unmarked} more elements (not marked)</text>`);
	}

	lines.push('</svg>');
	return lines.join('\n');
}
