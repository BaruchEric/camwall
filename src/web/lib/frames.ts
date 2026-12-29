import { REPLAY_RATES, type ReplayRate } from "@/shared/schema";

/**
 * A replay sends each picture as its own MP4 fragment, stamped with its time of day. Reading
 * those stamps as they arrive tells the player where every picture starts, which is what lets
 * it show the next one or the one before.
 */

const u32 = (data: Uint8Array, at: number) =>
	((data[at] ?? 0) * 0x1000000 +
		(((data[at + 1] ?? 0) << 16) | ((data[at + 2] ?? 0) << 8) | (data[at + 3] ?? 0))) >>>
	0;

const named = (data: Uint8Array, at: number, name: string) =>
	[0, 1, 2, 3].every((i) => data[at + i] === name.charCodeAt(i));

/** The inside of the first box called `name` between `from` and `to`, as a start and an end. */
function boxIn(data: Uint8Array, from: number, to: number, name: string): [number, number] | null {
	let at = from;
	while (at + 8 <= to) {
		const size = u32(data, at);
		if (size < 8 || at + size > to) return null;
		if (named(data, at + 4, name)) return [at + 8, at + size];
		at += size;
	}
	return null;
}

/**
 * When the picture in one replay message starts, in milliseconds after midnight. Null for
 * anything that holds no picture, like the stream's opening header.
 */
export function fragmentStart(data: Uint8Array): number | null {
	const moof = boxIn(data, 0, data.length, "moof");
	const traf = moof && boxIn(data, moof[0], moof[1], "traf");
	const tfdt = traf && boxIn(data, traf[0], traf[1], "tfdt");
	if (!tfdt) return null;
	const [at, end] = tfdt;
	// Version 1 keeps the time in 64 bits, and a day in milliseconds needs only the low 27.
	const wide = data[at] === 1;
	if (end - at < (wide ? 12 : 8)) return null;
	return wide ? u32(data, at + 4) * 0x100000000 + u32(data, at + 8) : u32(data, at + 4);
}

/** Notes where a picture starts. They arrive in order, except right after a change of cameras. */
export function addFrame(frames: number[], ms: number): void {
	const last = frames.at(-1);
	if (last === undefined || ms > last) {
		frames.push(ms);
		return;
	}
	const at = frameAt(frames, ms);
	if (frames[at] !== ms) frames.splice(at + 1, 0, ms);
}

/** Which picture is on show at `ms`: the last one that starts by then. -1 before the first. */
export function frameAt(frames: readonly number[], ms: number): number {
	let low = 0;
	let high = frames.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if ((frames[middle] ?? 0) <= ms) low = middle + 1;
		else high = middle;
	}
	return low - 1;
}

/** Forgets the pictures before `ms`, once the video they belong to has been let go. */
export function dropFramesBefore(frames: number[], ms: number): void {
	const keep = frames.findIndex((start) => start >= ms);
	frames.splice(0, keep === -1 ? frames.length : keep);
}

/**
 * Where to cut the video already played, in seconds: all before it goes. `keep` seconds stay
 * behind the playhead, counted in video and not on the clock, so the end of the recording
 * before a gap stays within a step back. Null until twice that much is held.
 */
export function trimPoint(
	ranges: readonly (readonly [number, number])[],
	time: number,
	keep: number,
): number | null {
	const behind = ranges.flatMap(([start, end]) => {
		const upTo = Math.min(end, time);
		return upTo > start ? [[start, upTo] as const] : [];
	});
	let extra = behind.reduce((sum, [start, end]) => sum + end - start, 0) - keep;
	if (extra <= keep) return null;
	for (const [start, end] of behind) {
		if (end - start >= extra) return start + extra;
		extra -= end - start;
	}
	return null;
}

/**
 * How far into a picture the playhead is put to show it, in milliseconds. A playhead set to the
 * very start can round down into the picture before.
 */
export const INTO_FRAME_MS = 1;

const RATE_TEXT: Record<ReplayRate, string> = {
	0.25: "¼x",
	0.5: "½x",
	1: "1x",
	2: "2x",
	4: "4x",
	8: "8x",
};

const RATE_NAME: Record<ReplayRate, string> = {
	0.25: "quarter speed",
	0.5: "half speed",
	1: "normal speed",
	2: "2 times",
	4: "4 times",
	8: "8 times",
};

/** A speed as a chip says it. */
export const rateText = (rate: ReplayRate): string => RATE_TEXT[rate];

/** A speed in words, for a screen reader. */
export const rateName = (rate: ReplayRate): string => RATE_NAME[rate];

/** The next speed down or up, which stays put at either end. */
export function stepRate(rate: ReplayRate, direction: 1 | -1): ReplayRate {
	const next = REPLAY_RATES[REPLAY_RATES.indexOf(rate) + direction];
	return next ?? rate;
}
