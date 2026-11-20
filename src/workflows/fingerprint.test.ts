import {describe, expect, it} from 'vitest';
import {
	environmentFingerprint,
	FINGERPRINT_VERSION,
	isValidFingerprint,
	sameFingerprint,
	type FingerprintDisplay,
} from './fingerprint.js';

// ─── Test ekranları ────────────────────────────────────────────────────────────

const DISPLAYS: readonly FingerprintDisplay[] = [
	{
		id: 0, x: 0, y: 0, width: 2560, height: 1440, scale: 1, dpi: 96,
	},
	{
		id: 1, x: 2560, y: 0, width: 1920, height: 1080, scale: 1.25, dpi: 120,
	},
];

describe('environmentFingerprint', () => {
	it('is deterministic for the same input', () => {
		const a = environmentFingerprint({displays: DISPLAYS});
		const b = environmentFingerprint({displays: DISPLAYS});
		expect(a).toEqual(b);
	});

	it('produces a versioned 16-character lowercase hex hash', () => {
		const {version, hash} = environmentFingerprint({displays: DISPLAYS});
		expect(version).toBe(FINGERPRINT_VERSION);
		expect(hash).toMatch(/^[0-9a-f]{16}$/u);
	});

	it('ignores display enumeration order (sorted by id before hashing)', () => {
		const sorted = environmentFingerprint({displays: DISPLAYS});
		const shuffled = environmentFingerprint({displays: [...DISPLAYS].reverse()});
		expect(sorted.hash).toBe(shuffled.hash);
	});

	it('changes when any display geometry field changes', () => {
		const base = environmentFingerprint({displays: DISPLAYS});
		const mutations: readonly Partial<FingerprintDisplay>[] = [
			{x: 100}, {y: 100}, {width: 1280}, {height: 720}, {scale: 1.5}, {dpi: 144},
		];

		for (const overrides of mutations) {
			const changed = [...DISPLAYS];
			changed[1] = {...changed[1]!, ...overrides};
			const fingerprint = environmentFingerprint({displays: changed});
			expect(fingerprint.hash, `mutation ${JSON.stringify(overrides)} should change the hash`).not.toBe(base.hash);
		}
	});

	it('changes when a display is added or removed', () => {
		const base = environmentFingerprint({displays: DISPLAYS});
		const fewer = environmentFingerprint({displays: [DISPLAYS[0]!]});
		const more = environmentFingerprint({
			displays: [...DISPLAYS, {
				id: 2, x: 0, y: 1440, width: 800, height: 600,
			}],
		});
		expect(fewer.hash).not.toBe(base.hash);
		expect(more.hash).not.toBe(base.hash);
	});

	it('skips unusable display entries instead of throwing', () => {
		const junk: readonly unknown[] = [
			null,
			42,
			{
				id: 3, x: 0, y: 0, width: 0, height: 600,
			},
			{
				id: Number.NaN, x: 0, y: 0, width: 100, height: 100,
			},
		];

		const withJunk = environmentFingerprint({displays: [...DISPLAYS, ...junk] as unknown as readonly FingerprintDisplay[]});
		const withoutJunk = environmentFingerprint({displays: DISPLAYS});
		expect(withJunk.hash).toBe(withoutJunk.hash);
	});

	it('canonicalises a non-finite scale to 1 and a non-finite dpi to 0', () => {
		const explicit = environmentFingerprint({
			displays: [{
				id: 0, x: 0, y: 0, width: 100, height: 100, scale: 1, dpi: 0,
			}],
		});
		const degraded = environmentFingerprint({
			displays: [{
				id: 0, x: 0, y: 0, width: 100, height: 100, scale: Number.NaN, dpi: Number.NaN,
			}],
		});
		expect(degraded.hash).toBe(explicit.hash);
	});

	it('includes window titles when they are supplied', () => {
		const withoutTitles = environmentFingerprint({displays: DISPLAYS});
		const withTitles = environmentFingerprint({displays: DISPLAYS, windowTitles: ['Notepad', 'Terminal']});
		expect(withTitles.hash).not.toBe(withoutTitles.hash);
	});

	it('treats an absent title list and an empty one the same', () => {
		const absent = environmentFingerprint({displays: DISPLAYS});
		const empty = environmentFingerprint({displays: DISPLAYS, windowTitles: []});
		expect(absent.hash).toBe(empty.hash);
	});

	it('ignores window title enumeration order (sorted after sanitising)', () => {
		const forward = environmentFingerprint({displays: DISPLAYS, windowTitles: ['Notepad', 'Terminal', 'Browser']});
		const backward = environmentFingerprint({displays: DISPLAYS, windowTitles: ['Browser', 'Terminal', 'Notepad']});
		expect(forward.hash).toBe(backward.hash);
	});

	it('sanitises titles: invisible and control characters cannot change the hash', () => {
		const clean = environmentFingerprint({displays: DISPLAYS, windowTitles: ['Invoice - Notepad']});
		const spoofed = environmentFingerprint({displays: DISPLAYS, windowTitles: ['Invoice\u200b - Notepad\u202e']});
		expect(spoofed.hash).toBe(clean.hash);
	});

	it('sanitises titles: ref-token lookalikes cannot spoof a different clean title', () => {
		const clean = environmentFingerprint({displays: DISPLAYS, windowTitles: ['［e12］ alert']});
		const spoofed = environmentFingerprint({displays: DISPLAYS, windowTitles: ['[e12] alert']});
		expect(spoofed.hash).toBe(clean.hash);
	});

	it('drops blank titles — they carry no stable identity', () => {
		const withBlanks = environmentFingerprint({displays: DISPLAYS, windowTitles: ['  ', 'Real App', '']});
		const withoutBlanks = environmentFingerprint({displays: DISPLAYS, windowTitles: ['Real App']});
		expect(withBlanks.hash).toBe(withoutBlanks.hash);
	});

	it('distinguishes a title repeated twice from a title appearing once', () => {
		const once = environmentFingerprint({displays: DISPLAYS, windowTitles: ['App']});
		const twice = environmentFingerprint({displays: DISPLAYS, windowTitles: ['App', 'App']});
		expect(twice.hash).not.toBe(once.hash);
	});

	it('accepts the displays tool DisplayInfo shape structurally', () => {
		// DisplayInfo (tools/displays.helpers.ts) carries extra fields
		// (name, primary, is_primary) — a structural superset must pass.
		const displayInfo = {
			id: 0,
			name: '\\\\.\\DISPLAY1',
			x: 0,
			y: 0,
			width: 1920,
			height: 1080,
			primary: true,
			is_primary: true,
			scale: 1,
		};

		expect(() => environmentFingerprint({displays: [displayInfo]})).not.toThrow();
	});
});

