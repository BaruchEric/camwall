import { describe, expect, test } from "bun:test";
import { clipState, lengthText, markClip } from "@/web/lib/clip";
import { fileName } from "@/web/lib/snapshot";
import { momentNow } from "@/web/lib/timeline";

const day = "2026-11-06";
const at = (ms: number, on = day) => ({ day: on, ms });

describe("marking a clip", () => {
	test("takes the two ends in either order", () => {
		const marks = { day, from: 1000, to: 5000 };
		expect(markClip(markClip(null, "from", at(1000)), "to", at(5000))).toEqual(marks);
		expect(markClip(markClip(null, "to", at(5000)), "from", at(1000))).toEqual(marks);
	});

	test("drops an end that the new mark has passed", () => {
		const marks = { day, from: 1000, to: 5000 };
		expect(markClip(marks, "from", at(6000))).toEqual({ day, from: 6000, to: null });
		expect(markClip(marks, "to", at(500))).toEqual({ day, from: null, to: 500 });
	});

	test("starts over on another day", () => {
		const marks = { day, from: 1000, to: null };
		expect(markClip(marks, "to", at(5000, "2026-11-07"))).toEqual({
			day: "2026-11-07",
			from: null,
			to: 5000,
		});
	});

	test("says what is missing, and when it is too long", () => {
		expect(clipState({ day, from: 1000, to: null })).toMatchObject({ ready: false });
		expect(clipState({ day, from: 0, to: 90_000 })).toEqual({
			ready: true,
			from: 0,
			to: 90_000,
			text: "00:00:00 to 00:01:30, 1 min 30 s",
		});
		const long = clipState({ day, from: 0, to: 301_000 });
		expect(long.ready).toBe(false);
		expect(long.text).toContain("5 min at most");
	});

	test("reads lengths plainly", () => {
		expect(lengthText(12_400)).toBe("12 s");
		expect(lengthText(120_000)).toBe("2 min");
	});
});

describe("file names", () => {
	test("carry the camera and the time of the footage", () => {
		expect(fileName("Front door #2", at(36_303_000))).toBe("Front-door-2_2026-11-06_10-05-03");
	});

	test("use this device's clock for a live picture", () => {
		expect(momentNow(new Date(2026, 0, 2, 3, 4, 5, 678))).toEqual({
			day: "2026-01-02",
			ms: 11_045_000,
		});
	});
});
