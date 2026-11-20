import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {getWindows, getActiveWindow} from '@nut-tree-fork/nut-js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {runPowerShellJson} from '../platform/win/ps.js';
import {isSidecarTransportFailure, perception} from '../platform/win/perceptionClient.js';
import {
	UIA_PS_SCRIPT,
	buildUiaScriptArgs,
	INTERACTIVE_CONTROL_TYPES,
} from './uia.helpers.js';
import {
	clampWaitParams,
	titleMatchesPredicate,
	anyTitleMatches,
	pollUntilDeadline,
	mapUiaSearchPayload,
	sidecarWaitToPollOutcome,
	type ConditionCheck,
	type PollOutcome,
	type UiaSearchOutcome,
	type WaitCondition,
} from './waitfor.helpers.js';

async function getWindowTitles(): Promise<string[]> {
	try {
		const windows = await getWindows();
		const getTitleSafe = async (win: (typeof windows)[number]) => {
			try {
				return await win.getTitle();
			} catch {
				return null;
			}
		};

		const titles = await Promise.all(windows.map(getTitleSafe));
		return titles.filter((t): t is string => typeof t === 'string' && t.trim() !== '');
	} catch {
		return [];
	}
}

async function getActiveWindowTitle(): Promise<string | null> {
	try {
		const win = await getActiveWindow();
		const title = await win.getTitle();
		return title || null;
	} catch {
		return null;
	}
}

/**
 * Focused pencerede element arama — paylaşılan statik UIA betiği üzerinden.
 * controlTypes boşsa tüm elemanlar taranır (text_present);
 * interaktif liste verilirse yalnızca tıklanabilir elemanlar taranır.
 * Betik, ilk eşleşmede erken çıkar (Found/MatchName şekli).
 */
async function runUiaSearch(
	query: string,
	controlTypes: readonly string[],
): Promise<UiaSearchOutcome> {
	try {
		const payload = await runPowerShellJson(
			UIA_PS_SCRIPT,
			buildUiaScriptArgs({
				mode: 'foreground', cap: 1, controlTypes, query,
			}),
			{timeout: 10_000, maxBuffer: 8 * 1024 * 1024},
		);

		return mapUiaSearchPayload(payload);
	} catch (err) {
		// PowerShell/UIA hatası "eşleşme yok" değil, açık hata olarak taşınır (F4).
		const message = err instanceof Error ? err.message : String(err);
		return {found: false, error: message || 'UIA search failed'};
	}
}

type CheckResult = ConditionCheck;

/** Koşulu bir kez kontrol eder. Eşleşme varsa {matched: true, detail} döner. */
async function checkCondition(
	condition: WaitCondition,
	query: string,
): Promise<CheckResult> {
	switch (condition) {
		case 'window_exists': {
			const titles = await getWindowTitles();
			if (anyTitleMatches(titles, query)) {
				const detail = titles.find((t) => titleMatchesPredicate(t, query));
				return detail !== undefined ? {matched: true, detail} : {matched: true};
			}

			return {matched: false};
		}

		case 'window_focused': {
			const title = await getActiveWindowTitle();
			if (title && titleMatchesPredicate(title, query)) {
				return {matched: true, detail: title};
			}

			return {matched: false};
		}

		case 'element_exists': {
			if (process.platform === 'win32') {
				const result = await runUiaSearch(query, INTERACTIVE_CONTROL_TYPES);
				if (result.error !== undefined) {
					return {matched: false, error: result.error};
				}

				if (result.found) {
					return result.matchName !== undefined
						? {matched: true, detail: result.matchName}
						: {matched: true};
				}
			}

			return {matched: false};
		}

		case 'text_present': {
			if (process.platform === 'win32') {
				const result = await runUiaSearch(query, []);
				if (result.error !== undefined) {
					return {matched: false, error: result.error};
				}

				if (result.found) {
					return result.matchName !== undefined
						? {matched: true, detail: result.matchName}
						: {matched: true};
				}
			}

			return {matched: false};
		}
	}
}

function roundToTenth(seconds: number): number {
	return Math.round(seconds * 10) / 10;
}

