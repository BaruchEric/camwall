import { describe, expect, test } from "bun:test";
import { fragment, initSegment } from "@/server/fmp4";
import { ReplayCommand } from "@/shared/schema";
import {
	addFrame,
	dropFramesBefore,
	fragmentStart,
	frameAt,
	rateText,
	stepRate,
	trimPoint,
} from "@/web/lib/frames";

const SPS = [0x67, 0x64, 0x00, 0x2a, 0xad];
const PPS = [0x68, 0xee, 0x3c, 0xb0];
const IDR = [0x65, 0xb8, 0x00, 0x11];
const key = Buffer.from([0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS, 0, 0, 1, ...IDR]);

const picture = (dts: number) => fragment({ sequence: 1, dts, duration: 67, key: true, data: key });

describe("fragmentStart", () => {
	test("reads the time of day the server stamped on a picture", () => {
		expect(fragmentStart(picture(0))).toBe(0);
		expect(fragmentStart(picture(36_005_067))).toBe(36_005_067);
		expect(fragmentStart(picture(86_399_999))).toBe(86_399_999);
	});

	test("finds no picture in the stream's header", () => {
		const header = initSegment({
			sps: Buffer.from(SPS),
			pps: Buffer.from(PPS),
			width: 1920,
			height: 1080,
		});
		expect(fragmentStart(header)).toBeNull();
	});

	test("gives up on a message cut short, and on noise", () => {
		const whole = picture(1000);
		expect(fragmentStart(whole.subarray(0, 40))).toBeNull();
		expect(fragmentStart(new Uint8Array(0))).toBeNull();
		expect(fragmentStart(new Uint8Array([0, 0, 0, 0, 1, 2, 3, 4, 5]))).toBeNull();
	});

	test("reads the short form of the time too", () => {
		const data = new Uint8Array(picture(5000));
		const at = Buffer.from(data).indexOf("tfdt") + 4;
		// Version 0: four bytes of time straight after the flags.
		data.set([0, 0, 0, 0, 0, 0, 0x13, 0x88], at);
		expect(fragmentStart(data)).toBe(5000);
	});
});

describe("the list of pictures", () => {
	test("says which picture is on show at a moment", () => {
		const frames = [1000, 1067, 1133, 1200];
		expect(frameAt(frames, 999)).toBe(-1);
		expect(frameAt(frames, 1000)).toBe(0);
		expect(frameAt(frames, 1066.9)).toBe(0);
		expect(frameAt(frames, 1067)).toBe(1);
		expect(frameAt(frames, 5000)).toBe(3);
		expect(frameAt([], 5000)).toBe(-1);
	});

	test("keeps its order when a picture arrives late or twice", () => {
		const frames: number[] = [];
		for (const ms of [1000, 1133, 1067, 1133, 1200, 900]) addFrame(frames, ms);
		expect(frames).toEqual([900, 1000, 1067, 1133, 1200]);
	});

	test("forgets what came before a moment", () => {
		const frames = [1000, 1067, 1133, 1200];
		dropFramesBefore(frames, 1100);
		expect(frames).toEqual([1133, 1200]);
		dropFramesBefore(frames, 9000);
		expect(frames).toEqual([]);
	});
});

describe("trimPoint", () => {
	test("leaves the video alone until twice what it keeps has been played", () => {
		expect(trimPoint([[100, 150]], 150, 30)).toBeNull();
		expect(trimPoint([[100, 160]], 160, 30)).toBeNull();
		expect(trimPoint([], 160, 30)).toBeNull();
	});

	test("then keeps that many seconds behind the playhead", () => {
		expect(trimPoint([[100, 170]], 165, 30)).toBe(135);
	});

	test("counts video, so a recording that ended long ago stays in reach", () => {
		// Twenty seconds before a gap of an hour, then five seconds after it.
		const ranges: [number, number][] = [
			[1000, 1020],
			[4600, 4610],
		];
		expect(trimPoint(ranges, 4605, 30)).toBeNull();
		// Once more than a minute is held, the oldest goes first, across the gap if need be.
		expect(
			trimPoint(
				[
					[1000, 1020],
					[4600, 4660],
				],
				4650,
				30,
			),
		).toBe(4620);
	});

	test("ignores what is still ahead of the playhead", () => {
		expect(trimPoint([[100, 400]], 150, 30)).toBeNull();
	});
});

describe("speeds", () => {
	test("step down into slow motion and stop at either end", () => {
		expect(stepRate(1, -1)).toBe(0.5);
		expect(stepRate(0.5, -1)).toBe(0.25);
		expect(stepRate(0.25, -1)).toBe(0.25);
		expect(stepRate(4, 1)).toBe(8);
		expect(stepRate(8, 1)).toBe(8);
	});

	test("read as fractions below one", () => {
		expect(rateText(0.25)).toBe("¼x");
		expect(rateText(0.5)).toBe("½x");
		expect(rateText(2)).toBe("2x");
	});

	test("the server takes slow motion and nothing in between", () => {
		expect(ReplayCommand.safeParse({ type: "rate", value: 0.25 }).success).toBe(true);
		expect(ReplayCommand.safeParse({ type: "rate", value: 0.75 }).success).toBe(false);
	});
});
