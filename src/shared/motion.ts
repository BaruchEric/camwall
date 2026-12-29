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
