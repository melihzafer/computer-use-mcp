import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {keyboard, Key, getActiveWindow} from '@nut-tree-fork/nut-js';
import {z} from 'zod';
import {
	assertActionAllowed, auditLog, assertActiveAppAllowed, hasAppAllowlist,
} from '../utils/guard.js';
import {getForegroundProcessExe} from '../utils/foreground.js';
import {jsonResult} from '../utils/response.js';
import {executeComputerAction} from './computer.execute.js';
import {
	validateFieldCount,
	validateCoordinateCount,
	fieldOk,
	fieldError,
	type FieldResult,
} from './forms.helpers.js';

/**
 * M3.6 koordinat notu: fill_form ve multi_select koordinatları ekran görüntüsü
 * uzayında ALIR ve görüntü → masaüstü dönüşümünü tek yetkili olan
 * executeComputerAction'a DEVRİDER. Bu dosyada ikinci bir ölçek kopyası
 * bilinçli olarak YOKTUR: v1'in diğer tüketicileri (window, uia, annotate,
 * macros) tam olarak bu tür birbirinden sapan kopyalar yüzünden HiDPI'da
 * kayıyordu. Dönüşümün tek kaynağı core/screenspace frame'idir; burada
 * koordinatlar olduktan sonra aynen executor'a iletilir.
 */
