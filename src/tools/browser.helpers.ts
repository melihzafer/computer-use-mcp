/**
 * Pure helpers for the browser tools.
 * NO ws / network imports — tamamen unit-testable.
 */

import {isBlockedHostname} from './web.helpers.js';
import {sanitizeUntrustedField} from '../safety/untrusted.js';

// ─── Snapshot script ──────────────────────────────────────────────────────────

export const DEFAULT_MAX_ELEMENTS = 80;
export const HARD_CAP_MAX_ELEMENTS = 200;

export type SnapshotElement = {
	index: number;
	tag: string;
	role?: string;
	text: string;
	type?: string;
	value?: string;
	href?: string;
	disabled?: boolean;
	/** Secret-looking field: its value is never read, only this marker is exposed. */
	redacted?: boolean;
};

export type SnapshotResult = {
	title: string;
	url: string;
	elements: SnapshotElement[];
};

/**
 * Build the JS expression to inject into the page via Runtime.evaluate.
 * Returns a JSON string of {title, url, elements: SnapshotElement[]}.
 * Stashes element references at window.__cumcpEls.
 *
 * Secret handling: password / cc-* / one-time-code / secret-looking fields are
 * marked redacted and their values are NEVER read (not even for the text).
 */
export function buildSnapshotScript(maxElements: number): string {
	const capped = Math.min(Math.max(1, maxElements), HARD_CAP_MAX_ELEMENTS);
	return `(function() {
  try {
    var MAX = ${capped};
    var SELECTOR = [
      'a[href]', 'button', 'input', 'select', 'textarea',
      '[role="button"]', '[role="link"]', '[role="tab"]',
      '[role="menuitem"]', '[role="checkbox"]', '[role="combobox"]',
      '[onclick]', '[contenteditable="true"]', '[contenteditable=""]'
    ].join(',');

    function isSecretEl(el) {
      try {
        var type = (el.getAttribute('type') || '').toLowerCase();
        if (type === 'password') return true;
        var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        if (ac.indexOf('cc-') === 0) return true;
        if (ac === 'one-time-code') return true;
        var hints = [
          el.getAttribute('name') || '',
          el.getAttribute('id') || '',
          el.getAttribute('placeholder') || '',
          el.getAttribute('aria-label') || '',
          ac
        ].join(' ').toLowerCase();
        if (/otp|one[\\s_-]?time[\\s_-]?code|pass(word|phrase)|secret|token|api[\\s_-]?key|credential|private[\\s_-]?key/.test(hints)) return true;
        return false;
      } catch (e) { return false; }
    }

    var all = Array.from(document.querySelectorAll(SELECTOR));

    // Görünürlük filtresi: DOM'dan kopmuş ya da tamamen gizli olanları çıkar
    var visible = all.filter(function(el) {
      try {
        if (!el.isConnected) return false;
        var r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        var style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        return true;
      } catch(e) { return true; }
    });

    var selected = visible.slice(0, MAX);
    window.__cumcpEls = selected;

    var elements = selected.map(function(el, i) {
      var tag = el.tagName.toLowerCase();
      var role = el.getAttribute('role') || undefined;
      var secret = isSecretEl(el);
      var rawText;
      if (secret) {
        // Değeri ASLA okuma — yalnızca statik label attribute'ları
        rawText = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim();
      } else {
        rawText = (el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim();
      }
      var text = rawText.length > 80 ? rawText.slice(0, 80) + '…' : rawText;
      var obj = { index: i, tag: tag, text: text };
      if (role) obj.role = role;
      if (el.type) obj.type = el.type;
      if (secret) {
        obj.redacted = true;
      } else {
        var val = el.value;
        if (typeof val === 'string' && val.length > 0) obj.value = val.length > 80 ? val.slice(0, 80) + '…' : val;
      }
      var href = el.href || el.getAttribute('href');
      if (href && typeof href === 'string') obj.href = href;
      if (el.disabled) obj.disabled = true;
      return obj;
    });

    return JSON.stringify({
      title: document.title,
      url: location.href,
      elements: elements
    });
  } catch(e) {
    return JSON.stringify({ error: String(e), title: '', url: '', elements: [] });
  }
})()`;
}

/**
 * Format a SnapshotResult as a numbered text list suitable for LLM consumption.
 * Redacted elements are clearly marked and never print a value.
 */
export function formatSnapshot(snapshot: SnapshotResult): string {
	const lines: string[] = [
		`Page: ${snapshot.title || '(no title)'}`,
		`URL:  ${snapshot.url}`,
		'',
		`Interactive elements (${snapshot.elements.length}):`,
	];

	for (const el of snapshot.elements) {
		const parts: string[] = [`[${el.index}]`, el.tag.toUpperCase()];
		if (el.role) {
			parts.push(`role=${el.role}`);
		}

		if (el.type) {
			parts.push(`type=${el.type}`);
		}

		if (el.redacted) {
			parts.push('[secret — value redacted]');
		}

		if (el.disabled) {
			parts.push('(disabled)');
		}

		parts.push(`"${el.text}"`);
		if (el.value) {
			parts.push(`value="${el.value}"`);
		}

		if (el.href) {
			parts.push(`→ ${el.href}`);
		}

		lines.push(parts.join(' '));
	}

	if (snapshot.elements.length === 0) {
		lines.push('(no interactive elements found)');
	}

	lines.push('');
	lines.push('Indexes stay valid until the page navigates.');
	return lines.join('\n');
}

// ─── Snapshot sanitisation (M6) ────────────────────────────────────────────────

