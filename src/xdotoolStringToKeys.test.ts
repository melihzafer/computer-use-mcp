import {describe, it, expect} from 'vitest';
import {Key} from '@nut-tree-fork/nut-js';
import {toKeys, InvalidKeyError} from './xdotoolStringToKeys.js';

describe('toKeys', () => {
	it('should convert single keys', () => {
		expect(toKeys('a')).toEqual([Key.A]);
		expect(toKeys('Return')).toEqual([Key.Return]);
		expect(toKeys('space')).toEqual([Key.Space]);
	});

	it('should convert key combinations', () => {
		expect(toKeys('Control_L+a')).toEqual([Key.LeftControl, Key.A]);
		expect(toKeys('Shift_L+Return')).toEqual([Key.LeftShift, Key.Return]);
		expect(toKeys('Alt_L+Tab')).toEqual([Key.LeftAlt, Key.Tab]);
		expect(toKeys('Control_L+Alt_L+Delete')).toEqual([Key.LeftControl, Key.LeftAlt, Key.Delete]);
	});

	it('should handle function keys', () => {
		expect(toKeys('F1')).toEqual([Key.F1]);
		expect(toKeys('F12')).toEqual([Key.F12]);
		expect(toKeys('Control_L+F5')).toEqual([Key.LeftControl, Key.F5]);
	});

	it('should handle navigation keys', () => {
		expect(toKeys('Home')).toEqual([Key.Home]);
		expect(toKeys('Left')).toEqual([Key.Left]);
		expect(toKeys('Page_Up')).toEqual([Key.PageUp]);
		expect(toKeys('Prior')).toEqual([Key.PageUp]); // Prior is an alias for Page_Up
	});

	it('should handle keypad keys', () => {
		expect(toKeys('KP_0')).toEqual([Key.NumPad0]);
		expect(toKeys('KP_Add')).toEqual([Key.Add]);
		expect(toKeys('Num_Lock')).toEqual([Key.NumLock]);
	});

	it('should handle case insensitivity', () => {
		expect(toKeys('RETURN')).toEqual([Key.Return]);
		expect(toKeys('Return')).toEqual([Key.Return]);
		expect(toKeys('return')).toEqual([Key.Return]);
		expect(toKeys('CONTROL_L+A')).toEqual([Key.LeftControl, Key.A]);
	});

	it('should handle whitespace', () => {
		expect(toKeys('Control_L + a')).toEqual([Key.LeftControl, Key.A]);
		expect(toKeys(' Return ')).toEqual([Key.Return]);
		expect(toKeys('Control_L + Alt_L + Delete')).toEqual([Key.LeftControl, Key.LeftAlt, Key.Delete]);
	});

	it('should throw InvalidKeyError for invalid keys', () => {
		expect(() => toKeys('')).toThrow(InvalidKeyError);
		expect(() => toKeys('invalid')).toThrow(InvalidKeyError);
		expect(() => toKeys('Control_L+invalid')).toThrow(InvalidKeyError);
	});

	it('should include recovery hint in InvalidKeyError message', () => {
		try {
			toKeys('notakey');
			expect.fail('should have thrown');
		} catch (e) {
			expect(e).toBeInstanceOf(InvalidKeyError);
			expect((e as Error).message).toContain('ctrl+s');
			expect((e as Error).message).toContain('alt+tab');
		}
	});

	it('should handle system keys added in keymap', () => {
		expect(toKeys('print')).toEqual([Key.Print]);
		expect(toKeys('print_screen')).toEqual([Key.Print]);
		expect(toKeys('printscreen')).toEqual([Key.Print]);
		expect(toKeys('sysrq')).toEqual([Key.Print]);
	});

	it('should handle scroll_lock', () => {
		expect(toKeys('scroll_lock')).toEqual([Key.ScrollLock]);
		expect(toKeys('scrolllock')).toEqual([Key.ScrollLock]);
	});

	it('should handle pause_break (not audio pause)', () => {
		expect(toKeys('pause_break')).toEqual([Key.Pause]);
		expect(toKeys('break')).toEqual([Key.Pause]);
		// 'pause' still maps to AudioPause
		expect(toKeys('pause')).toEqual([Key.AudioPause]);
	});

	it('should handle menu / context_menu', () => {
		expect(toKeys('menu')).toEqual([Key.Menu]);
		expect(toKeys('apps')).toEqual([Key.Menu]);
		expect(toKeys('context_menu')).toEqual([Key.Menu]);
	});

	it('should handle kp_enter', () => {
		expect(toKeys('kp_enter')).toEqual([Key.Enter]);
	});

	it('should handle plus / kp_plus', () => {
		expect(toKeys('plus')).toEqual([Key.Add]);
		expect(toKeys('kp_plus')).toEqual([Key.Add]);
	});

	it('should handle fn key', () => {
		expect(toKeys('fn')).toEqual([Key.Fn]);
	});
});
