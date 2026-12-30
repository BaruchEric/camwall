import { describe, expect, test } from "bun:test";
import { type Pace, Shedder, type Standing, tilesToPlay } from "@/web/lib/shed";

const STEP_MS = 200;

/**
 * Feeds a shedder readings five times a second on a clock of its own. `run` goes on for some
 * seconds with readings made by `at` from the second on that clock, and answers how often the
 * shedder changed its mind. `sleep` moves the clock on with no readings.
 */
function readings(shedder: Shedder, wall = { wanted: 12, big: false }) {
	let ms = 0;
	return {
		run(seconds: number, at: (second: number) => Partial<Pace>, on = wall): number {
			let changes = 0;
			for (const until = ms + seconds * 1000; ms < until; ms += STEP_MS) {
				const second = ms / 1000;
				const pace = {
					lead: 6,
					end: second,
					bytes: ms,
					running: true,
					rate: 1,
					tracks: 12,
					moves: 0,
					...at(second),
				};
				if (shedder.take(pace, ms, on)) changes++;
			}
			return changes;
		},
		sleep(seconds: number): void {
			ms += seconds * 1000;
		},
	};
}

/**
 * A wall on a link that carries `capacity` pictures at the speed they play. The server sends
 * six seconds ahead and then only what plays. `run` plays on for some seconds, and answers how
 * long the wall stood still and each limit it was given, with the second it came at and the
 * lead at that moment.
 */
function linkTo(shedder: Shedder, wanted = 12) {
	let ms = 0;
	let lead = 0;
	let end = 0;
	let bytes = 0;
	let waits = false;
	const step = STEP_MS / 1000;
	return (seconds: number, capacity: number) => {
		let dry = 0;
		const log: { at: number; limit: number | null; lead: number }[] = [];
		for (const until = ms + seconds * 1000; ms < until; ms += STEP_MS) {
			const tracks = Math.min(wanted, shedder.limit ?? wanted);
			const can = capacity / tracks;
			const arrives = (lead < 6 ? Math.min(13, can) : Math.min(1, can)) * step;
			// A browser that ran out waits for a second and a half of video before it plays on.
			if (waits && lead + arrives >= 1.5) waits = false;
			const plays = waits ? 0 : Math.min(step, lead + arrives);
			if (plays < step * 0.99) {
				dry += step;
				waits = true;
			}
			lead = Math.min(6, lead + arrives - plays);
			end += arrives;
			bytes += arrives * tracks * 26_000;
			const pace = { lead, end, bytes, running: true, rate: 1, tracks, moves: 0 };
			if (shedder.take(pace, ms, { wanted, big: false })) {
				log.push({ at: ms / 1000, limit: shedder.limit, lead });
			}
		}
		return { dry, log };
	};
}

/** Half a second of footage arrives each second, and none is held ahead. */
const half = (second: number) => ({ lead: 0.2, end: second / 2 });

/** A shedder that has cut twelve pictures to three, and the readings that go on from there. */
function cutToThree() {
	const shedder = new Shedder();
	const wall = readings(shedder);
	wall.run(7, (second) => ({ lead: 0.2, end: second / 3 }));
	expect(shedder.limit).toBe(3);
	return { shedder, wall };
}

/** A wall of twelve that has kept up for twenty seconds, on a link that then changes. */
function keptWall() {
	const shedder = new Shedder();
	const run = linkTo(shedder);
	expect(run(20, 40).log).toEqual([]);
	return { shedder, run };
}

