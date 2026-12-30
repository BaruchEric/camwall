import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo, Server } from "node:net";
import { join } from "node:path";
import { MOVING_CHANNEL, startFakeRecorder } from "@/server/dvr/fake";
import { type Movement, readMotion } from "@/server/motion";
import { changedCells, MOTION_BYTES, MOTION_CELLS, MOTION_COLS, motionStep } from "@/shared/motion";
import { pictureBox } from "@/web/components/Movement";
import {
	areaBetween,
	findMoves,
	hasCell,
	type Look,
	marksOf,
	moveAt,
	moveStart,
	restless,
	WHOLE_PICTURE,
} from "@/web/lib/motion";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const cellAt = (col: number, row: number) => row * MOTION_COLS + col;

function cellsOf(...cells: number[]): Uint8Array {
	const bytes = new Uint8Array(MOTION_BYTES);
	for (const cell of cells) bytes[cell >> 3] = (bytes[cell >> 3] ?? 0) | (1 << (cell & 7));
	return bytes;
}

describe("comparing two pictures", () => {
	const grey = (level: number) => new Uint8Array(160 * 90).fill(level);
	/** Paints a square of the grid. */
	const paint = (picture: Uint8Array, col: number, row: number, level: number) => {
		for (let y = row * 5; y < row * 5 + 5; y++)
			picture.fill(level, y * 160 + col * 5, y * 160 + col * 5 + 5);
		return picture;
	};

	test("names the squares that changed", () => {
		const cells = changedCells(grey(90), paint(paint(grey(90), 3, 2, 200), 31, 17, 20));
		const changed = Array.from({ length: MOTION_CELLS }, (_, i) => i).filter(
			(cell) => cells && hasCell(cells, cell),
		);
		expect(changed).toEqual([cellAt(3, 2), cellAt(31, 17)]);
	});

	test("lets the whole picture get lighter or darker", () => {
		expect(changedCells(grey(90), grey(140))).toBeNull();
		const cells = changedCells(grey(90), paint(grey(140), 5, 5, 90));
		expect(cells && hasCell(cells, cellAt(5, 5))).toBe(true);
		expect(cells && hasCell(cells, cellAt(6, 5))).toBe(false);
	});

	test("lets noise and a speck pass", () => {
		const noisy = grey(90).map((level, i) => level + (i % 15));
		expect(changedCells(grey(90), noisy)).toBeNull();
		const speck = grey(90);
		speck.fill(255, 800, 805);
		expect(changedCells(grey(90), speck)).toBeNull();
	});
});

describe("moments", () => {
	const look = (ms: number, ...cells: number[]): Look => ({ ms, cells: cellsOf(...cells) });
	const box = { left: 4, top: 4, right: 8, bottom: 8 };

	test("joins looks close together, in whatever order they came", () => {
		const inside = cellAt(5, 5);
		const looks = [look(60_000, inside), look(10_000, inside), look(13_000, cellAt(6, 6))];
		const moves = findMoves(looks, box, 1000);
		expect(moves.map(({ from, to }) => [from, to])).toEqual([
			[10_000, 13_000],
			[60_000, 60_000],
		]);
		expect(moves[0]?.cells).toEqual(cellsOf(inside, cellAt(6, 6)));
	});

	test("counts one square in a box, but wants more of the whole picture", () => {
		expect(findMoves([look(1000, cellAt(5, 5))], box, 1000)).toHaveLength(1);
		expect(findMoves([look(1000, cellAt(9, 9))], box, 1000)).toHaveLength(0);
		expect(findMoves([look(1000, cellAt(5, 5))], WHOLE_PICTURE, 1000)).toHaveLength(0);
		expect(findMoves([look(1000, 1, 2, 3)], WHOLE_PICTURE, 1000)).toHaveLength(1);
	});

	test("knows which one the playhead is in, and lands inside it when sent there", () => {
		const moves = findMoves([look(10_000, 1, 2, 3), look(90_000, 1, 2, 3)], WHOLE_PICTURE, 1000);
		expect(moveAt(moves, 0, 1000)).toBe(-1);
		for (const [index, move] of moves.entries()) {
			expect(moveAt(moves, moveStart(move, 1000), 1000)).toBe(index);
		}
		expect(moveStart({ from: 500, to: 500 }, 1000)).toBe(0);
	});

	test("says when an area never rests", () => {
		const always = Array.from({ length: 100 }, (_, i) => look(i * 1000, 1, 2, 3));
		expect(restless(findMoves(always, WHOLE_PICTURE, 1000), 100_000, 1000)).toBe(true);
		expect(restless(findMoves(always, WHOLE_PICTURE, 1000), 1_000_000, 1000)).toBe(false);
	});

	test("draws thousands as few marks", () => {
		const looks = Array.from({ length: 5000 }, (_, i) => look(i * 17_000, 1, 2, 3));
		const moves = findMoves(looks, WHOLE_PICTURE, 5000);
		expect(moves).toHaveLength(5000);
		expect(marksOf(moves, { start: 0, end: 24 * HOUR }).length).toBeLessThan(501);
	});

	test("a drag covers every square it touches and stays on the picture", () => {
		expect(areaBetween({ x: 0.99, y: 0.6 }, { x: 0.52, y: 0.51 })).toEqual({
			left: 16,
			top: 9,
			right: 32,
			bottom: 11,
		});
		expect(areaBetween({ x: -1, y: -1 }, { x: 2, y: 2 })).toEqual(WHOLE_PICTURE);
		expect(areaBetween({ x: 1.2, y: 1.2 }, { x: 1.5, y: 1.5 })).toMatchObject({
			left: 31,
			right: 32,
		});
	});

	test("the box sits on the picture, not on the bars around it", () => {
		expect(pictureBox({ width: 1000, height: 450 }, 16 / 9)).toEqual({
			left: 100,
			top: 0,
			width: 800,
			height: 450,
		});
		expect(pictureBox({ width: 400, height: 800 }, 2)).toMatchObject({ top: 300, height: 200 });
	});
});