export function registerFormTools(server: McpServer): void {
	// ─── fill_form ────────────────────────────────────────────────────────────
	server.registerTool(
		'fill_form',
		{
			title: 'Fill Form',
			description:
				'Fill several form fields in one call (fewer round-trips than separate computer calls). '
				+ 'Per field: clicks the coordinate, optionally selects-all, types the text, and optionally tabs to the next field. '
				+ 'Stops at the first error and reports which field failed and why. '
				+ 'Security guards (per-app allowlist, read-only mode, blocked-actions) apply to every synthetic input step.',
			inputSchema: z.object({
				fields: z
					.array(z.object({
						coordinate: z
							.array(z.number()).length(2)
							.describe('Screenshot-space [x, y] of the field to fill.'),
						text: z.string().describe('Text to type into the field.'),
						clear: z
							.boolean()
							.optional()
							.describe('Select-all before typing to replace existing content (default true).'),
						tab_after: z
							.boolean()
							.optional()
							.describe('Press Tab after typing to move to the next field (default false).'),
					}).strict())
					.min(1)
					.max(30)
					.describe('Ordered list of form fields to fill (1–30).'),
				press_enter_after: z
					.boolean()
					.optional()
					.describe('Press Enter after all fields are filled, e.g. to submit the form (default false).'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {fields, press_enter_after: pressEnterAfter = false} = args as {
				fields: {
					coordinate: [number, number];
					text: string;
					clear?: boolean;
					tab_after?: boolean;
				}[];
				press_enter_after?: boolean;
			};

			assertActionAllowed('fill_form');
			validateFieldCount(fields.length);

			const results: FieldResult[] = [];

			for (let i = 0; i < fields.length; i++) {
				const field = fields[i]!;
				const clear = field.clear !== false; // default true
				const tabAfter = field.tab_after === true; // default false

				try {
					// 1. Click to focus the field
					// eslint-disable-next-line no-await-in-loop
					await executeComputerAction({
						action: 'left_click',
						coordinate: field.coordinate,
					});

					// 2. Optionally select all existing text so typing replaces it
					if (clear) {
						// eslint-disable-next-line no-await-in-loop
						await executeComputerAction({
							action: 'key',
							text: 'ctrl+a',
						});
					}

					// 3. Type the new text
					// eslint-disable-next-line no-await-in-loop
					await executeComputerAction({
						action: 'type',
						text: field.text,
					});

					// 4. Optionally tab to the next field
					if (tabAfter) {
						// eslint-disable-next-line no-await-in-loop
						await executeComputerAction({
							action: 'key',
							text: 'Tab',
						});
					}

					results.push(fieldOk(i));
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					results.push(fieldError(i, message));

					// Hata sonrası dur — kalan alanları atla
					const remaining = fields.length - i - 1;
					auditLog({
						tool: 'fill_form', outcome: 'error',
						detail: `stopped at field ${i}: ${message}`,
					});
					return jsonResult({
						ok: false,
						stopped_at_field: i,
						error: message,
						results,
						total: fields.length,
						completed: i,
						remaining,
						note: `Stopped at field ${i}. ${remaining} field(s) not filled. Fix the issue and retry.`,
					});
				}
			}

			// 5. Optionally press Enter to submit
			if (pressEnterAfter) {
				try {
					await executeComputerAction({
						action: 'key',
						text: 'Return',
					});
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					auditLog({tool: 'fill_form', outcome: 'error', detail: `press_enter_after failed: ${message}`});
					return jsonResult({
						ok: false,
						error: `All fields filled but press_enter_after failed: ${message}`,
						results,
						total: fields.length,
						completed: fields.length,
						remaining: 0,
					});
				}
			}

			auditLog({
				tool: 'fill_form', outcome: 'allowed',
				detail: `${fields.length} fields filled`,
			});

			return jsonResult({
				ok: true,
				total: fields.length,
				completed: fields.length,
				results,
			});
		},
	);

	// ─── multi_select ─────────────────────────────────────────────────────────
	server.registerTool(
		'multi_select',
		{
			title: 'Multi Select',
			description:
				'Ctrl-click (or Shift-click) several items in one call — files in Explorer, checkboxes, list rows. '
				+ 'Holds the modifier key for the entire sequence so every click is part of the multi-selection. '
				+ 'The modifier is ALWAYS released (even on error) to prevent it from leaking into subsequent input. '
				+ 'Security guards (per-app allowlist, read-only mode, blocked-actions) apply to every click.',
			inputSchema: z.object({
				coordinates: z
					.array(z.array(z.number()).length(2))
					.min(2)
					.max(30)
					.describe('Screenshot-space [x, y] coordinates of each item to select (2–30).'),
				modifier: z
					.enum(['ctrl', 'shift'])
					.optional()
					.describe('Modifier key to hold during clicks: "ctrl" (default) or "shift".'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {coordinates, modifier = 'ctrl'} = args as {
				coordinates: [number, number][];
				modifier?: 'ctrl' | 'shift';
			};

			assertActionAllowed('multi_select');
			validateCoordinateCount(coordinates.length);

			// Modifier → nut-js Key
			const modKey = modifier === 'shift' ? Key.LeftShift : Key.LeftControl;

			const results: FieldResult[] = [];

			// Allowlist ön kontrolü: modifier tuşu da sentetik girdidir — izinsiz
			// uygulamaya tek bir Ctrl/Shift bile gitmemeli (executor'daki kontrolün aynısı)
			if (hasAppAllowlist()) {
				let activeTitle: string | null = null;
				try {
					const win = await getActiveWindow();
					activeTitle = await win.getTitle();
				} catch {/* null on failure — assertActiveAppAllowed handles null */}

				// M1 F1: gerçek ön plan yürütülebilirini çöz — `exe:`/bare
				// girdiler sahte başlık yerine süreç kimliğiyle eşleşsin. Dıştaki
				// hasAppAllowlist() kapısı özelliğin açık olduğunu garanti eder.
				const exe = await getForegroundProcessExe();
				assertActiveAppAllowed('multi_select', 'left_click', activeTitle, exe);
			}

			await keyboard.pressKey(modKey);
			try {
				for (let i = 0; i < coordinates.length; i++) {
					try {
						// Sıralı yürütme — tıklamalar sırayla yapılmalı
						// eslint-disable-next-line no-await-in-loop
						await executeComputerAction({
							action: 'left_click',
							coordinate: coordinates[i]!,
						});
						results.push(fieldOk(i));
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						results.push(fieldError(i, message));

						// Hata sonrası dur — modifier finally'de bırakılacak
						const remaining = coordinates.length - i - 1;
						auditLog({
							tool: 'multi_select', outcome: 'error',
							detail: `stopped at coordinate ${i}: ${message}`,
						});
						return jsonResult({
							ok: false,
							stopped_at_coordinate: i,
							error: message,
							results,
							total: coordinates.length,
							completed: i,
							remaining,
							note: `Stopped at coordinate ${i}. ${remaining} item(s) not selected. Modifier key was released.`,
						});
					}
				}
			} finally {
				// Modifier her zaman bırakılır — sızıntı önlenir
				await keyboard.releaseKey(modKey);
			}

			auditLog({
				tool: 'multi_select', outcome: 'allowed',
				detail: `${coordinates.length} items selected with ${modifier}`,
			});

			return jsonResult({
				ok: true,
				modifier,
				total: coordinates.length,
				completed: coordinates.length,
				results,
			});
		},
	);
}
