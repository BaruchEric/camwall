import { useEffect, useMemo, useState } from "react";
import { MOTION_BYTES, MOTION_COLS, MOTION_ROWS, motionStep } from "@/shared/motion";
import type { CameraId, DayRange, Span } from "@/shared/schema";
import { api } from "@/web/lib/api";
import { fractionOf, type TimelineWindow } from "@/web/lib/timeline";

/** Squares of the picture, from the first column and row up to but not including the last. */
export type Area = { left: number; top: number; right: number; bottom: number };

export const WHOLE_PICTURE: Area = { left: 0, top: 0, right: MOTION_COLS, bottom: MOTION_ROWS };

/** One look at the picture that differed from the one before, and the squares that did. */
export type Look = { ms: number; cells: Uint8Array };

/** Movement with no long pause in it, from the first look that showed it to the last. */
export type Move = DayRange & {
	/** Every square that changed during it, the ones outside the area too. */
	cells: Uint8Array;
};

/** In the whole picture one square is as likely a moth or a flicker. In a small box it counts. */
const WHOLE_NEEDS = 3;
/** Two movements this close are one, and never closer than two looks. */
const PAUSE_MS = 5000;
/** Playing starts this long before the movement was seen. */
const LEAD_MS = 2000;
/** Stepping through cameras starts no search for the ones on the way. */
const SETTLE_MS = 250;
/** More of the footage than this moving means the area has something that never rests. */
const RESTLESS = 0.5;

export const isWhole = ({ left, top, right, bottom }: Area) =>
	left === 0 && top === 0 && right === MOTION_COLS && bottom === MOTION_ROWS;

/** The squares a drag covers, any part of one counting. Points are fractions of the picture. */
export function areaBetween(a: { x: number; y: number }, b: { x: number; y: number }): Area {
	const low = (p: number, q: number, count: number) =>
		Math.min(count - 1, Math.max(0, Math.floor(Math.min(p, q) * count)));
	const high = (p: number, q: number, count: number) =>
		Math.min(count, Math.max(1, Math.ceil(Math.max(p, q) * count)));
	return {
		left: low(a.x, b.x, MOTION_COLS),
		top: low(a.y, b.y, MOTION_ROWS),
		right: high(a.x, b.x, MOTION_COLS),
		bottom: high(a.y, b.y, MOTION_ROWS),
	};
}

export const hasCell = (cells: Uint8Array, cell: number) =>
	(((cells[cell >> 3] ?? 0) >> (cell & 7)) & 1) === 1;

export function movedIn(cells: Uint8Array, { left, top, right, bottom }: Area): number {
	let count = 0;
	for (let row = top; row < bottom; row++) {
		for (let col = left; col < right; col++) {
			if (hasCell(cells, row * MOTION_COLS + col)) count++;
		}
	}
	return count;
}

/** The moments something moved in this area. `looks` may come in any order. */
export function findMoves(looks: readonly Look[], area: Area, step: number): Move[] {
	const needs = isWhole(area) ? WHOLE_NEEDS : 1;
	const pause = Math.max(PAUSE_MS, step * 2.5);
	const moves: Move[] = [];
	for (const { ms, cells } of looks.toSorted((a, b) => a.ms - b.ms)) {
		if (movedIn(cells, area) < needs) continue;
		const last = moves.at(-1);
		if (last && ms - last.to <= pause) {
			last.to = ms;
			for (const [i, byte] of cells.entries()) last.cells[i] = (last.cells[i] ?? 0) | byte;
		} else {
			moves.push({ from: ms, to: ms, cells: Uint8Array.from(cells) });
		}
	}
	return moves;
}

/** Where to play a moment from. A look shows what changed since the one before it. */
export const moveStart = ({ from }: DayRange, step: number) => Math.max(0, from - step - LEAD_MS);

/** The moment the playhead is in or was last in, counting the run-up to each. */
export function moveAt(moves: readonly Move[], position: number, step: number): number {
	return moves.findLastIndex((move) => moveStart(move, step) <= position);
}