describe("searching footage", () => {
	let server: Server;

	beforeAll(async () => {
		server = await startFakeRecorder(join(import.meta.dir, "../demo"));
	});

	afterAll(() => {
		server.close();
	});

	const search = async (
		channel: number,
		range: { from: number; to: number },
		signal = new AbortController().signal,
	) => {
		const found: Movement[] = [];
		let upTo = -1;
		for await (const report of readMotion({
			address: {
				host: "127.0.0.1",
				port: (server.address() as AddressInfo).port,
				user: "admin",
				password: "",
			},
			channel,
			day: "2026-11-06",
			...range,
			signal,
		})) {
			expect(report.upTo).toBeGreaterThanOrEqual(upTo);
			upTo = report.upTo;
			found.push(...report.movements);
		}
		return { found, upTo };
	};
	const lowerRight = { left: 19, top: 11, right: 32, bottom: 16 };
	const upperLeft = { left: 0, top: 0, right: 18, bottom: 10 };

	test("finds when a box moved, and where", async () => {
		const range = { from: 8 * HOUR, to: 9 * HOUR };
		const { found, upTo } = await search(MOVING_CHANNEL, range);
		expect(upTo).toBe(range.to);
		const step = motionStep(range);
		const moves = findMoves(found, lowerRight, step);
		// 20 seconds from minute 5, 15 and so on, and one more look to see it gone.
		expect(moves.map(({ from, to }) => [from, to])).toEqual(
			[5, 15, 25, 35, 45, 55].map((minute) => {
				const from = range.from + minute * MINUTE;
				return [from, from + 20_000];
			}),
		);
		expect(findMoves(found, upperLeft, step)).toEqual([]);
	});

	test("finds the same ones with fewer looks across a longer stretch", async () => {
		const range = { from: 8 * HOUR, to: 11 * HOUR };
		const moves = findMoves(
			(await search(MOVING_CHANNEL, range)).found,
			lowerRight,
			motionStep(range),
		);
		expect(moves).toHaveLength(18);
		for (const [i, { from }] of moves.entries()) {
			const start = range.from + (i * 10 + 5) * MINUTE;
			expect(from).toBeGreaterThanOrEqual(start);
			expect(from).toBeLessThan(start + 6000);
		}
	});

	test("skips what wasn't recorded", async () => {
		// Channel 2 records the first ten minutes of each hour, and its picture never rests.
		const { found, upTo } = await search(2, { from: 8 * HOUR, to: 9 * HOUR + 5 * MINUTE });
		expect(upTo).toBe(9 * HOUR + 5 * MINUTE);
		expect(found.length).toBeGreaterThan(100);
		for (const { ms } of found) expect(ms % HOUR).toBeLessThan(10 * MINUTE);
		expect(await search(2, { from: 8.5 * HOUR, to: 8.6 * HOUR })).toEqual({
			found: [],
			upTo: 8.6 * HOUR,
		});
	});

	test("stops the decoder and the connection when the viewer leaves", async () => {
		const leaving = new AbortController();
		const reading = search(1, { from: 0, to: 24 * HOUR }, leaving.signal);
		setTimeout(() => leaving.abort(), 300);
		await expect(reading).rejects.toThrow();
		await Bun.sleep(100);
		const connections = await new Promise((resolve) =>
			server.getConnections((_, count) => resolve(count)),
		);
		expect(connections).toBe(0);
		const running = Bun.spawnSync(["pgrep", "-P", String(process.pid), "ffmpeg"]);
		expect(running.stdout.toString()).toBe("");
	});

	test("says so when there is no ffmpeg", async () => {
		const path = process.env.PATH;
		process.env.PATH = "/nowhere";
		try {
			await expect(search(1, { from: 0, to: HOUR })).rejects.toThrow("ffmpeg");
		} finally {
			process.env.PATH = path;
		}
	});
});