describe('sameFingerprint', () => {
	it('confirms two equal fingerprints', () => {
		const a = environmentFingerprint({displays: DISPLAYS});
		const b = environmentFingerprint({displays: [...DISPLAYS].reverse()});
		expect(sameFingerprint(a, b)).toBe(true);
	});

	it('rejects different hashes', () => {
		const a = environmentFingerprint({displays: DISPLAYS});
		const b = environmentFingerprint({displays: [DISPLAYS[0]!]});
		expect(sameFingerprint(a, b)).toBe(false);
	});

	it('rejects different versions even with equal hashes', () => {
		expect(sameFingerprint({version: 1, hash: 'aaaaaaaaaaaaaaaa'}, {version: 2, hash: 'aaaaaaaaaaaaaaaa'})).toBe(false);
	});

	it('fails closed when either side is absent', () => {
		const a = environmentFingerprint({displays: DISPLAYS});
		expect(sameFingerprint(a, undefined)).toBe(false);
		expect(sameFingerprint(undefined, a)).toBe(false);
		expect(sameFingerprint(undefined, undefined)).toBe(false);
	});
});

describe('isValidFingerprint', () => {
	it('accepts the output of environmentFingerprint', () => {
		expect(isValidFingerprint(environmentFingerprint({displays: DISPLAYS}))).toBe(true);
	});

	it('rejects malformed shapes, failing closed', () => {
		const good = environmentFingerprint({displays: DISPLAYS});
		expect(isValidFingerprint(null)).toBe(false);
		expect(isValidFingerprint({version: 1})).toBe(false);
		expect(isValidFingerprint({version: 1, hash: 'NOT_HEX_16'})).toBe(false);
		expect(isValidFingerprint({version: 1, hash: good.hash.slice(0, 15)})).toBe(false);
		expect(isValidFingerprint({version: 0, hash: good.hash})).toBe(false);
		expect(isValidFingerprint({version: 1.5, hash: good.hash})).toBe(false);
	});
});
