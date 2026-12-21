import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {keyboard, Key} from '@nut-tree-fork/nut-js';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {keysForVdesktopAction} from './vdesktop.helpers.js';

export function registerVirtualDesktop(server: McpServer): void {
	server.registerTool(
		'virtual_desktop',
		{
			title: 'Virtual Desktop',
			description:
				'Manage Windows virtual desktops (Task View). '
				+ 'create: adds a new virtual desktop (Win+Ctrl+D). '
				+ 'close: closes the CURRENT virtual desktop — apps on it move to the previous desktop, nothing is terminated (Win+Ctrl+F4). '
				+ 'next: switch to the next virtual desktop (Win+Ctrl+Right). '
				+ 'previous: switch to the previous virtual desktop (Win+Ctrl+Left). '
				+ 'Windows only; a graceful note is returned on other platforms.',
			inputSchema: z.object({
				action: z
					.enum(['create', 'close', 'next', 'previous'])
					.describe('Virtual desktop action to perform.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {action} = args as {action: 'create' | 'close' | 'next' | 'previous'};

			// Bu araç kasıtlı olarak per-app allowlist denetimine tabi tutulmaz.
			// Masaüstü navigasyonu, manage_window focus gibi global bir işlemdir;
			// allowlist tarafından engellenseydi model kilitlenebilirdi.
			assertActionAllowed('virtual_desktop', action);

			if (process.platform !== 'win32') {
				return jsonResult({
					ok: false,
					note: 'virtual_desktop requires Windows (win32). '
						+ `This platform is "${process.platform}". `
						+ 'Virtual desktop shortcuts are Windows-specific (Win+Ctrl+D/F4/Left/Right).',
				});
			}

			// keysForVdesktopAction, key adlarını döndürür → Key enum'una çevir
			const keyNames = keysForVdesktopAction(action);

			// Key adı → nut-js Key enum değeri
			const nutKeys = keyNames.map((name) => {
				const k = Key[name as keyof typeof Key];
				if (k === undefined) {
					throw new Error(`Unknown nut-js Key name: "${name}". This is an internal error.`);
				}

				return k;
			});

			// Tüm tuşları bas, kısa bekle, sonra bırak. pressKey bile yarıda
			// hata verirse tuşlar basılı kalmasın diye press de try içindedir.
			// DİKKAT: libnut bırakma sırasını kendisi tersine çevirir; bu yüzden
			// releaseKey, pressKey ile AYNI sırada çağrılmalıdır (aksi halde
			// eylem başarılı olsa da "Invalid key flag" hatası fırlar).
			try {
				await keyboard.pressKey(...nutKeys);
				// Kısa bekleme — Windows'un kısayolu işlemesi için
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 150);
				});
			} finally {
				await keyboard.releaseKey(...nutKeys);
			}

			auditLog({tool: 'virtual_desktop', action, outcome: 'allowed'});

			return jsonResult({
				ok: true,
				action,
				keys: keyNames.join('+'),
			});
		},
	);
}
