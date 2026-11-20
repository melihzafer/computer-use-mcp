import {describe, it, expect} from 'vitest';
import {keysForVdesktopAction} from './vdesktop.helpers.js';

describe('keysForVdesktopAction', () => {
	it('create returns Win+Ctrl+D', () => {
		expect(keysForVdesktopAction('create')).toEqual(['LeftWin', 'LeftControl', 'D']);
	});

	it('close returns Win+Ctrl+F4', () => {
		expect(keysForVdesktopAction('close')).toEqual(['LeftWin', 'LeftControl', 'F4']);
	});

	it('next returns Win+Ctrl+Right', () => {
		expect(keysForVdesktopAction('next')).toEqual(['LeftWin', 'LeftControl', 'Right']);
	});

	it('previous returns Win+Ctrl+Left', () => {
		expect(keysForVdesktopAction('previous')).toEqual(['LeftWin', 'LeftControl', 'Left']);
	});

	it('always returns exactly 3 elements', () => {
		for (const action of ['create', 'close', 'next', 'previous'] as const) {
			expect(keysForVdesktopAction(action)).toHaveLength(3);
		}
	});

	it('first two elements are always LeftWin and LeftControl', () => {
		for (const action of ['create', 'close', 'next', 'previous'] as const) {
			const keys = keysForVdesktopAction(action);
			expect(keys[0]).toBe('LeftWin');
			expect(keys[1]).toBe('LeftControl');
		}
	});
});