/** Whether something in the area moves so much that a list of moments says little. */
export function restless(moves: readonly Move[], searched: number, step: number): boolean {
	if (searched < 60_000) return false;
	return moves.reduce((sum, { from, to }) => sum + to - from + step, 0) > searched * RESTLESS;
}

/** Moments as marks on the timeline, joined where they would touch, so a busy day stays quick. */
export function marksOf(moves: readonly Move[], window: TimelineWindow): Span[] {
	const marks: Span[] = [];
	for (const { from, to } of moves) {
		const last = marks.at(-1);
		if (last && fractionOf(from, window) - fractionOf(last[1], window) < 0.002) last[1] = to;
		else marks.push([from, Math.max(to, from + 1)]);
	}
	return marks;
}

function readCells(text: string): Uint8Array {
	const cells = new Uint8Array(MOTION_BYTES);
	cells.set(Uint8Array.from(atob(text), (char) => char.charCodeAt(0)).subarray(0, MOTION_BYTES));
	return cells;
}

type Reading = {
	key: string;
	looks: readonly Look[];
	/** Milliseconds of footage read so far. */
	searched: number;
	done: boolean;
	problem: string | null;
};

/** What to search. `from` where the viewer is, round to the start, so the nearest comes first. */
export type Search = { range: DayRange; start: number };

export type Movement = Omit<Reading, "key"> & { retry: () => void };

const nothing = (key: string): Reading => ({
	key,
	looks: [],
	searched: 0,
	done: false,
	problem: null,
});

/** Searches one stretch of a camera's day. Finished searches are kept until playback closes. */
export function useMovement(
	camera: CameraId,
	day: string | null,
	search: Search | null,
): Movement | null {
	const key = search && day && [camera, day, search.range.from, search.range.to].join("|");
	const [kept] = useState(() => new Map<string, Reading>());
	/** What has come so far, and for which search, so one camera's never show as another's. */
	const [reading, setReading] = useState<Reading>(() => nothing(""));
	const [attempt, setAttempt] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` says what to search, and `attempt` searches again on purpose
	useEffect(() => {
		if (!search || !day || !key || kept.has(key)) return;
		const leaving = new AbortController();
		let current = nothing(key);
		const update = (change: Partial<Reading>) => {
			if (leaving.signal.aborted) return;
			current = { ...current, ...change };
			setReading(current);
		};
		const read = async () => {
			update({});
			await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
			if (leaving.signal.aborted) return;
			const { from, to } = search.range;
			const start = Math.min(to, Math.max(from, search.start));
			for (const part of [
				{ from: start, to },
				{ from, to: start },
			]) {
				if (part.to <= part.from) continue;
				const before = current.searched;
				let upTo = part.from;
				for await (const line of api.replayMotion({ camera, day, ...part }, leaving.signal)) {
					upTo = line.upTo;
					const found = line.moved.map(([ms, cells]) => ({ ms, cells: readCells(cells) }));
					update({ looks: [...current.looks, ...found], searched: before + upTo - part.from });
				}
				if (upTo < part.to) throw new Error("The search stopped early");
			}
			update({ done: true });
			if (!leaving.signal.aborted) kept.set(key, current);
		};
		read().catch((error: unknown) => {
			update({ problem: error instanceof Error ? error.message : "The search stopped early" });
		});
		return () => leaving.abort();
	}, [key, attempt, kept]);

	return useMemo(() => {
		if (!key) return null;
		const { key: _, ...shown } = kept.get(key) ?? (reading.key === key ? reading : nothing(key));
		return { ...shown, retry: () => setAttempt((value) => value + 1) };
	}, [key, kept, reading]);
}

/** Moments of a search in an area, with the step they were found at. */
export function useMoves(movement: Movement | null, search: Search | null, area: Area) {
	const looks = movement?.looks;
	const step = search ? motionStep(search.range) : 0;
	return useMemo(
		() => ({ step, moves: looks ? findMoves(looks, area, step) : [] }),
		[looks, area, step],
	);
}