/**
 * M5a: element_exists/text_present koşulunu önce sidecar'ın sunucu taraflı
 * uia.waitFor'ı ile bekler — tek gidiş-dönüşe bütün bütçe verilir, yoklama
 * başına powershell spawn'ı yok. Sorgu, M1'in büyük/küçük harf duyarsız
 * alt dizi semantics'ini korur: perceptionClient onu yerel sorgunun
 * nameContains alanına çevirir (düz string {name}, yani tam eşleşme olurdu).
 *
 * - found → poller'ın 'matched' şekli (detail = MatchName).
 * - bulunamadı → error'suz 'deadline': "koşul sağlanmadı", hata değil.
 * - Sidecar VERİ hatası (protocol/remote) → PS fallback YOK; error alanı
 *   ile 'deadline' döner, "koşul sağlanmadı"dan ayrı tutulur (F4).
 * - Taşıma hatası → kalan bütçeyle mevcut PS poller'ı; toplam deadline
 *   korunur (sidecar denemesinin harcadığı süre düşülür).
 */
async function runElementWait(
	condition: WaitCondition,
	query: string,
	budgetMs: number,
	intervalMs: number,
): Promise<PollOutcome<CheckResult>> {
	const startedAt = Date.now();
	const attempt = await perception.tryUiaWaitFor({query, timeoutMs: budgetMs});
	if (attempt.ok) {
		return sidecarWaitToPollOutcome(attempt.value, Date.now() - startedAt);
	}

	if (!isSidecarTransportFailure(attempt.error)) {
		return {
			status: 'deadline',
			elapsedMs: Date.now() - startedAt,
			attempts: 1,
			lastValue: {
				matched: false,
				error: `Native sidecar UIA search failed (${attempt.error.code}): ${attempt.error.message}`,
			},
		};
	}

	const remainingMs = Math.max(0, budgetMs - (Date.now() - startedAt));
	return pollUntilDeadline(
		async () => checkCondition(condition, query),
		(result) => result.matched,
		{timeoutMs: remainingMs, intervalMs},
	);
}

export function registerWaitFor(server: McpServer): void {
	server.registerTool(
		'wait_for',
		{
			title: 'Wait For',
			description: 'Poll until a UI condition is true — replaces blind sleeps. Conditions: window_exists (any window title contains query), window_focused (focused window title contains query), element_exists (interactive element with matching name in focused window), text_present (any element name/text containing query in focused window). Returns {matched, waited_s, detail/hint}, plus an `error` field when the UIA/PowerShell backend fails (distinct from a condition not being met). Never throws on timeout.',
			inputSchema: z.object({
				condition: z.enum([
					'window_exists',
					'window_focused',
					'element_exists',
					'text_present',
				]).describe('Condition to wait for.'),
				query: z.string()
					.describe('Case-insensitive substring to match against window title or element name.'),
				timeout_s: z.number()
					.optional()
					.describe('Timeout in seconds (default 10, max 30).'),
				interval_ms: z.number()
					.optional()
					.describe('Poll interval in milliseconds (default 500, min 100).'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {condition, query, timeout_s, interval_ms} = args as {
				condition: WaitCondition;
				query: string;
				timeout_s?: number;
				interval_ms?: number;
			};

			assertActionAllowed('wait_for');

			const {timeout_s: timeoutS, interval_ms: intervalMs} = clampWaitParams(timeout_s, interval_ms);
			const budgetMs = timeoutS * 1000;

			// Deadline her yoklamadan ÖNCE kontrol edilir (pollUntilDeadline sözleşmesi).
			// M5a: element koşulları önce sidecar'ın sunucu taraflı waitFor'ı;
			// window_* koşulları ve sidecar taşıma hatasındaki fallback mevcut poller'da.
			let outcome: PollOutcome<CheckResult>;
			if ((condition === 'element_exists' || condition === 'text_present') && process.platform === 'win32') {
				outcome = await runElementWait(condition, query, budgetMs, intervalMs);
			} else {
				outcome = await pollUntilDeadline(
					async () => checkCondition(condition, query),
					(result) => result.matched,
					{timeoutMs: budgetMs, intervalMs},
				);
			}

			auditLog({tool: 'wait_for', action: condition, outcome: 'allowed'});

			if (outcome.status === 'matched') {
				return jsonResult({
					matched: true,
					waited_s: roundToTenth(outcome.elapsedMs / 1000),
					detail: outcome.value.detail ?? query,
				});
			}

			const searchError = outcome.lastValue?.error;
			return jsonResult({
				matched: false,
				waited_s: timeoutS,
				hint: `Condition '${condition}' with query '${query}' was not met within ${timeoutS}s. Try increasing timeout_s, checking the query spelling, or taking a get_screenshot to see current state.`,
				...(searchError !== undefined ? {error: searchError} : {}),
			});
		},
	);
}
