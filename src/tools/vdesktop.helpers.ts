/**
 * Pure helpers for the virtual_desktop tool.
 * NO @nut-tree-fork/nut-js imports — fully unit-testable without native modules.
 */

export type VDesktopAction = 'create' | 'close' | 'next' | 'previous';

/**
 * Her sanal masaüstü aksiyonu için nut-js Key adlarından oluşan sıralı dizi döndürür.
 * Tuşlar bu sırayla basılır ve ters sırayla bırakılır.
 *
 * create   → Win + Ctrl + D
 * close    → Win + Ctrl + F4
 * next     → Win + Ctrl + Right
 * previous → Win + Ctrl + Left
 */
export function keysForVdesktopAction(action: VDesktopAction): ['LeftWin', 'LeftControl', string] {
	const map: Record<VDesktopAction, string> = {
		create: 'D',
		close: 'F4',
		next: 'Right',
		previous: 'Left',
	};

	const key = map[action];
	return ['LeftWin', 'LeftControl', key];
}
