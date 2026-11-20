/**
 * Pure helpers for the forms tool (fill_form, multi_select).
 * NO @nut-tree-fork/nut-js imports — fully unit-testable without native modules.
 */

// ─── Field count validation ───────────────────────────────────────────────────

const MIN_FIELDS = 1;
const MAX_FIELDS = 30;
const MIN_COORDS = 2;
const MAX_COORDS = 30;

/**
 * Form alanı sayısının geçerli aralıkta olup olmadığını doğrular.
 * Throws with an LLM-friendly message if out of range.
 */
export function validateFieldCount(count: number): void {
	if (!Number.isInteger(count) || count < MIN_FIELDS || count > MAX_FIELDS) {
		throw new Error(`fill_form requires between ${MIN_FIELDS} and ${MAX_FIELDS} fields; got ${count}. Reduce the number of fields or split across multiple calls.`);
	}
}

/**
 * Koordinat sayısının multi_select için geçerli aralıkta olup olmadığını doğrular.
 * Throws with an LLM-friendly message if out of range.
 */
export function validateCoordinateCount(count: number): void {
	if (!Number.isInteger(count) || count < MIN_COORDS || count > MAX_COORDS) {
		throw new Error(`multi_select requires between ${MIN_COORDS} and ${MAX_COORDS} coordinates; got ${count}. Provide at least 2 items to select.`);
	}
}

// ─── Per-field result type ────────────────────────────────────────────────────

export type FieldResult = {
	field: number;
	ok: boolean;
	error?: string;
};

/**
 * Başarılı alan sonucu oluşturur.
 */
export function fieldOk(index: number): FieldResult {
	return {field: index, ok: true};
}

/**
 * Başarısız alan sonucu oluşturur; hata mesajını içerir.
 */
export function fieldError(index: number, message: string): FieldResult {
	return {field: index, ok: false, error: message};
}
