/**
 * The target ladder: uia → cdp → ocr → coord (M8.1 / WS8.1).
 *
 * A workflow step that acts on something must say WHAT, in the most
 * durable way available: an element ref from a snapshot (uia), a browser
 * node or selector (cdp), on-screen text (ocr), or a bare screen point
 * (coord). Durability decreases down the ladder — refs go stale when a
 * window rebuilds, text reflows, coordinates drift with any layout
 * change — so resolution tries the rungs in order and stops at the FIRST
 * success. The order is fixed and exported ({@link TARGET_RUNGS}); the
 * result records every rung touched with a reason, so a fallback is
 * explainable ("uia: ref e12 not found; cdp: no browser attached;
 * resolved via ocr").
 *
 * Pure and injectable: this module owns the ladder POLICY (order,
 * skip/fail/success bookkeeping, per-attempt reasons, the typed
 * total-failure error) and nothing else. Every rung's actual resolution
 * is an injected async function — the runner wires real
 * UIA/CDP/OCR/coordinate implementations at run time, and tests wire
 * fakes. Rung specs are OPEN shapes: an implementation may accept richer
 * fields than the validator requires (an OCR engine can take hints);
 * {@link targetRungProblem} checks only what the ladder must be able to
 * rely on, and format.ts reuses the same authority at save time.
 *
 * resolveTarget never throws. A structurally invalid rung spec, a
 * missing resolver, or a rejecting attempt is recorded as that rung's
 * failure reason; when every rung fails, the result carries a typed
 * TARGET_UNRESOLVED error plus the full attempt trace.
 */
import {type AssertNever} from '../core/types.js';
import {type WorkflowError, workflowError} from './errors.js';

// ─── Rungs and specs ────────────────────────────────────────────────────────────

/** The ladder rungs, in resolution order. */
export type TargetRung = 'uia' | 'cdp' | 'ocr' | 'coord';

/** Every rung in ladder order — the single source of the uia → cdp → ocr → coord policy. */
export const TARGET_RUNGS = ['uia', 'cdp', 'ocr', 'coord'] as const satisfies readonly TargetRung[];

/** `never` when TARGET_RUNGS covers every TargetRung; a compile error otherwise. */
export type MissingTargetRungs = AssertNever<Exclude<TargetRung, (typeof TARGET_RUNGS)[number]>>;

/** uia spec: an element ref minted by a snapshot (e12-style). */
export type UiaTargetSpec = {
	ref: string;
};

/** cdp spec: a browser node or a CSS selector — at least one of the two. */
export type CdpTargetSpec = {
	backendNodeId?: number | undefined;
	selector?: string | undefined;
};

/** ocr spec: text to find on screen, optionally confined to a region. */
export type OcrTargetSpec = {
	text: string;
	region?: readonly [number, number, number, number] | undefined;
};

/** coord spec: an absolute screen point. */
export type CoordTargetSpec = {
	x: number;
	y: number;
};

/** A screen point in image space, the unit the runner dispatches input to. */
export type TargetPoint = {x: number; y: number};

/** What one rung resolved: the payload the step's execution needs. */
export type ResolvedTarget =
	| {rung: 'uia'; point: TargetPoint; detail: string}
	| {rung: 'cdp'; detail: string; backendNodeId?: number | undefined}
	| {rung: 'ocr'; point: TargetPoint; detail: string}
	| {rung: 'coord'; point: TargetPoint; detail: string};

/**
 * A target specification: which rungs the author recorded, in
 * decreasing durability. Every rung is optional; the ladder tries the
 * ones that are present, in fixed order. A structural superset of what
 * each rung needs is fine — rung specs are open (see the module header).
 */
export type WorkflowTargetSpec = {
	uia?: UiaTargetSpec | undefined;
	cdp?: CdpTargetSpec | undefined;
	ocr?: OcrTargetSpec | undefined;
	coord?: CoordTargetSpec | undefined;
};

// ─── Resolvers and results ─────────────────────────────────────────────────────

/** What a wired uia resolver returns: the element's clickable point plus context. */
export type UiaResolution = {point: TargetPoint; detail: string};
/** What a wired cdp resolver returns: dispatch metadata for the browser input path. */
export type CdpResolution = {detail: string; backendNodeId?: number | undefined};
/** What a wired ocr resolver returns: where the text was found plus context. */
export type OcrResolution = {point: TargetPoint; detail: string};
/** What a wired coord resolver returns: the point, plus whatever context the caller gave. */
export type CoordResolution = {point: TargetPoint; detail: string};

/**
 * Injected per-rung resolvers. Each resolver must return the resolution
 * shape of its OWN rung (the ladder cannot check this — it is the
 * wiring contract) and signal failure by rejecting with an Error whose
 * message becomes that rung's attempt reason.
 */
export type TargetRungs = {
	uia?: ((spec: UiaTargetSpec) => Promise<UiaResolution>) | undefined;
	cdp?: ((spec: CdpTargetSpec) => Promise<CdpResolution>) | undefined;
	ocr?: ((spec: OcrTargetSpec) => Promise<OcrResolution>) | undefined;
	coord?: ((spec: CoordTargetSpec) => Promise<CoordResolution>) | undefined;
};