/**
 * M6: sanitise every page-authored string of a SnapshotResult for BOTH
 * output channels — the fenced listing the model reads and the
 * structuredContent copy programmatic consumers read. Title, url and each
 * element's text/value/href/role/type are single-line untrusted fields:
 * bidi/zero-width characters stripped, control characters collapsed, a
 * fake line can never be injected. Redacted elements keep their marker
 * and never carried a value. Schema unchanged.
 */
export function sanitizeSnapshotResult(snapshot: SnapshotResult): SnapshotResult {
	return {
		title: sanitizeUntrustedField(snapshot.title),
		url: sanitizeUntrustedField(snapshot.url),
		elements: snapshot.elements.map((el) => ({
			...el,
			text: sanitizeUntrustedField(el.text),
			...(el.role !== undefined ? {role: sanitizeUntrustedField(el.role)} : {}),
			...(el.type !== undefined ? {type: sanitizeUntrustedField(el.type)} : {}),
			...(el.value !== undefined ? {value: sanitizeUntrustedField(el.value)} : {}),
			...(el.href !== undefined ? {href: sanitizeUntrustedField(el.href)} : {}),
		})),
	};
}

// ─── Click script builder ─────────────────────────────────────────────────────

/**
 * Build the JS expression to click element at [index] using window.__cumcpEls.
 */
export function buildClickScript(index: number): string {
	return `(function() {
  try {
    if (!window.__cumcpEls) return JSON.stringify({ error: 'Snapshot stale — run browser_snapshot first' });
    var el = window.__cumcpEls[${index}];
    if (!el) return JSON.stringify({ error: 'Snapshot stale — run browser_snapshot first' });
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.click();
    return JSON.stringify({ ok: true });
  } catch(e) {
    return JSON.stringify({ error: String(e) });
  }
})()`;
}

// ─── Type script builder ──────────────────────────────────────────────────────

/**
 * Build the JS expression to type text into element at [index].
 * Text is JSON-embedded — never naive string concat.
 * The native value setter is chosen BY TAG (input vs textarea) so React-style
 * pages pick up the change; any setter failure falls back to el.value =.
 */
export function buildTypeScript(index: number, text: string, clear: boolean, submit: boolean): string {
	const textJson = JSON.stringify(text);
	return `(function() {
  try {
    if (!window.__cumcpEls) return JSON.stringify({ error: 'Snapshot stale — run browser_snapshot first' });
    var el = window.__cumcpEls[${index}];
    if (!el) return JSON.stringify({ error: 'Snapshot stale — run browser_snapshot first' });
    el.focus();
    var text = ${textJson};
    var tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      var clear = ${clear ? 'true' : 'false'};
      var proto = (tag === 'textarea')
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      var applied = false;
      if (desc && desc.set) {
        try {
          desc.set.call(el, clear ? text : el.value + text);
          applied = true;
        } catch (setterErr) {
          applied = false;
        }
      }
      if (!applied) {
        el.value = clear ? text : el.value + text;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      if (${clear ? 'true' : 'false'}) el.textContent = '';
      el.textContent = el.textContent + text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      el.value = ${clear ? 'text' : 'el.value + text'};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (${submit ? 'true' : 'false'}) {
      var form = el.form;
      if (form && form.requestSubmit) {
        form.requestSubmit();
      } else {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      }
    }
    return JSON.stringify({ ok: true });
  } catch(e) {
    return JSON.stringify({ error: String(e) });
  }
})()`;
}

// ─── URL validation ───────────────────────────────────────────────────────────

/** file:// navigation is opt-in (COMPUTER_USE_ALLOW_FILE_URLS=1). */
export function isFileUrlAllowed(): boolean {
	return process.env.COMPUTER_USE_ALLOW_FILE_URLS === '1';
}

/** Loopback/private browser navigation is opt-in (COMPUTER_USE_ALLOW_PRIVATE_HOSTS=1). */
export function isPrivateBrowserHostAllowed(): boolean {
	return process.env.COMPUTER_USE_ALLOW_PRIVATE_HOSTS === '1';
}

/**
 * Validate a URL the browser tools may navigate to.
 * - http/https always allowed (loopback/link-local/private hosts blocked
 *   unless COMPUTER_USE_ALLOW_PRIVATE_HOSTS=1 — CDP/debug/admin sayfalarına
 *   modelin kendini yönlendirmesini engeller)
 * - about:blank allowed (inert page, browser_tabs 'new' default)
 * - file:// only with COMPUTER_USE_ALLOW_FILE_URLS=1
 * - everything else (javascript:, data:, chrome:, …) rejected
 * Returns the URL object on success, throws on failure.
 */
export function validateBrowserUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`Invalid URL: ${raw}`);
	}

	const proto = url.protocol.toLowerCase();

	if (proto === 'http:' || proto === 'https:') {
		if (!isPrivateBrowserHostAllowed() && isBlockedHostname(url.hostname)) {
			throw new Error(`Refusing to open ${url.hostname}: loopback/private/internal hosts are blocked in the browser to prevent CDP and SSRF abuse. Set COMPUTER_USE_ALLOW_PRIVATE_HOSTS=1 to allow.`);
		}

		return url;
	}

	if (proto === 'file:') {
		if (!isFileUrlAllowed()) {
			throw new Error('file:// URLs are blocked in the browser. Set COMPUTER_USE_ALLOW_FILE_URLS=1 on the server to allow them.');
		}

		return url;
	}

	if (proto === 'about:' && url.href.toLowerCase() === 'about:blank') {
		return url;
	}

	throw new Error(`Unsupported URL in the browser: only http://, https:// and about:blank are allowed (file:// requires COMPUTER_USE_ALLOW_FILE_URLS=1). Got: ${raw}`);
}
