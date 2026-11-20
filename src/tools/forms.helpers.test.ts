import {describe, it, expect} from 'vitest';
import {
	validateFieldCount,
	validateCoordinateCount,
	fieldOk,
	fieldError,
} from './forms.helpers.js';

describe('validateFieldCount', () => {
	it('accepts minimum (1)', () => {
		validateFieldCount(1);
	});

	it('accepts maximum (30)', () => {
		validateFieldCount(30);
	});

	it('accepts mid-range values', () => {
		validateFieldCount(10);
		validateFieldCount(15);
	});

	it('throws for 0', () => {
		expect(() => {
			validateFieldCount(0);
		}).toThrow(/between 1 and 30/);
	});

	it('throws for 31', () => {
		expect(() => {
			validateFieldCount(31);
		}).toThrow(/between 1 and 30/);
	});

	it('throws for negative', () => {
		expect(() => {
			validateFieldCount(-1);
		}).toThrow(/between 1 and 30/);
	});

	it('throws for non-integer', () => {
		expect(() => {
			validateFieldCount(1.5);
		}).toThrow(/between 1 and 30/);
	});
});

describe('validateCoordinateCount', () => {
	it('accepts minimum (2)', () => {
		validateCoordinateCount(2);
	});

	it('accepts maximum (30)', () => {
		validateCoordinateCount(30);
	});

	it('accepts mid-range values', () => {
		validateCoordinateCount(5);
	});

	it('throws for 1', () => {
		expect(() => {
			validateCoordinateCount(1);
		}).toThrow(/between 2 and 30/);
	});

	it('throws for 0', () => {
		expect(() => {
			validateCoordinateCount(0);
		}).toThrow(/between 2 and 30/);
	});

	it('throws for 31', () => {
		expect(() => {
			validateCoordinateCount(31);
		}).toThrow(/between 2 and 30/);
	});

	it('throws for non-integer', () => {
		expect(() => {
			validateCoordinateCount(2.5);
		}).toThrow(/between 2 and 30/);
	});
});

describe('fieldOk', () => {
	it('returns ok:true with correct field index', () => {
		const result = fieldOk(0);
		expect(result).toEqual({field: 0, ok: true});
	});

	it('does not include error key', () => {
		const result = fieldOk(3);
		expect(result.ok).toBe(true);
		expect('error' in result).toBe(false);
	});
});

describe('fieldError', () => {
	it('returns ok:false with field index and error message', () => {
		const result = fieldError(2, 'blocked by guard');
		expect(result).toEqual({field: 2, ok: false, error: 'blocked by guard'});
	});

	it('preserves error message verbatim', () => {
		const msg = 'Input is restricted to specific applications';
		const result = fieldError(0, msg);
		expect(result.error).toBe(msg);
	});
});
