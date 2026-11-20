import {describe, expect, it} from 'vitest';
import {
	isWorkflowError,
	isWorkflowErrorCode,
	type WorkflowErrorCode,
	workflowError,
} from './errors.js';

describe('isWorkflowErrorCode', () => {
	it('accepts every code of the union and nothing else', () => {
		const codes: readonly WorkflowErrorCode[] = ['INVALID_PARAMETERS', 'INVALID_WORKFLOW', 'MIGRATION_FAILED', 'TARGET_UNRESOLVED'];
		for (const code of codes) {
			expect(isWorkflowErrorCode(code)).toBe(true);
		}

		expect(isWorkflowErrorCode('NOT_A_CODE')).toBe(false);
		expect(isWorkflowErrorCode(42)).toBe(false);
		expect(isWorkflowErrorCode(undefined)).toBe(false);
	});
});

describe('workflowError', () => {
	it('omits absent extras so serialised payloads stay clean', () => {
		const error = workflowError('INVALID_WORKFLOW', 'boom');
		expect(error).toEqual({code: 'INVALID_WORKFLOW', message: 'boom'});
		expect('hint' in error).toBe(false);
	});

	it('keeps the hint when one is given', () => {
		const error = workflowError('TARGET_UNRESOLVED', 'boom', 'try again');
		expect(error.hint).toBe('try again');
	});

	it('returns a frozen error', () => {
		const error = workflowError('MIGRATION_FAILED', 'boom');
		expect(Object.isFrozen(error)).toBe(true);
	});
});

describe('isWorkflowError', () => {
	it('recognises built errors', () => {
		expect(isWorkflowError(workflowError('INVALID_PARAMETERS', 'boom'))).toBe(true);
	});

	it('rejects junk and fails closed', () => {
		expect(isWorkflowError(null)).toBe(false);
		expect(isWorkflowError('INVALID_WORKFLOW')).toBe(false);
		expect(isWorkflowError({code: 'MADE_UP', message: 'x'})).toBe(false);
		expect(isWorkflowError({code: 'INVALID_WORKFLOW', message: 7})).toBe(false);
		expect(isWorkflowError({code: 'INVALID_WORKFLOW', message: 'x', hint: 7})).toBe(false);
	});
});
