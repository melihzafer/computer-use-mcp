/**
 * In-memory frame store (M3.1 / WS3.1).
 *
 * The capture path hands every screenshot's geometry to the one store per
 * process; every consumer that needs to convert image pixels back to the
 * desktop (clicks, OCR boxes, annotations) fetches the frame by the
 * `frameId` the capture result carried. The store owns three jobs:
 *
 * - Mint frame ids: `frame-<n>` from a process-global counter — opaque,
 *   unique, sortable by age, and generated with plain arithmetic, no
 *   crypto dependency. A rejected `putFrame` may burn an id (gaps are
 *   fine; ids are never reused).
 * - Validate and freeze: `putFrame` routes content through
 *   `createFrame`, so nothing degenerate can sit in the store.
 * - Bounded memory: the store keeps at most `maxFrames` frames and evicts
 *   the oldest first (screenshots go stale by time, not by access, so
 *   FIFO-by-put-order is the right policy). Eviction is fail-safe for
 *   callers: a `getFrame` miss means re-capture, never a wrong click.
 *
 * Layout invalidation is a purge helper, not the gate: after the desktop
 * layout changes, call `invalidateFramesByLayout(previousHash)` to drop
 * the stale frames in one sweep; correctness never depends on it because
 * `isFrameValid` (in `core/screenspace.ts`) rejects stale frames on every
 * use anyway.
 *
 * In-memory only: no I/O, no clock, no crypto; imports nothing but the
 * coordinate model. Synchronous by construction — no async races to lock.
 */

import type {Frame} from './screenspace.js';
import {createFrame} from './screenspace.js';

/** Frame content without the id — the store mints `frameId` on put. */
export type PutFrameInput = Omit<Frame, 'frameId'>;

/** Options accepted by the `FrameStore` constructor. */
export type FrameStoreOptions = {
	/**
	 * Maximum number of frames kept; the oldest are evicted first.
	 * Default: {@link DEFAULT_MAX_FRAMES}.
	 */
	maxFrames?: number | undefined;
};

/** Default capacity: covers a 30-step batch plus slack, frames being tiny. */
export const DEFAULT_MAX_FRAMES = 32;

/** Process-global id sequence shared by every store, so ids never collide across stores. */
let nextFrameSequence = 1;

function mintFrameId(): string {
	const frameId = `frame-${nextFrameSequence}`;
	nextFrameSequence += 1;
	return frameId;
}

export class FrameStore {
	private readonly frames = new Map<string, Frame>();
	private readonly maxFrames: number;

	constructor(options: FrameStoreOptions = {}) {
		const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
		if (!Number.isInteger(maxFrames) || maxFrames < 1) {
			throw new TypeError(`FrameStore: maxFrames must be a positive integer, got ${String(maxFrames)}`);
		}

		this.maxFrames = maxFrames;
	}

	/**
	 * Validate, mint an id, store and return the frozen frame. Throws the
	 * `TypeError` from `createFrame` on degenerate content — and stores
	 * nothing in that case.
	 */
	putFrame(input: PutFrameInput): Frame {
		const frame = createFrame({...input, frameId: mintFrameId()});
		while (this.frames.size >= this.maxFrames) {
			this.evictOldest();
		}

		this.frames.set(frame.frameId, frame);
		return frame;
	}

	/** The stored frame, or `undefined` when the id is unknown, evicted or purged. */
	getFrame(frameId: string): Frame | undefined {
		return this.frames.get(frameId);
	}

	/**
	 * Remove every frame minted under the given layout hash and return how
	 * many were removed. Pass the hash that went stale (the one the frames
	 * carry) after a layout change.
	 */
	invalidateFramesByLayout(layoutHash: string): number {
		let removed = 0;
		for (const [frameId, frame] of this.frames) {
			if (frame.layoutHash === layoutHash) {
				this.frames.delete(frameId);
				removed += 1;
			}
		}

		return removed;
	}

	/** Drop every frame at once (transport reset, session teardown). */
	clearFrames(): void {
		this.frames.clear();
	}

	/** Number of stored frames — introspection for tests and status reporting. */
	size(): number {
		return this.frames.size;
	}

	/** Delete the earliest-put frame still in the store (Map iteration order). */
	private evictOldest(): void {
		const oldest = this.frames.keys().next();
		if (oldest.done !== true) {
			this.frames.delete(oldest.value);
		}
	}
}