describe("a wall on a slow link", () => {
	test("is left alone while its video keeps up", () => {
		const shedder = new Shedder();
		expect(readings(shedder).run(120, () => ({ lead: 5.5 }))).toBe(0);
		expect(shedder.limit).toBeNull();
		expect(shedder.small).toBe(false);
	});

	test("plays fewer pictures once it has been short of video for six seconds", () => {
		const shedder = new Shedder();
		const wall = readings(shedder);
		// The first reading only notes the pictures, and the six seconds count from the second.
		expect(wall.run(6.2, half)).toBe(0);
		expect(shedder.limit).toBeNull();
		expect(wall.run(0.2, half)).toBe(1);
		// Half of twelve would only just play, so a tenth of them makes room for the lead.
		expect(shedder.limit).toBe(5);
	});

	test("is not taken in by a wall that stops, gathers a second or two and starts again", () => {
		const shedder = new Shedder();
		const wall = readings(shedder);
		// Half speed: the lead runs from nothing to two seconds and back, again and again.
		const stopStart = (second: number) => ({ lead: Math.abs((second % 4) - 2), end: second / 2 });
		// It first runs short after 1.2 seconds, and six seconds on it is judged.
		expect(wall.run(7.2, stopStart)).toBe(0);
		expect(wall.run(0.2, stopStart)).toBe(1);
		expect(shedder.limit).toBe(5);
	});

	test("leaves a wall alone that dipped once and plays on with a short lead", () => {
		const shedder = new Shedder();
		const wall = readings(shedder);
		wall.run(1, (second) => ({ lead: 0.5, end: second }));
		// Three seconds ahead from then on, and never the four that count as full.
		expect(wall.run(120, (second) => ({ lead: 3, end: second + 3 }))).toBe(0);
		expect(shedder.limit).toBeNull();
	});

	test("counts speed against the rate it plays at", () => {
		const fast = new Shedder();
		// Four seconds of footage a second is half of what 8x needs.
		readings(fast).run(7, (second) => ({ lead: 1, end: second * 4, rate: 8 }));
		expect(fast.limit).toBe(5);
		const slow = new Shedder();
		// A quarter of a second a second is all that quarter speed plays, and its lead is long.
		readings(slow).run(60, (second) => ({ lead: 1.5, end: second / 4, rate: 0.25 }));
		expect(slow.limit).toBeNull();
	});

	test("leaves a lead alone that is filling, if slowly", () => {
		const shedder = new Shedder();
		const filling = (second: number) => ({ lead: second * 0.05, end: second * 1.05 });
		expect(readings(shedder).run(19, filling)).toBe(0);
	});

	test("does not take footage that has run out for a slow link", () => {
		const shedder = new Shedder();
		expect(readings(shedder).run(30, () => ({ lead: 0, end: 100, bytes: 5000 }))).toBe(0);
		expect(shedder.limit).toBeNull();
	});

	test("starts its count again after a pause, a seek, other cameras, another speed or a sleep", () => {
		const shedder = new Shedder();
		const wall = readings(shedder);
		expect(wall.run(5, half)).toBe(0);
		wall.run(0.2, () => ({ running: false }));
		expect(wall.run(5, half)).toBe(0);
		expect(wall.run(5, (second) => ({ ...half(second), moves: 1 }))).toBe(0);
		const nine = (second: number) => ({ ...half(second), moves: 1, tracks: 9 });
		expect(wall.run(5, nine)).toBe(0);
		expect(wall.run(5, (second) => ({ ...nine(second), rate: 2 }))).toBe(0);
		// A tab in the background takes no readings, and the next is far from the last.
		wall.run(5, nine);
		wall.sleep(60);
		expect(wall.run(5, nine)).toBe(0);
		expect(shedder.limit).toBeNull();
		// Left alone for six seconds, the count ends.
		expect(wall.run(2, nine)).toBe(1);
	});

	test("drops the big stream before it drops a picture", () => {
		const shedder = new Shedder();
		const wall = readings(shedder);
		const four = (second: number) => ({ ...half(second), tracks: 4 });
		expect(wall.run(7, four, { wanted: 4, big: true })).toBe(1);
		expect(shedder.small).toBe(true);
		expect(shedder.limit).toBeNull();
		// Still short on the small stream, it is the pictures' turn.
		expect(wall.run(7, four, { wanted: 4, big: false })).toBe(1);
		expect(shedder.limit).toBe(1);
	});

	test("never drops the last picture, nor most of a wall on one reading", () => {
		const one = new Shedder();
		expect(readings(one).run(30, (second) => ({ lead: 0, end: second / 10, tracks: 1 }))).toBe(0);
		const stuck = new Shedder();
		// Bytes arrive and the footage does not move on. Whatever that is, it is one reading.
		readings(stuck).run(7, () => ({ lead: 0, end: 50 }));
		expect(stuck.limit).toBe(2);
	});

	test("lets pictures back in after ten good seconds, and a bigger share of them each time", () => {
		const { shedder, wall } = cutToThree();
		const limits: (number | null)[] = [];
		for (let i = 0; i < 9 && shedder.limit !== null; i++) {
			const tracks = shedder.limit;
			// The first reading after a change of cameras only notes the change.
			expect(wall.run(10.2, () => ({ tracks }))).toBe(0);
			expect(wall.run(0.2, () => ({ tracks }))).toBe(1);
			limits.push(shedder.limit);
		}
		// A quarter as many again, then half, then twice as many. Twelve failed, so the try before
		// it stops one short.
		expect(limits).toEqual([4, 6, 11, null]);
	});

	test("takes back the pictures it let in before the wall stops for them", () => {
		const { shedder, wall } = cutToThree();
		wall.run(10.4, () => ({ tracks: 3 }));
		expect(shedder.limit).toBe(4);
		// With four the lead runs down by a fifth of a second each second.
		const from = 17.4;
		const sagging = (second: number) => ({ tracks: 4, lead: 6 - (second - from) * 0.2 });
		// Three seconds are left after 15, and it has to stay so for one more.
		expect(wall.run(15.8, sagging)).toBe(0);
		expect(shedder.limit).toBe(4);
		expect(wall.run(0.6, sagging)).toBe(1);
		expect(shedder.limit).toBe(3);
		// The next try waits twice as long, and stops at four again.
		expect(wall.run(20.2, () => ({ tracks: 3 }))).toBe(0);
		expect(wall.run(0.2, () => ({ tracks: 3 }))).toBe(1);
		expect(shedder.limit).toBe(4);
	});

	test("lets no more in while the lead of the last ones runs down, even slowly", () => {
		const { shedder, wall } = cutToThree();
		wall.run(10.4, () => ({ tracks: 3 }));
		expect(shedder.limit).toBe(4);
		const from = 17.4;
		// Full for 33 seconds yet, and more than half a second lower at the end of each wait.
		expect(wall.run(33, (second) => ({ tracks: 4, lead: 6 - (second - from) * 0.06 }))).toBe(0);
		expect(shedder.limit).toBe(4);
	});

	test("gives a try ten seconds more when its lead sank a little in the first ten", () => {
		/** Four on trial, with a lead `sank` seconds lower than the six it had, so long into it. */
		const onTrial = (sank: (seconds: number) => number) => {
			const { shedder, wall } = cutToThree();
			wall.run(10.4, () => ({ tracks: 3 }));
			expect(shedder.limit).toBe(4);
			const from = 17.4;
			const lead = (second: number) => ({ tracks: 4, lead: 6 - sank(second - from) });
			return { shedder, run: (seconds: number) => wall.run(seconds, lead) };
		};
		// A third of a second lower after ten seconds, and no lower after that.
		const levels = onTrial((seconds) => Math.min(0.35, seconds * 0.035));
		expect(levels.run(20.2)).toBe(0);
		expect(levels.run(0.2)).toBe(1);
		expect(levels.shedder.limit).toBe(6);
		// As low after ten, and twice as far down after twenty. It goes on so while it is full.
		const drains = onTrial((seconds) => seconds * 0.035);
		expect(drains.run(20.4)).toBe(0);
		expect(drains.run(30)).toBe(0);
		expect(drains.shedder.limit).toBe(4);
	});

	test("judges a try in ten seconds when its lead only goes up and down a little", () => {
		const { shedder, wall } = cutToThree();
		wall.run(10.4, () => ({ tracks: 3 }));
		expect(shedder.limit).toBe(4);
		// Up and down by a fifth of a second. The ten seconds count from the second reading, and
		// begin with the lead at its highest and end with it at its lowest.
		const from = 17.6;
		const wave = (second: number) => ({
			tracks: 4,
			lead: 5.5 + 0.1 * Math.cos(((second - from) / 4) * 2 * Math.PI),
		});
		expect(wall.run(10.2, wave)).toBe(0);
		expect(wall.run(0.2, wave)).toBe(1);
		expect(shedder.limit).toBe(6);
	});

	test("tries one more now and then on a link that gets no better, and never stops for it", () => {
		const shedder = new Shedder();
		const run = linkTo(shedder);
		// The link carries 5.7 pictures of the twelve.
		expect(run(30, 5.7).log.map((entry) => entry.limit)).toEqual([5]);
		const { dry, log } = run(3600, 5.7);
		expect(dry).toBe(0);
		expect(log.length).toBeGreaterThan(40);
		expect(log.every((entry, i) => entry.limit === (i % 2 === 0 ? 6 : 5))).toBe(true);
		// From taking the sixth back to trying it again: longer after each failure, up to 40 seconds
		// and the few the lead takes to fill.
		const waits = log.flatMap((entry, i) => {
			const back = log[i - 1];
			return entry.limit === 6 && back ? [entry.at - back.at] : [];
		});
		expect(waits[0]).toBeLessThan(35);
		expect(waits.at(-1)).toBeGreaterThan(40);
		expect(Math.max(...waits)).toBeLessThan(55);
	});

	test("never stops on a link that carries almost one picture more than play", () => {
		// With the sixth in, the lead goes down so slowly that ten seconds hardly show it.
		const run = linkTo(new Shedder());
		run(30, 5.9);
		expect(run(3600, 5.9).dry).toBe(0);
	});

	test("plays every picture again once the link can carry them", () => {
		const shedder = new Shedder();
		const run = linkTo(shedder);
		run(30, 5.7);
		expect(shedder.limit).toBe(5);
		const after = run(200, 40);
		expect(shedder.limit).toBeNull();
		expect(after.dry).toBe(0);
		expect(run(600, 40).log).toEqual([]);
	});

	test("leaves a fast link alone from the first picture", () => {
		const { log, dry } = linkTo(new Shedder())(120, 40);
		expect(log).toEqual([]);
		expect(dry).toBeLessThan(1);
	});

	test("keeps a wall playing that only just keeps up", () => {
		// Twelve pictures on a link for twelve and a half.
		const { log, dry } = linkTo(new Shedder())(600, 12.5);
		expect(log).toEqual([]);
		expect(dry).toBeLessThan(1);
	});

	test("loses pictures before its lead runs out when a link that kept up gets slow", () => {
		const { run } = keptWall();
		// Three tenths of what twelve pictures need.
		const { dry, log } = run(12, 3.6);
		expect(dry).toBe(0);
		// Three tenths of twelve, less a tenth for the lead to grow.
		expect(log.map((entry) => entry.limit)).toEqual([Math.floor(12 * 0.3 * 0.9)]);
		expect(log[0]?.lead).toBeGreaterThan(1);
	});

	test("is left alone on a link a little too slow until a second of its lead is left", () => {
		const { run } = keptWall();
		// The lead goes down by a tenth of a second each second, from six.
		const { dry, log } = run(60, 10.8);
		expect(dry).toBe(0);
		expect(log.map((entry) => entry.limit)).toEqual([Math.floor(12 * 0.9 * 0.9)]);
		expect(log[0]?.lead).toBeGreaterThanOrEqual(0.7);
		expect(log[0]?.lead).toBeLessThanOrEqual(1);
	});

	test("does not take a break in the link for a slow one", () => {
		const { shedder, run } = keptWall();
		// Nothing for three seconds, and then video three times as fast as it plays.
		expect(run(3, 0).log).toEqual([]);
		expect(run(60, 40).log).toEqual([]);
		// A longer break leaves a second and a half, and the lead then fills slowly.
		expect(run(4.6, 0).log).toEqual([]);
		expect(run(60, 15)).toEqual({ dry: 0, log: [] });
		expect(shedder.limit).toBeNull();
	});

	test("has six seconds to fill its lead after a seek, however well it kept up before", () => {
		const shedder = new Shedder();
		const wall = readings(shedder);
		expect(wall.run(20, () => ({}))).toBe(0);
		const sought = (second: number) => ({ ...half(second), moves: 1 });
		expect(wall.run(6.2, sought)).toBe(0);
		expect(wall.run(0.2, sought)).toBe(1);
		expect(shedder.limit).toBe(5);
	});

	test("is still one that kept up after it lost pictures, but not after a later change", () => {
		/** How long a second fall lasts before it is judged, `after` seconds from the first drop. */
		const secondFall = (after: number) => {
			const shedder = new Shedder();
			const wall = readings(shedder);
			wall.run(10, () => ({}));
			// Half speed, with a second and a half of the lead left.
			expect(wall.run(2.8, (second) => ({ lead: 1.5, end: second / 2 }))).toBe(1);
			expect(shedder.limit).toBe(5);
			wall.run(after, () => ({ lead: 3 }));
			// The lead is full again for less time than it takes to count as kept up.
			const five = { tracks: 5, moves: 1 };
			expect(wall.run(2, () => ({ ...five, lead: 5 }))).toBe(0);
			let seconds = 0;
			while (shedder.limit === 5 && seconds < 20) {
				wall.run(0.2, (second) => ({ ...five, lead: 0.8, end: second / 2 }));
				seconds += 0.2;
			}
			expect(shedder.limit).toBe(2);
			return seconds;
		};
		// The tiles that went are the change the drop asked for.
		expect(secondFall(1)).toBeCloseTo(2.8, 5);
		// Three seconds on it is the viewer who changed the cameras.
		expect(secondFall(3)).toBeCloseTo(6.2, 5);
	});

	test("plays every picture within 45 seconds of the first try on a link that is fast again", () => {
		const { run } = keptWall();
		expect(run(12, 3.6).log.map((entry) => entry.limit)).toEqual([3]);
		const back = 32;
		const { dry, log } = run(120, 40);
		expect(dry).toBe(0);
		// One more, two more, five more. Twelve were too many before, so that try stops one short
		// of them, and the last one lets in the one that is left.
		expect(log.map((entry) => entry.limit)).toEqual([4, 6, 11, null]);
		// Each try comes ten seconds of full lead after the one before, plus the two readings that
		// note the change.
		const waits = log.map((entry, i) => entry.at - (log[i - 1]?.at ?? back));
		for (const wait of waits) {
			expect(wait).toBeGreaterThanOrEqual(9.99);
			expect(wait).toBeLessThan(10.6);
		}
		expect((log.at(-1)?.at ?? 0) - (log[0]?.at ?? 0)).toBeLessThan(45);
	});

	test("waits 20 and then 40 seconds after tries that fail, and judges each try in ten", () => {
		const { shedder, wall } = cutToThree();
		const three = () => ({ tracks: 3 });
		const four = () => ({ tracks: 4 });
		for (const wait of [10, 20, 40, 40, 40]) {
			expect(wall.run(wait + 0.2, three)).toBe(0);
			expect(wall.run(0.2, three)).toBe(1);
			expect(shedder.limit).toBe(4);
			if (wait === 10) expect(wall.run(0.2, four)).toBe(0);
			// The lead of the four sags, and the fourth goes again.
			expect(wall.run(2, () => ({ tracks: 4, lead: 2.5 }))).toBe(1);
			expect(shedder.limit).toBe(3);
		}
		expect(wall.run(40.4, three)).toBe(1);
		expect(shedder.limit).toBe(4);
		// This one holds, and shows it in ten seconds, not forty.
		expect(wall.run(10.2, four)).toBe(0);
		expect(wall.run(0.2, four)).toBe(1);
		expect(shedder.limit).toBe(6);
	});
});

