import {describe, expect, it} from 'vitest';
import type {TargetRung, TargetRungs, WorkflowTargetSpec} from './targets.js';
import {resolveTarget, targetRungProblem, TARGET_RUNGS} from './targets.js';

// ─── Sahte rung çözücüler ──────────────────────────────────────────────────────

type RungCall = {rung: string; spec: unknown};

/** uia çözücüsü: çağrıyı kaydeder; failWith verilmişse onu fırlatır, yoksa nokta döndürür. */
function makeUia(calls: RungCall[], failWith?: unknown): NonNullable<TargetRungs['uia']> {
	return async (spec) => {
		calls.push({rung: 'uia', spec});
		if (failWith !== undefined) {
			// Deliberately throw a non-Error to verify the ladder stringifies it.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw failWith;
		}

		return {point: {x: 100, y: 200}, detail: 'uia e12'};
	};
}

/** cdp çözücüsü: aynı sözleşme, cdp çözüm şekliyle. */
function makeCdp(calls: RungCall[], failWith?: unknown): NonNullable<TargetRungs['cdp']> {
	return async (spec) => {
		calls.push({rung: 'cdp', spec});
		if (failWith !== undefined) {
			// Deliberately throw a non-Error to verify the ladder stringifies it.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw failWith;
		}

		return {detail: 'cdp node 42', backendNodeId: 42};
	};
}

/** ocr çözücüsü: aynı sözleşme, ocr çözüm şekliyle. */
function makeOcr(calls: RungCall[], failWith?: unknown): NonNullable<TargetRungs['ocr']> {
	return async (spec) => {
		calls.push({rung: 'ocr', spec});
		if (failWith !== undefined) {
			// Deliberately throw a non-Error to verify the ladder stringifies it.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw failWith;
		}

		return {point: {x: 30, y: 40}, detail: 'ocr "Save"'};
	};
}

/** coord çözücüsü: aynı sözleşme, coord çözüm şekliyle. */
function makeCoord(calls: RungCall[], failWith?: unknown): NonNullable<TargetRungs['coord']> {
	return async (spec) => {
		calls.push({rung: 'coord', spec});
		if (failWith !== undefined) {
			// Deliberately throw a non-Error to verify the ladder stringifies it.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw failWith;
		}

		return {point: {x: 9, y: 9}, detail: 'coord fallback'};
	};
}

const ALL_RUNGS: WorkflowTargetSpec = {
	uia: {ref: 'e12'}, cdp: {selector: '#ok'}, ocr: {text: 'Save'}, coord: {x: 1, y: 2},
};

