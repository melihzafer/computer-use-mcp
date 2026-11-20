import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {ActionEnum, executeComputerAction} from './computer.execute.js';

const coordinateSchema = z.array(z.number()).length(2);

const actionSchema = z.object({
	action: ActionEnum,
	coordinate: coordinateSchema.optional(),
	text: z.string().optional(),
	duration: z.number().optional(),
	start_coordinate: coordinateSchema.optional(),
	region: z.array(z.number()).length(4).optional(),
	display: z.number().int().min(0).optional(),
}).strict();

export function registerBatch(server: McpServer): void {
	server.registerTool(
		'computer_batch',
		{
			title: 'Computer Batch',
			description: 'Run several computer actions in sequence in ONE call (e.g. click → type → key). '
				+ 'Reduces round-trips. Stops at the first error by default. '
				+ 'Returns a per-step summary and the final screenshot if any action took one.',
			inputSchema: z.object({
				actions: z.array(actionSchema).min(1).max(50)
					.describe('Ordered list of computer actions to execute (1–50). Same fields as the computer tool.'),
				stop_on_error: z.boolean().optional()
					.describe('Stop execution on the first failed step (default true). Set false to collect all errors and continue.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {actions, stop_on_error: stopOnError = true} = args as {
				actions: z.infer<typeof actionSchema>[];
				stop_on_error?: boolean;
			};

			assertActionAllowed('computer_batch');

			type StepResult = {index: number; action: string; ok: boolean; error?: string};
			const steps: StepResult[] = [];
			let lastImage: {data: string; mimeType: string} | undefined;

			for (let i = 0; i < actions.length; i++) {
				const step = actions[i]!;
				try {
					const execArgs: Parameters<typeof executeComputerAction>[0] = {action: step.action};
					if (step.coordinate !== undefined) {
						execArgs.coordinate = step.coordinate as [number, number];
					}

					if (step.text !== undefined) {
						execArgs.text = step.text;
					}

					if (step.duration !== undefined) {
						execArgs.duration = step.duration;
					}

					if (step.start_coordinate !== undefined) {
						execArgs.start_coordinate = step.start_coordinate as [number, number];
					}

					if (step.region !== undefined) {
						execArgs.region = step.region as [number, number, number, number];
					}

					if (step.display !== undefined) {
						execArgs.display = step.display;
					}

					// Sequential execution is intentional — actions must run in order
					// eslint-disable-next-line no-await-in-loop
					const result = await executeComputerAction(execArgs);

					steps.push({index: i, action: step.action, ok: true});

					// Son ekran görüntüsünü sakla; birden fazla varsa sadece en son tutulur
					const imgContent = result.content?.find((c): c is {type: 'image'; data: string; mimeType: string} => c.type === 'image');
					if (imgContent) {
						lastImage = {data: imgContent.data, mimeType: imgContent.mimeType};
					}
				} catch (err) {
					const errorMsg = err instanceof Error ? err.message : String(err);
					steps.push({
						index: i, action: step.action, ok: false, error: errorMsg,
					});

					if (stopOnError) {
						// Hata sonrası duruyoruz; kaçan adım sayısını da raporla
						const remaining = actions.length - i - 1;
						const content: CallToolResult['content'] = [
							{
								type: 'text',
								text: JSON.stringify({
									ok: false,
									stopped_at_step: i,
									error: errorMsg,
									steps,
									total: actions.length,
									completed: i,
									remaining,
									note: `Stopped at step ${i} (action: ${step.action}). ${remaining} step(s) not executed. Set stop_on_error:false to collect all errors instead.`,
								}, null, 2),
							},
						];
						if (lastImage) {
							content.push({type: 'image', data: lastImage.data, mimeType: lastImage.mimeType});
						}

						return {content};
					}
				}
			}

			const allOk = steps.every((s) => s.ok);
			const failedCount = steps.filter((s) => !s.ok).length;

			const summaryText = JSON.stringify({
				ok: allOk,
				total: actions.length,
				completed: steps.filter((s) => s.ok).length,
				failed: failedCount,
				steps,
				...(lastImage ? {note: 'The final screenshot is included in the response. If multiple get_screenshot/zoom actions ran, only the last image is included to keep the payload small.'} : {}),
			}, null, 2);

			const content: CallToolResult['content'] = [{type: 'text', text: summaryText}];
			if (lastImage) {
				content.push({type: 'image', data: lastImage.data, mimeType: lastImage.mimeType});
			}

			auditLog({tool: 'computer_batch', outcome: 'allowed', detail: `${actions.length} actions`});
			return {content};
		},
	);
}
