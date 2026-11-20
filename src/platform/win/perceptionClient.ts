/**
 * Perception layer over the native Windows sidecar (M5a).
 *
 * The v1 tools (list_ui_elements, desktop_state, wait_for, ocr) ran every
 * UIA/OCR query through a fresh powershell.exe (M1). This module fronts the
 * long-lived sidecar's `uia.*` / `ocr.recognize` methods and turns "use the
 * sidecar, or fall back to PowerShell" into one explicit, typed decision:
 *
 * - {@link PerceptionClient.tryWindowSnapshot} / {@link PerceptionClient.tryUiaWaitFor} /
 *   {@link PerceptionClient.tryUiaFocused} / {@link PerceptionClient.tryOcrRecognize}
 *   never throw; they resolve a discriminated {@link SidecarAttempt}.
 * - FALLBACK RULE: only {@link isSidecarTransportFailure} errors (the sidecar
 *   could not be started, answer, or stay up) may degrade to the PowerShell
 *   path. A sidecar PROTOCOL error (malformed response) or REMOTE error (the
 *   sidecar answered ok:false) is a data failure — the caller must surface
 *   it, because a silent fallback would mask a real sidecar bug.
 *
 * The sidecar client is lazy: importing this module spawns nothing, and the
 * process-wide default client is only constructed on the first try* call.
 */
import {
	SidecarClient,
	SidecarError,
	type SidecarDisplayInfo,
	type SidecarFailureKind,
	type SidecarOcrResult,
	type SidecarUiaElement,
	type SidecarUiaFocusedResult,
	type SidecarUiaSnapshotOptions,
	type SidecarUiaWaitForResult,
} from './sidecarClient.js';

/**
 * The sidecar surface this layer consumes: every {@link SidecarClient} method
 * the try* helpers call. Structural, so unit tests inject a fake without a
 * child process.
 */
export type PerceptionSidecarClient = Pick<SidecarClient,
	| 'listDisplays'
	| 'listWindows'
	| 'uiaSnapshot'
	| 'uiaWaitFor'
	| 'uiaFocused'
	| 'ocrRecognize'
>;

/** Constructor options; the client factory is injectable for tests. */
export type PerceptionClientOptions = {
	/** Injectable client factory; default: the process-wide lazy {@link SidecarClient}. */
	createClient?: () => PerceptionSidecarClient;
};

/** Result of a try* helper: a value, or the typed failure that stopped it. */
export type SidecarAttempt<T> =
	| {ok: true; value: T}
	| {ok: false; error: SidecarError};

/**
 * Failure kinds that legitimately degrade to the PowerShell path: the
 * sidecar transport itself is unusable. `protocol` (a malformed response —
 * note its code is BACKEND_UNAVAILABLE too) and `remote` (the sidecar's own
 * ok:false) are sidecar DATA failures and are deliberately absent.
 */
const TRANSPORT_FAILURE_KINDS: ReadonlySet<SidecarFailureKind> = new Set([
	'platform',
	'sha256',
	'spawn',
	'timeout',
	'exit',
	'respawn-limit',
]);

/**
 * True when `error` entitles the caller to fall back to PowerShell: a
 * transport-grade {@link SidecarError} (kind platform/sha256/spawn/timeout/
 * exit/respawn-limit — codes PLATFORM_UNSUPPORTED and BACKEND_UNAVAILABLE).
 * False for every sidecar protocol or remote (data) error, including the
 * protocol kind whose CODE is BACKEND_UNAVAILABLE — a code-only check would
 * wrongly fall back on a malformed response.
 */
export function isSidecarTransportFailure(error: unknown): boolean {
	return error instanceof SidecarError && TRANSPORT_FAILURE_KINDS.has(error.kind);
}

/**
 * Wrap an unexpected non-sidecar rejection as a data failure so it can never
 * trigger a fallback that would hide a bug in this layer.
 */
function attemptFailure(error: unknown): {ok: false; error: SidecarError} {
	if (error instanceof SidecarError) {
		return {ok: false, error};
	}

	const message = error instanceof Error ? error.message : String(error);
	return {
		ok: false,
		error: new SidecarError('protocol', 'BACKEND_UNAVAILABLE', `the perception sidecar call failed unexpectedly: ${message}`),
	};
}

/** Process-wide sidecar client: created on first use, shared by every tool. */
let sharedClient: PerceptionSidecarClient | null = null;

function createSharedClient(): PerceptionSidecarClient {
	if (sharedClient === null) {
		sharedClient = new SidecarClient();
	}

	return sharedClient;
}

/**
 * DPI scale (physical px per logical px) of the primary display, the first
 * display as best-effort, else 1 — the same value the M1 scripts derived
 * from the primary screen's physical width.
 */
function primaryDisplayScale(displays: readonly SidecarDisplayInfo[]): number {
	const primary = displays.find((display) => display.primary) ?? displays[0];
	return primary !== undefined && Number.isFinite(primary.scale) && primary.scale > 0
		? primary.scale
		: 1;
}

/** Input of {@link PerceptionClient.tryWindowSnapshot}. */
export type WindowSnapshotInput = {
	/**
	 * Case-insensitive window-title substring. Given and non-empty, the
	 * snapshot targets the first matching top-level window; otherwise the
	 * foreground window — the M1 script's title/foreground modes.
	 */
	title?: string | undefined;
	/** Cap handed to the sidecar; it applies controlTypes before capping. */
	maxElements: number;
	/** Control-type filter; an empty array keeps every control type. */
	controlTypes: readonly string[];
};