describe('resolveTarget', () => {
	it('resolves via the first rung and stops — later rungs are never called', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget(ALL_RUNGS, {
			uia: makeUia(calls),
			cdp: makeCdp(calls),
			ocr: makeOcr(calls),
			coord: makeCoord(calls),
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.used).toBe('uia');
			expect(result.target).toEqual({rung: 'uia', point: {x: 100, y: 200}, detail: 'uia e12'});
			expect(result.attempts).toEqual([{rung: 'uia', outcome: 'success', reason: 'resolved via uia'}]);
		}

		expect(calls.map((call) => call.rung)).toEqual(['uia']);
	});

	it('falls back to cdp when uia rejects, recording the uia reason', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget({uia: {ref: 'e12'}, cdp: {selector: '#ok'}}, {
			uia: makeUia(calls, new Error('ref e12 is stale')),
			cdp: makeCdp(calls),
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.used).toBe('cdp');
			expect(result.target).toEqual({rung: 'cdp', detail: 'cdp node 42', backendNodeId: 42});
			expect(result.attempts).toEqual([
				{rung: 'uia', outcome: 'failed', reason: 'ref e12 is stale'},
				{rung: 'cdp', outcome: 'success', reason: 'resolved via cdp'},
			]);
		}
	});

	it('walks the whole ladder to the coord fallback', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget(ALL_RUNGS, {
			uia: makeUia(calls, new Error('uia down')),
			cdp: makeCdp(calls, new Error('no browser attached')),
			ocr: makeOcr(calls, new Error('text not on screen')),
			coord: makeCoord(calls),
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.used).toBe('coord');
			expect(result.attempts.map((attempt) => attempt.rung)).toEqual(['uia', 'cdp', 'ocr', 'coord']);
			expect(result.attempts.filter((attempt) => attempt.outcome === 'failed')).toHaveLength(3);
		}
	});

	it('returns a typed TARGET_UNRESOLVED error when every rung fails', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget(ALL_RUNGS, {
			uia: makeUia(calls, new Error('ref gone')),
			cdp: makeCdp(calls, new Error('cdp down')),
			ocr: makeOcr(calls, new Error('ocr down')),
			coord: makeCoord(calls, new Error('coord out of bounds')),
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.used).toBeNull();
			expect(result.error.code).toBe('TARGET_UNRESOLVED');
			expect(result.error.message).toContain('ref gone');
			expect(result.error.message).toContain('cdp down');
			expect(result.error.message).toContain('ocr down');
			expect(result.error.message).toContain('coord out of bounds');
			expect(result.attempts).toHaveLength(4);
			expect(result.attempts.every((attempt) => attempt.outcome === 'failed')).toBe(true);
		}
	});

	it('records skipped rungs between attempted ones, in ladder order', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget({uia: {ref: 'e1'}, coord: {x: 0, y: 0}}, {
			uia: makeUia(calls, new Error('uia failed')),
			coord: makeCoord(calls),
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.attempts).toEqual([
				{rung: 'uia', outcome: 'failed', reason: 'uia failed'},
				{rung: 'cdp', outcome: 'skipped', reason: 'no cdp spec in the target'},
				{rung: 'ocr', outcome: 'skipped', reason: 'no ocr spec in the target'},
				{rung: 'coord', outcome: 'success', reason: 'resolved via coord'},
			]);
		}
	});

	it('returns nothing-to-resolve when the spec declares no rungs at all', async () => {
		const result = await resolveTarget({}, {});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe('TARGET_UNRESOLVED');
			expect(result.error.message).toContain('nothing to resolve');
			expect(result.attempts.map((attempt) => attempt.outcome)).toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
		}
	});

	it('records a missing resolver as that rung failure instead of throwing', async () => {
		const result = await resolveTarget({uia: {ref: 'e1'}}, {});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.attempts[0]).toEqual({rung: 'uia', outcome: 'failed', reason: 'no uia resolver wired'});
		}
	});

	it('fails a rung whose spec is structurally invalid, without calling it', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget({uia: {ref: ''}, coord: {x: 1, y: 2}}, {
			uia: makeUia(calls),
			coord: makeCoord(calls),
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.used).toBe('coord');
			expect(result.attempts[0]?.outcome).toBe('failed');
			expect(result.attempts[0]?.reason).toContain('uia.ref');
		}

		expect(calls.map((call) => call.rung)).toEqual(['coord']);
	});

	it('captures non-Error rejection reasons as strings', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget({ocr: {text: 'Save'}, coord: {x: 3, y: 4}}, {
			ocr: makeOcr(calls, 'ocr crashed hard'),
			coord: makeCoord(calls),
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			// uia/cdp are skipped and recorded first; the non-Error throw is the ocr attempt.
			const ocrAttempt = result.attempts.find((attempt) => attempt.rung === 'ocr');
			expect(ocrAttempt?.outcome).toBe('failed');
			expect(ocrAttempt?.reason).toBe('ocr crashed hard');
		}
	});

	it('never rejects, even when every wired rung throws', async () => {
		const calls: RungCall[] = [];
		const result = await resolveTarget({uia: {ref: 'e1'}, cdp: {backendNodeId: 4}}, {
			uia: makeUia(calls, new Error('x')),
			cdp: makeCdp(calls, new Error('y')),
		});

		expect(result.ok).toBe(false);
		expect(result).toHaveProperty('error');
	});
});

describe('targetRungProblem', () => {
	it('accepts each rung spec shape it requires', () => {
		const specs: readonly [TargetRung, unknown][] = [
			['uia', {ref: 'e12'}],
			['cdp', {backendNodeId: 42}],
			['cdp', {selector: '#submit'}],
			['cdp', {backendNodeId: 42, selector: '#submit'}],
			['ocr', {text: 'Save'}],
			['ocr', {text: 'Save', region: [0, 0, 100, 50]}],
			['coord', {x: -100, y: 200}],
		];

		for (const [rung, spec] of specs) {
			expect(targetRungProblem(rung, spec), `${rung} spec should be valid`).toBeNull();
		}
	});

	it('rejects each rung spec shape it cannot rely on', () => {
		const bad: readonly [TargetRung, unknown, RegExp][] = [
			['uia', null, /object/],
			['uia', {ref: ''}, /uia\.ref/],
			['uia', {ref: 12}, /uia\.ref/],
			['cdp', {}, /backendNodeId or selector/],
			['cdp', {backendNodeId: 1.5}, /backendNodeId or selector/],
			['cdp', {backendNodeId: 0}, /backendNodeId or selector/],
			['cdp', {selector: '  '}, /backendNodeId or selector/],
			['ocr', {text: '  '}, /ocr\.text/],
			['ocr', {text: 'x', region: [0, 0, 100]}, /ocr\.region/],
			['ocr', {text: 'x', region: 'all'}, /ocr\.region/],
			['coord', {x: 'a', y: 1}, /coord/],
			['coord', {x: Number.NaN, y: 1}, /coord/],
		];

		for (const [rung, spec, pattern] of bad) {
			const problem = targetRungProblem(rung, spec);
			expect(problem, `${rung} spec ${JSON.stringify(spec)} should be invalid`).not.toBeNull();
			expect(problem).toMatch(pattern);
		}
	});

	it('pins the ladder order', () => {
		expect(TARGET_RUNGS).toEqual(['uia', 'cdp', 'ocr', 'coord']);
	});
});

it('WorkflowTargetSpec accepts all four rung specs at once', () => {
	const spec: WorkflowTargetSpec = {
		uia: {ref: 'e12'},
		cdp: {backendNodeId: 42, selector: '#x'},
		ocr: {text: 'Save', region: [0, 0, 10, 10]},
		coord: {x: 1, y: 2},
	};

	expect(spec.uia?.ref).toBe('e12');
});