/** One rung the ladder touched: what happened and why. */
export type TargetAttempt = {
	rung: TargetRung;
	/** success — this rung resolved and the ladder stopped; skipped — no spec; failed — tried and could not. */
	outcome: 'success' | 'skipped' | 'failed';
	/** Stable, human-readable explanation for the attempt trace. */
	reason: string;
};

/** Result of {@link resolveTarget}: the first successful rung, or the typed total failure. */
export type TargetLadderResult =
	| {ok: true; used: TargetRung; target: ResolvedTarget; attempts: readonly TargetAttempt[]}
	| {ok: false; used: null; attempts: readonly TargetAttempt[]; error: WorkflowError};

// ─── Spec validation ───────────────────────────────────────────────────────────

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteRegion(value: unknown): value is readonly [number, number, number, number] {
	return Array.isArray(value) && value.length === 4 && value.every(isFiniteNumber);
}

/**
 * Validate one rung spec structurally: the reason it cannot be
 * attempted, or null when usable. One authority shared by the ladder (a
 * bad spec fails that rung, recorded in attempts) and the format
 * validator (a bad spec is a save-time error) — so save-time and
 * run-time can never disagree about what a usable spec is.
 */
export function targetRungProblem(rung: TargetRung, spec: unknown): string | null {
	if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
		return `${rung} spec must be an object`;
	}

	switch (rung) {
		case 'uia': {
			const {ref} = spec as Record<string, unknown>;
			return typeof ref === 'string' && ref.trim().length > 0
				? null
				: 'uia.ref must be a non-empty element ref (e.g. "e12" from a snapshot)';
		}

		case 'cdp': {
			const {backendNodeId, selector} = spec as Record<string, unknown>;
			const hasNode = typeof backendNodeId === 'number' && Number.isInteger(backendNodeId) && backendNodeId > 0;
			const hasSelector = typeof selector === 'string' && selector.trim().length > 0;
			return hasNode || hasSelector
				? null
				: 'cdp spec needs backendNodeId or selector (backendNodeId must be a positive integer; selector must be a non-empty string)';
		}

		case 'ocr': {
			const {text, region} = spec as Record<string, unknown>;
			if (typeof text !== 'string' || text.trim().length === 0) {
				return 'ocr.text must be a non-empty string to find on screen';
			}

			if (region !== undefined && !isFiniteRegion(region)) {
				return 'ocr.region must be four finite numbers [x, y, width, height]';
			}

			return null;
		}

		case 'coord': {
			const {x, y} = spec as Record<string, unknown>;
			return isFiniteNumber(x) && isFiniteNumber(y)
				? null
				: 'coord spec needs finite x and y numbers';
		}
	}
}

// ─── The ladder ─────────────────────────────────────────────────────────────────

/**
 * Resolve a target through the ladder uia → cdp → ocr → coord, stopping
 * at the first success. Only rungs the spec declares are attempted;
 * skipped rungs are still recorded so the trace shows the whole ladder.
 * Never throws: failures land in `attempts`, and a total failure returns
 * a typed TARGET_UNRESOLVED error.
 */
export async function resolveTarget(spec: WorkflowTargetSpec, rungs: TargetRungs = {}): Promise<TargetLadderResult> {
	const attempts: TargetAttempt[] = [];

	for (const rung of TARGET_RUNGS) {
		const rungSpec = spec[rung];
		if (rungSpec === undefined) {
			attempts.push({rung, outcome: 'skipped', reason: `no ${rung} spec in the target`});
			continue;
		}

		const problem = targetRungProblem(rung, rungSpec);
		if (problem !== null) {
			attempts.push({rung, outcome: 'failed', reason: problem});
			continue;
		}

		const resolve = rungs[rung] as ((input: unknown) => Promise<UiaResolution | CdpResolution | OcrResolution | CoordResolution>) | undefined;
		if (resolve === undefined) {
			attempts.push({rung, outcome: 'failed', reason: `no ${rung} resolver wired`});
			continue;
		}

		try {
			// The ladder is sequential by definition: each rung is attempted
			// only because the previous, more durable one failed.
			// eslint-disable-next-line no-await-in-loop
			const resolution = await resolve(rungSpec);
			attempts.push({rung, outcome: 'success', reason: `resolved via ${rung}`});
			return {
				ok: true, used: rung, target: {rung, ...resolution} as ResolvedTarget, attempts,
			};
		} catch (error) {
			attempts.push({rung, outcome: 'failed', reason: error instanceof Error ? error.message : String(error)});
		}
	}

	const failures = attempts
		.filter((attempt) => attempt.outcome === 'failed')
		.map((attempt) => `${attempt.rung}: ${attempt.reason}`)
		.join('; ');

	const error: WorkflowError = failures.length > 0
		? workflowError(
			'TARGET_UNRESOLVED',
			`No target rung could resolve the target. Failures: ${failures}.`,
			'Capture a fresh snapshot for a uia ref, attach the browser for cdp, or record a coord fallback point.',
		)
		: workflowError(
			'TARGET_UNRESOLVED',
			'The target declares none of uia, cdp, ocr or coord — there is nothing to resolve.',
			'Add at least one rung spec to the step target.',
		);

	return {
		ok: false, used: null, attempts, error,
	};
}
