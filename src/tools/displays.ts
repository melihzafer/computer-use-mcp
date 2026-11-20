import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {screen} from '@nut-tree-fork/nut-js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {listWindowsDisplays} from './displays.helpers.js';

export function registerDisplays(server: McpServer): void {
	server.registerTool(
		'list_displays',
		{
			title: 'List Displays',
			description: 'List connected displays/monitors with their ids, resolutions, positions, and DPI scale. '
				+ 'Returns 0-based ids you can pass to the display param of the computer tool. '
				+ 'On Windows, coordinates are physical pixels (Per-Monitor-V2 aware) and scale is the monitor\'s DPI factor (physical = logical × scale; e.g. 1.5 at 150%). '
				+ 'On other platforms, returns a single synthetic entry from nut-js screen dimensions.',
			inputSchema: z.object({}).strict(),
			annotations: {readOnlyHint: true},
		},
		async () => {
			assertActionAllowed('list_displays');

			if (process.platform === 'win32') {
				try {
					const displays = await listWindowsDisplays();
					if (displays.length > 0) {
						const primary = displays.find((d) => d.primary);
						auditLog({tool: 'list_displays', outcome: 'allowed'});
						return jsonResult({
							displays,
							count: displays.length,
							primary_id: primary?.id ?? 0,
							note: 'Coordinates are physical screen pixels (Windows Screen.Bounds, Per-Monitor-V2 aware). Scale is the monitor DPI factor (physical = logical × scale). Pass the id to the display param of the computer tool.',
						});
					}
				} catch {/* PowerShell başarısız olursa nut-js fallback'e düş */}
			}

			// Non-win32 or fallback: single display from nut-js
			const w = await screen.width();
			const h = await screen.height();
			const display = {
				id: 0, name: 'Display 0', x: 0, y: 0, width: w, height: h, primary: true, is_primary: true, scale: 1,
			};
			auditLog({tool: 'list_displays', outcome: 'allowed'});
			return jsonResult({
				displays: [display],
				count: 1,
				primary_id: 0,
				note: 'Per-monitor enumeration is only available on Windows. Showing single display from nut-js screen dimensions.',
			});
		},
	);
}
