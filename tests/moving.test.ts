import { describe, expect, test } from "bun:test";
import { MOTION_PICTURE_BYTES, MOTION_WIDTH } from "@/shared/motion";
import { Moving } from "@/web/lib/moving";

const grey = (level = 90): Uint8Array => new Uint8Array(MOTION_PICTURE_BYTES).fill(level);

/** Paints one of the 32 by 18 squares another grey. */
function paint(picture: Uint8Array, column: number, row: number, level = 220): Uint8Array {
	const next = picture.slice();
	for (let y = row * 5; y < row * 5 + 5; y++) {
		for (let x = column * 5; x < column * 5 + 5; x++) next[y * MOTION_WIDTH + x] = level;
	}
	return next;
}

/** A box two squares wide and three high, with its top left on a square. */
function box(picture: Uint8Array, column: number, row: number): Uint8Array {
	let next = picture;
	for (let y = 0; y < 3; y++) for (let x = 0; x < 2; x++) next = paint(next, column + x, row + y);
	return next;
}

/** Looks at tile 0 once a second, with the picture `at` makes for each second, from `from` on. */
function watch(moving: Moving, from: number, seconds: number, at: (second: number) => Uint8Array) {
	for (let second = from; second < from + seconds; second++) {
		moving.look(0, at(second), 1000 + second, second * 1000);
	}
}

describe("movement on a tile", () => {
	test("is none on a picture that stands still", () => {
		const moving = new Moving();
		watch(moving, 0, 30, () => grey());
		expect(moving.moved(0)).toBe(0);
		expect(moving.moved(7)).toBe(0);
	});

	test("is timed by the last look that something crossed the picture in", () => {
		const moving = new Moving();
		watch(moving, 0, 6, () => grey());
		// A box that is three columns on each second leaves six squares and enters six.
		watch(moving, 6, 10, (second) => box(grey(), second * 3, 9));
		expect(moving.moved(0)).toBe(15_000);
		watch(moving, 16, 30, () => grey());
		// The look after the last shows the box gone, and nothing after that.
		expect(moving.moved(0)).toBe(16_000);
	});

	test("takes a square or two for grain, not for movement", () => {
		const moving = new Moving();
		watch(moving, 0, 6, () => grey());
		// One square that is somewhere else each second: two change between looks.
		watch(moving, 6, 20, (second) => paint(grey(), second, 3));
		expect(moving.moved(0)).toBe(0);
	});

	test("learns from its first looks which squares never rest", () => {
		const moving = new Moving();
		// A clock six squares wide changes every second, from the first look on.
		const clock = (second: number) => {
			let next = grey();
			for (let x = 24; x < 30; x++) next = paint(next, x, 0, second % 2 ? 220 : 20);
			return next;
		};
		watch(moving, 0, 40, clock);
		expect(moving.moved(0)).toBe(0);
		// Something else on the same picture still counts.
		watch(moving, 40, 2, (second) => box(clock(second), 10 + second * 3, 10));
		expect(moving.moved(0)).toBe(41_000);
	});

	test("stops counting squares that go on changing", () => {
		const moving = new Moving();
		watch(moving, 0, 6, () => grey());
		// A fan starts after the first looks: the same six squares, on and off.
		const fan = (second: number) => (second % 2 ? box(grey(), 4, 4) : grey());
		watch(moving, 6, 60, fan);
		const last = moving.moved(0);
		expect(last).toBeGreaterThan(0);
		expect(last).toBeLessThan(12_000);
	});

	test("does not take a seek, a picture that stands or a tile that waited for movement", () => {
		const moving = new Moving();
		watch(moving, 0, 6, () => grey());
		const other = box(box(grey(40), 3, 3), 9, 9);
		// Footage from a minute on is another scene.
		moving.look(0, other, 1066, 6000);
		expect(moving.moved(0)).toBe(0);
		// A wall that stalls shows the same moment at the next look.
		moving.look(0, box(other, 14, 12), 1066, 7000);
		expect(moving.moved(0)).toBe(0);
		// A tile that waited ten seconds comes back to whatever happened meanwhile.
		moving.look(0, grey(), 1077, 17_000);
		expect(moving.moved(0)).toBe(0);
		// From there on it counts again.
		moving.look(0, box(grey(), 3, 3), 1078, 18_000);
		expect(moving.moved(0)).toBe(18_000);
	});

	test("says when a tile last played", () => {
		const moving = new Moving();
		expect(moving.played(0)).toBe(0);
		watch(moving, 5, 3, () => grey());
		expect(moving.played(0)).toBe(7000);
	});
});