/** Output of {@link PerceptionClient.tryWindowSnapshot}: the M1 script's two soft outcomes. */
export type SidecarWindowSnapshot =
	| {
		found: false;
		/** Soft failure text, e.g. 'No window found matching title: X'. */
		error: string;
	}
	| {
		found: true;
		/** The window actually snapshotted; 0 when the sidecar could not resolve one. */
		hwnd: number;
		/** The window's title resolved from windows.list; null when unknown. */
		windowTitle: string | null;
		/** Primary-display DPI scale (physical px per logical px). */
		dpiScale: number;
		/** Validated sidecar elements, physical screen pixels. */
		elements: SidecarUiaElement[];
		/** True when the sidecar stopped at its element cap. */
		truncated: boolean;
	};

/** Input of {@link PerceptionClient.tryUiaWaitFor}. */
export type UiaWaitForInput = {
	/** Case-insensitive name substring to search for. */
	query: string;
	/** Server-side wait budget in milliseconds. */
	timeoutMs: number;
};

/** Input of {@link PerceptionClient.tryOcrRecognize}. */
export type OcrRecognizeInput = {
	/** The PNG payload as base64 — the M1 temp-file step folded into one message. */
	pngBase64: string;
	/** BCP-47 tag; empty or omitted uses the user-profile default engine. */
	language?: string | undefined;
};

export class PerceptionClient {
	private readonly createClient: () => PerceptionSidecarClient;

	constructor(options: PerceptionClientOptions = {}) {
		this.createClient = options.createClient ?? createSharedClient;
	}

	/**
	 * Resolve a window (by title substring, else the foreground window),
	 * snapshot its elements, and derive the DPI scale — the sidecar
	 * equivalent of the M1 UIA script's full enumeration shape.
	 *
	 * Soft failures (no window matched the title) are VALUES, not errors:
	 * `{found:false, error}` mirrors the script's `Error` field. Round-trip
	 * failures resolve `{ok:false}` carrying the sidecar's own typed error.
	 */
	async tryWindowSnapshot(input: WindowSnapshotInput): Promise<SidecarAttempt<SidecarWindowSnapshot>> {
		const client = this.createClient();
		try {
			// Ekran/pencere listesi: dpiScale ve başlık çözümü için — uzun
			// ömürlü sidecar süreçte ucuz gidiş-dönüşler, powershell spawn'ı yok.
			const [displays, windows] = await Promise.all([client.listDisplays(), client.listWindows()]);
			const dpiScale = primaryDisplayScale(displays);

			const title = input.title !== undefined && input.title !== '' ? input.title : null;
			let hwnd: number | undefined;
			let windowTitle: string | null = null;
			if (title !== null) {
				const needle = title.toLowerCase();
				const match = windows.find((window) => window.title.toLowerCase().includes(needle));
				if (match === undefined) {
					return {ok: true, value: {found: false, error: `No window found matching title: ${title}`}};
				}

				hwnd = match.id;
				windowTitle = match.title;
			}

			const snapshotOptions: SidecarUiaSnapshotOptions = {
				maxElements: input.maxElements,
				controlTypes: input.controlTypes,
			};
			if (hwnd !== undefined) {
				snapshotOptions.hwnd = hwnd;
			}

			const snapshot = await client.uiaSnapshot(snapshotOptions);
			if (hwnd === undefined) {
				// Ön plan modu: snapshot hwnd'ini windows.list'ten başlığa çöz.
				hwnd = snapshot.hwnd;
				windowTitle = windows.find((window) => window.id === snapshot.hwnd)?.title ?? null;
			}

			return {
				ok: true,
				value: {
					found: true,
					hwnd,
					windowTitle,
					dpiScale,
					elements: snapshot.elements,
					truncated: snapshot.truncated,
				},
			};
		} catch (error) {
			return attemptFailure(error);
		}
	}

	/**
	 * Wait server-side for an element whose name contains `query`
	 * (`uia.waitFor`). The input keeps the M1 script's semantics — a
	 * case-insensitive name SUBSTRING — and maps it onto the native query's
	 * `nameContains` field, so the sidecar wait and the PowerShell fallback
	 * path match the same elements (an exact `{name}` query would silently
	 * change what wait_for matches). The whole budget is handed to the
	 * sidecar, so a punctual match costs one round-trip instead of a poll
	 * per interval.
	 */
	async tryUiaWaitFor(input: UiaWaitForInput): Promise<SidecarAttempt<SidecarUiaWaitForResult>> {
		try {
			return {ok: true, value: await this.createClient().uiaWaitFor({nameContains: input.query}, input.timeoutMs)};
		} catch (error) {
			return attemptFailure(error);
		}
	}

	/**
	 * The focused UIA element (`uia.focused`). Not wired into a v1 tool yet;
	 * exposed so M5b consumers (annotate/macros) get the same fallback rule.
	 */
	async tryUiaFocused(): Promise<SidecarAttempt<SidecarUiaFocusedResult>> {
		try {
			return {ok: true, value: await this.createClient().uiaFocused()};
		} catch (error) {
			return attemptFailure(error);
		}
	}

	/**
	 * OCR a PNG payload (`ocr.recognize`). Line coordinates are pixels of
	 * the submitted image — the caller maps them exactly like the M1
	 * temp-file pipeline maps its lines.
	 */
	async tryOcrRecognize(input: OcrRecognizeInput): Promise<SidecarAttempt<SidecarOcrResult>> {
		try {
			return {ok: true, value: await this.createClient().ocrRecognize(input.pngBase64, input.language)};
		} catch (error) {
			return attemptFailure(error);
		}
	}
}

/**
 * The process-wide perception client: one lazily-spawned sidecar shared by
 * every wired tool. Tests construct their own with a fake client factory.
 */
export const perception = new PerceptionClient();
