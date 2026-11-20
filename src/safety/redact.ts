/**
 * Conservative secret redaction for untrusted tool output (M6 / WS6.4).
 *
 * `redactSecrets(text)` finds credential-shaped substrings in text that came
 * from an UNTRUSTED source (screen OCR, clipboard, scraped pages, browser
 * DOM, file contents) and replaces only the secret VALUE with `[redacted]`,
 * keeping the surrounding words so the reader still knows what was there.
 *
 * Design contract:
 *
 * - **Conservative means redact-leaning.** A false positive costs a little
 *   context; a false negative leaks a credential to the model and into the
 *   conversation. Every pattern therefore errs on the side of redacting,
 *   while staying keyed on unmistakable labels (password/token/api-key/…)
 *   or unmistakable token shapes (sk-…, AKIA…, JWTs) so ordinary prose
 *   survives.
 * - **Pure and total.** No I/O, never throws, returns a string for any
 *   input (non-strings are returned unchanged — callers own the type).
 * - **Best effort, not a boundary.** Redaction defeats accidental leaks
 *   (a password visible on screen, a token in a pasted log). A determined
 *   attacker can always encode a secret so no pattern matches; the
 *   untrusted fence (safety/untrusted.ts) is the prompt-injection answer,
 *   this module is the leak-hygiene answer.
 */

/** Marker substituted for every redacted value. */
export const REDACTED_MARKER = '[redacted]';

/** Marker substituted for a whole PEM private-key block. */
const REDACTED_KEY_MARKER = '[redacted private key]';

/**
 * Credential labels recognised in `label: value` / `label=value` /
 * `label is value` positions. Word-bounded on both sides so `author`
 * never matches `auth`, and `mypassword` never matches `password`.
 */
const SECRET_LABEL
	= 'password|passwd|passphrase|passcode|secret|token|api[_-]?key|apikey'
		+ '|access[_-]?token|refresh[_-]?token|auth[_-]?token|authorization|credential'
		+ '|otp|pin|one[_-]?time[_-]?(?:code|password|pin|passcode)';

/**
 * `label` + separator + value. The separator is `:`, `=`, `=>` or the
 * English copula `is`; the value is a quoted string or a run of
 * non-delimiter characters. `is` carries a trailing word boundary so
 * "secret issue tracker" is NOT parsed as label+separator ("is" inside
 * "issue" fails the boundary). Values shorter than 3 characters are left
 * alone — a 1-2 char value is a badge count, not a secret. The unquoted
 * value branch refuses a value that is already `[redacted]` (idempotence)
 * or the bare word `bearer` (that case belongs to the dedicated header
 * patterns below, which redact the real token instead of the scheme).
 */
const KEY_VALUE_SECRET_RE = new RegExp(
	`(?<![\\p{L}\\p{N}_])(${SECRET_LABEL})((?:\\s*(?:=>|is\\b|:|=))\\s*)(?:"([^"\\n]{3,})"|'([^'\\n]{3,})'|(?!\\[redacted\\]|bearer\\b)([^\\s"';,)}\\]]{3,}))`,
	'giu',
);

/**
 * `Authorization: Bearer <token>` — redact only the token value and keep the
 * header name plus the `Bearer` scheme. The token character class matches the
 * one used for standalone bearer tokens, so an already-redacted header does
 * not match a second time.
 */
const AUTH_BEARER_RE = /(\bauthorization\s*:\s*bearer\s+)[a-z0-9._~+/=-]{8,}/giu;

/** `Bearer <token>` in Authorization headers and prose. */
const BEARER_TOKEN_RE = /\bbearer\s+[a-z0-9._~+/=-]{8,}/giu;

/** Well-known service-token shapes: AWS keys, GitHub, Slack, OpenAI, Google, Stripe, JWTs. */
const KNOWN_TOKEN_RE
	= /\b(?:sk-[a-z0-9_-]{8,}|ghp_[a-z0-9]{16,}|gho_[a-z0-9]{16,}|github_pat_[a-z0-9_]{20,}|akia[0-9a-z]{16}|aiza[0-9a-z_-]{30,}|xox[baprs]-[a-z0-9-]{10,}|eyj[a-z0-9_-]{8,}\.[a-z0-9_-]{5,}\.[a-z0-9_-]{5,})/giu;

/** A full PEM private-key block; an unterminated BEGIN swallows the rest of the text. */
const PRIVATE_KEY_BLOCK_RE
	= /-----begin[ a-z0-9]*private key-----[\s\S]*?(?:-----end[ a-z0-9]*private key-----|$)/giu;

/** Credentials embedded in a URL: `scheme://user:password@host`. */
const URL_CREDENTIAL_RE = /([a-z][a-z0-9+.-]*:\/\/[^\s:@/"']+:)([^\s@"']+)(@)/giu;

/** Keep the label + separator, replace the value (quoted values keep their quotes). */
function redactKeyValueMatch(_match: string, label: string, separator: string, dq: string, sq: string): string {
	const value = dq !== undefined
		? `"${REDACTED_MARKER}"`
		: sq !== undefined
			? `'${REDACTED_MARKER}'`
			: REDACTED_MARKER;
	return `${label}${separator}${value}`;
}

/**
 * Replace credential-shaped substrings in `text` with `[redacted]`.
 * Never throws; returns the input unchanged when it is not a string or
 * contains nothing recognisable. Idempotent: already-redacted values are
 * stable under a second pass.
 */
export function redactSecrets(text: string): string {
	if (typeof text !== 'string' || text.length === 0) {
		return text;
	}

	return text
		.replace(PRIVATE_KEY_BLOCK_RE, REDACTED_KEY_MARKER)
		.replace(URL_CREDENTIAL_RE, `$1${REDACTED_MARKER}$3`)
		.replace(AUTH_BEARER_RE, (_match, prefix: string) => `${prefix}${REDACTED_MARKER}`)
		.replace(KEY_VALUE_SECRET_RE, redactKeyValueMatch)
		.replace(BEARER_TOKEN_RE, (match) => `${match.slice(0, match.indexOf(' ') + 1)}${REDACTED_MARKER}`)
		.replace(KNOWN_TOKEN_RE, REDACTED_MARKER);
}
