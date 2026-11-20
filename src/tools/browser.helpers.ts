/**
 * Pure helpers for the browser tools.
 * NO ws / network imports — tamamen unit-testable.
 */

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

    var all = Array.from(document.querySelectorAll(SELECTOR));

    // Görünürlük filtresi: getBoundingClientRect ile tamamen gizli olanları çıkar
    var visible = all.filter(function(el) {
      try {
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
      var rawText = (el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim();
      var text = rawText.length > 80 ? rawText.slice(0, 80) + '…' : rawText;
      var obj = { index: i, tag: tag, text: text };
      if (role) obj.role = role;
      if (el.type) obj.type = el.type;
      var val = el.value;
      if (typeof val === 'string' && val.length > 0) obj.value = val.length > 80 ? val.slice(0, 80) + '…' : val;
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
      if (${clear ? 'true' : 'false'}) {
        var nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
          || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
        if (nativeInputValueSetter && nativeInputValueSetter.set) {
          nativeInputValueSetter.set.call(el, text);
        } else {
          el.value = text;
        }
      } else {
        el.value = el.value + text;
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
