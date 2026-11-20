/**
 * Honest platform capability reporting (M8.4 / WS8.4).
 *
 * The machine-readable answer to "what can this server actually do here?",
 * served as `capabilities` by `system_info`. The probe is deliberately cheap
 * and shell-free: it reads environment variables, looks up executables on
 * PATH with `existsSync` and never spawns a shell, GUI app or native helper.
 *
 * macOS Accessibility trust is the one signal Node cannot read in-process:
 * `AXIsProcessTrusted` is a C function in ApplicationServices. The default
 * probe consults an optional host-installed hook
 * (`globalThis.__computerUseAxIsProcessTrusted`) and otherwise reports
 * "unknown" — it never guesses "granted" and never runs `osascript`.
 * Embedders with a native binding can inject the real call through
 * {@link CapabilityProbeOptions.macAccessibilityTrusted}.
 */
import {existsSync} from 'node:fs';
import {delimiter, join} from 'node:path';

/** What the installed backend can actually do on this host. */
export type PlatformSupport = {
	/** Windows UI Automation provider (native sidecar). */
	uia: boolean;
	/** Windows OCR / deep OCR stack. */
	ocr: boolean;
	/** Native Windows sidecar process. */
	sidecar: boolean;
	/** Screen capture. */
	capture: boolean;
	/** Mouse / keyboard injection. */
	input: boolean;
};

/** The report served by `system_info.capabilities`. */
export type PlatformCapabilities = {
	platform: NodeJS.Platform;
	supports: PlatformSupport;
	limitations: string[];
	permissions: {macAccessibility?: boolean};
};

/** Injectable probe seams; every default is side-effect free on the host. */
export type CapabilityProbeOptions = {
	/** Platform to report (defaults to `process.platform`). */
	platform?: NodeJS.Platform;
	/** Environment to read (defaults to `process.env`). */
	env?: NodeJS.ProcessEnv;
	/** macOS AX trust probe (tests / native hosts with an AX binding). */
	macAccessibilityTrusted?: () => boolean | undefined;
	/** PATH executable lookup (defaults to a shell-free `existsSync` scan). */
	executableExists?: (name: string) => boolean;
};

const WINDOWS_ONLY_LIMITATION = 'UI Automation (UIA), Windows OCR and the native sidecar are Windows-only and unavailable on this platform.';

/** True when `name` resolves to a file on PATH — no shell, no spawn. */
function defaultExecutableExists(name: string, env: NodeJS.ProcessEnv): boolean {
	const searchPath = env.PATH ?? '';
	for (const dir of searchPath.split(delimiter)) {
		if (dir.trim() === '') {
			continue;
		}

		try {
			if (existsSync(join(dir, name))) {
				return true;
			}
		} catch {
			// An unreadable PATH entry is not a reason to fail the probe.
		}
	}

	// macOS keeps screencapture in /usr/sbin, often absent from a stripped PATH.
	return name === 'screencapture' && existsSync(join('/usr/sbin', name));
}

/**
 * Optional native AX hook. A host with an ApplicationServices binding can
 * install `globalThis.__computerUseAxIsProcessTrusted = AXIsProcessTrusted`
 * before startup; with no hook the permission remains unknown.
 */
function defaultMacAccessibilityProbe(): boolean | undefined {
	const hook = (globalThis as Record<string, unknown>).__computerUseAxIsProcessTrusted;
	if (typeof hook !== 'function') {
		return undefined;
	}

	const trusted = (hook as () => unknown)();
	return typeof trusted === 'boolean' ? trusted : undefined;
}

function windowsCapabilities(): PlatformCapabilities {
	return {
		platform: 'win32',
		supports: {
			uia: true,
			ocr: true,
			sidecar: true,
			capture: true,
			input: true,
		},
		limitations: [],
		permissions: {},
	};
}

function macCapabilities(
	probe: () => boolean | undefined,
	executableExists: (name: string) => boolean,
): PlatformCapabilities {
	let trusted: boolean | undefined;
	try {
		trusted = probe();
	} catch {
		// A failing AX probe is "unknown", never "granted".
		trusted = undefined;
	}

	const capture = executableExists('screencapture');
	const limitations = [WINDOWS_ONLY_LIMITATION];
	if (trusted === false) {
		limitations.push('macOS accessibility permission has not been granted: enable this process under System Settings → Privacy & Security → Accessibility to allow input.');
	} else if (trusted === undefined) {
		limitations.push('macOS accessibility permission is unknown (no AXIsProcessTrusted probe available); input is reported as unsupported until trust is confirmed.');
	}

	if (!capture) {
		limitations.push('The macOS screencapture utility was not found on PATH; screen capture is unavailable.');
	}

	return {
		platform: 'darwin',
		supports: {
			uia: false,
			ocr: false,
			sidecar: false,
			capture,
			input: trusted === true,
		},
		limitations,
		permissions: trusted === undefined ? {} : {macAccessibility: trusted},
	};
}

function linuxCapabilities(
	env: NodeJS.ProcessEnv,
	executableExists: (name: string) => boolean,
): PlatformCapabilities {
	const sessionType = (env.XDG_SESSION_TYPE ?? '').trim().toLowerCase();
	const waylandDisplay = (env.WAYLAND_DISPLAY ?? '').trim();
	// An explicit X11 session wins (XWayland sets WAYLAND_DISPLAY too).
	const isWayland = sessionType === 'wayland' || (sessionType !== 'x11' && waylandDisplay !== '');
	const limitations = [WINDOWS_ONLY_LIMITATION];

	let capture = false;
	let input = false;
	if (isWayland) {
		limitations.push('Wayland is unsupported: screen capture and input require an X11 session (XDG_SESSION_TYPE=x11); XWayland alone is not enough.');
	} else {
		// X11 (explicit or assumed when no Wayland signal is present): nut-js
		// can capture and inject through X11; xdotool is an optional typing path.
		capture = true;
		input = true;
		if (!executableExists('xdotool')) {
			limitations.push('xdotool was not found on PATH; text typing falls back to the nut.js keyboard.');
		}
	}

	return {
		platform: 'linux',
		supports: {
			uia: false,
			ocr: false,
			sidecar: false,
			capture,
			input,
		},
		limitations,
		permissions: {},
	};
}

function otherCapabilities(platform: NodeJS.Platform): PlatformCapabilities {
	return {
		platform,
		supports: {
			uia: false,
			ocr: false,
			sidecar: false,
			capture: false,
			input: false,
		},
		limitations: [
			WINDOWS_ONLY_LIMITATION,
			`Platform "${platform}" is unsupported: no native backend is available.`,
		],
		permissions: {},
	};
}

/** Probe the current host (or an injected one) without touching the GUI. */
export async function getPlatformCapabilities(options: CapabilityProbeOptions = {}): Promise<PlatformCapabilities> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const executableExists = options.executableExists ?? ((name: string) => defaultExecutableExists(name, env));

	if (platform === 'win32') {
		return windowsCapabilities();
	}

	if (platform === 'darwin') {
		return macCapabilities(options.macAccessibilityTrusted ?? defaultMacAccessibilityProbe, executableExists);
	}

	if (platform === 'linux') {
		return linuxCapabilities(env, executableExists);
	}

	return otherCapabilities(platform);
}