describe("the tiles that play", () => {
	const tiles = [0, 1, 2, 3, 4, 5];
	const ten = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
	/** Ten minutes after the page opened. */
	const now = 600_000;
	const ago = (seconds: number) => now - seconds * 1000;
	const standing = (
		moved: Record<number, number>,
		played: Record<number, number> = {},
	): Standing => ({
		moved: (index) => moved[index] ?? 0,
		played: (index) => played[index] ?? 0,
	});
	const unseen = standing({});

	test("are all of them with no limit", () => {
		expect(tilesToPlay([], tiles, null, 3, unseen, now)).toBe(tiles);
		expect(tilesToPlay([0], tiles, 6, 3, unseen, now)).toBe(tiles);
	});

	test("are the ones at the top while nothing is known of any", () => {
		expect(tilesToPlay(tiles, tiles, 2, null, unseen, now)).toEqual([0, 1]);
	});

	test("are the ones where something moved last", () => {
		const moved = standing({ 1: ago(40), 4: ago(2), 5: ago(300) });
		expect(tilesToPlay(tiles, tiles, 2, null, moved, now)).toEqual([1, 4]);
		expect(tilesToPlay(tiles, tiles, 3, null, moved, now)).toEqual([1, 4, 5]);
		expect(tilesToPlay(tiles, tiles, 4, null, moved, now)).toEqual([0, 1, 4, 5]);
	});

	test("count movement within the same ten seconds as one, and keep the upper tile", () => {
		const busy = standing({ 0: ago(7), 1: ago(1), 2: ago(4), 3: ago(2), 4: ago(12), 5: ago(0) });
		expect(tilesToPlay(tiles, tiles, 3, null, busy, now)).toEqual([0, 1, 2]);
	});

	test("always include the selected one", () => {
		const moved = standing({ 1: ago(40), 4: ago(2) });
		expect(tilesToPlay(tiles, tiles, 2, 5, moved, now)).toEqual([4, 5]);
		expect(tilesToPlay([4], tiles, 1, 5, moved, now)).toEqual([5]);
	});

	test("go on playing, whatever moved on a tile that waits", () => {
		expect(tilesToPlay([2, 3], tiles, 2, null, standing({ 0: ago(1) }), now)).toEqual([2, 3]);
	});

	test("take back first the ones that waited longest", () => {
		const waited = standing(
			{ 0: ago(5), 1: ago(5) },
			{ 0: ago(1), 1: ago(1), 2: ago(100), 3: ago(500), 4: ago(300) },
		);
		expect(tilesToPlay([0, 1], tiles, 4, null, waited, now)).toEqual([0, 1, 3, 5]);
	});

	test("give the places of quiet tiles to waiting ones when more may play", () => {
		// Ten tiles, four of them playing, and something moves on tile 1 only.
		const looked = standing({ 1: ago(3) }, { 0: ago(1), 1: ago(1), 2: ago(1), 3: ago(1) });
		// One more may play. A quarter of the five, one tile, gives its place too: the quiet one
		// furthest down. The two that come in are the first that never played.
		expect(tilesToPlay([0, 1, 2, 3], ten, 5, null, looked, now)).toEqual([0, 1, 2, 4, 5]);
		// Tile 3 has just played, so it is the last to come back.
		const later = standing(
			{ 1: ago(3) },
			{ 0: ago(1), 1: ago(1), 2: ago(1), 3: ago(40), 4: ago(1), 5: ago(1) },
		);
		expect(tilesToPlay([0, 1, 2, 4], ten, 5, null, later, now)).toEqual([0, 1, 2, 6, 7]);
	});

	test("keep a tile where something moved in the last minute, and the selected one", () => {
		const played = { 0: ago(1), 1: ago(1), 2: ago(1), 3: ago(1) };
		const busy = standing({ 0: ago(50), 1: ago(3), 2: ago(20), 3: ago(9) }, played);
		expect(tilesToPlay([0, 1, 2, 3], ten, 5, null, busy, now)).toEqual([0, 1, 2, 3, 4]);
		// Nothing has moved on tile 3 for two minutes, but it is the one selected.
		const one = standing({ 0: ago(50), 1: ago(3), 2: ago(20), 3: ago(120) }, played);
		expect(tilesToPlay([0, 1, 2, 3], ten, 5, 3, one, now)).toEqual([0, 1, 2, 3, 4]);
		expect(tilesToPlay([0, 1, 2, 3], ten, 5, null, one, now)).toEqual([0, 1, 2, 4, 5]);
	});

	test("give the place of a tile that left the page to one that waits", () => {
		expect(tilesToPlay([0, 1, 2], [1, 2, 3, 4], 3, null, unseen, now)).toEqual([1, 2, 3]);
	});
});
