import {describe, expect, it} from 'vitest';
import {
	DEFAULT_SUMMARY_MAX_CHARS,
	shouldCapture,
	shouldSummarize,
	summarizeResult,
} from './observe.js';

describe('observe modes', () => {
	it('shouldCapture is true only for screenshot', () => {
		expect(shouldCapture('none')).toBe(false);
		expect(shouldCapture('summary')).toBe(false);
		expect(shouldCapture('screenshot')).toBe(true);
	});

	it('shouldSummarize is false only for none', () => {
		expect(shouldSummarize('none')).toBe(false);
		expect(shouldSummarize('summary')).toBe(true);
		expect(shouldSummarize('screenshot')).toBe(true);
	});
});

describe('summarizeResult', () => {
	it('returns trimmed plain strings unchanged', () => {
		expect(summarizeResult('  hello world  ')).toBe('hello world');
		expect(summarizeResult('')).toBe('');
	});

	it('reads a text field when present', () => {
		expect(summarizeResult({text: '  from text  '})).toBe('from text');
	});

	it('joins text blocks from an MCP-like content array', () => {
		expect(summarizeResult({
			content: [
				{type: 'text', text: 'first'},
				{type: 'image', data: '...'},
				{type: 'text', text: 'second'},
			],
		})).toBe('first\nsecond');
	});

	it('serialises structuredContent when no text is available', () => {
		expect(summarizeResult({structuredContent: {clicked: true, x: 12}})).toBe('{"clicked":true,"x":12}');
	});

	it('prefixes errors', () => {
		expect(summarizeResult({isError: true, text: 'denied'})).toBe('Error: denied');
	});

	it('falls back to JSON for other serialisable values', () => {
		expect(summarizeResult({ok: true})).toBe('{"ok":true}');
		expect(summarizeResult(42)).toBe('42');
	});

	it('handles unserialisable values without throwing', () => {
		expect(summarizeResult({structuredContent: {bad: 1n}})).toBe('[unserializable]');
	});

	it('truncates long text with an ellipsis and respects maxChars', () => {
		const long = 'a'.repeat(300);
		const summary = summarizeResult(long);
		expect(summary).toHaveLength(DEFAULT_SUMMARY_MAX_CHARS);
		expect(summary.endsWith('…')).toBe(true);

		expect(summarizeResult('abcdef', 3)).toBe('ab…');
		expect(summarizeResult('abcdef', 6)).toBe('abcdef');
		expect(summarizeResult('abcdef', 0)).toBe('');
	});

	it('treats a non-finite maxChars as the default', () => {
		const long = 'a'.repeat(300);
		expect(summarizeResult(long, Number.POSITIVE_INFINITY)).toHaveLength(DEFAULT_SUMMARY_MAX_CHARS);
	});
});
