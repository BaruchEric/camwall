import type { DayRange } from "@/shared/schema";

/** The picture is cut into this many squares, and a search says which of them changed and when. */
export const MOTION_COLS = 32;
export const MOTION_ROWS = 18;
export const MOTION_CELLS = MOTION_COLS * MOTION_ROWS;
/** One bit to a square, row by row from the top left, lowest bit first. */
export const MOTION_BYTES = MOTION_CELLS / 8;

const HOUR_MS = 3_600_000;

/**
 * How often a search looks at the picture. Every key frame for an hour or less, which is as
 * close as it gets. Longer stretches take one in six, or a day would be ten minutes of reading.
 * The recorder sets the real step by where its key frames are, so this is what to tell people.
 */
export const closeLook = ({ from, to }: DayRange) => to - from <= HOUR_MS;
export const motionStep = (range: DayRange) => (closeLook(range) ? 1000 : 5000);

const CELL_PX = 5;
/** The small grey picture two moments are compared on: one byte a point, row by row. */
export const MOTION_WIDTH = MOTION_COLS * CELL_PX;
export const MOTION_HEIGHT = MOTION_ROWS * CELL_PX;
export const MOTION_PICTURE_BYTES = MOTION_WIDTH * MOTION_HEIGHT;
/** Levels of grey, out of 255, that a point has to change by. */
const CHANGED = 20;
/** Points in a square that have to change, out of 25. */
const CHANGED_POINTS = 6;

/**
 * The squares that differ between two grey pictures, or null if none do. A camera that adjusts
 * its exposure shifts every point at once, so the shift most points share is taken off first.
 */
export function changedCells(before: Uint8Array, after: Uint8Array): Uint8Array | null {
	const shifts = new Uint32Array(511);
	for (let i = 0; i < MOTION_PICTURE_BYTES; i++) {
		const at = (after[i] ?? 0) - (before[i] ?? 0) + 255;
		shifts[at] = (shifts[at] ?? 0) + 1;
	}
	let shared = -255;
	for (let seen = 0, at = 0; at < shifts.length; at++) {
		seen += shifts[at] ?? 0;
		if (seen * 2 >= MOTION_PICTURE_BYTES) {
			shared = at - 255;
			break;
		}
	}
	const points = new Uint8Array(MOTION_CELLS);
	for (let y = 0, i = 0; y < MOTION_HEIGHT; y++) {
		const row = Math.floor(y / CELL_PX) * MOTION_COLS;
		for (let x = 0; x < MOTION_WIDTH; x++, i++) {
			const change = (after[i] ?? 0) - (before[i] ?? 0) - shared;
			if (change <= CHANGED && change >= -CHANGED) continue;
			const cell = row + Math.floor(x / CELL_PX);
			points[cell] = (points[cell] ?? 0) + 1;
		}
	}
	const cells = new Uint8Array(MOTION_BYTES);
	let any = false;
	for (const [cell, count] of points.entries()) {
		if (count < CHANGED_POINTS) continue;
		cells[cell >> 3] = (cells[cell >> 3] ?? 0) | (1 << (cell & 7));
		any = true;
	}
	return any ? cells : null;
}
