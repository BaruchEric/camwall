import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo, Server } from "node:net";
import { join } from "node:path";
import { ClipFrames, NothingRecorded, readClip, readClips } from "@/server/clip";
import { startFakeRecorder } from "@/server/dvr/fake";
import type { VideoFrame } from "@/server/dvr/protocol";
import { buildZip, crc32 } from "@/server/zip";

const head = [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x2a, 0, 0, 0, 1, 0x68, 0xee];
const frame = (ms: number, key: boolean): VideoFrame => ({
	channel: 1,
	ms,
	width: 640,
	height: 352,
	key,
	data: key ? Buffer.from([...head, 0, 0, 0, 1, 0x65, 1]) : Buffer.from([0, 0, 0, 1, 0x41, 1]),
});

describe("the frames of a clip", () => {
	test("start at the last key frame before the mark", () => {
		const frames = new ClipFrames(2500);
		for (let ms = 0; ms < 4000; ms += 500) frames.add(frame(ms, ms % 1000 === 0));
		// 2000 to 4000: the key frame at 2000 is the last one at or before 2500.
		expect(frames.build(4000).ms).toBe(2000);
	});

	test("close up a gap, and wait for a key frame after a jump", () => {
		const frames = new ClipFrames(0);
		frames.add(frame(0, true));
		frames.add(frame(100, false));
		frames.jump();
		frames.add(frame(60_000, false));
		frames.add(frame(60_100, true));
		frames.add(frame(60_200, false));
		// 100, then a stand-in for the gap, then 100 and 100.
		expect(frames.build(60_300).ms).toBe(367);
	});

	test("are nothing if they all came before the mark", () => {
		const frames = new ClipFrames(5000);
		frames.add(frame(4000, true));
		expect(() => frames.build(null)).toThrow(NothingRecorded);
	});
});

describe("reading a clip", () => {
	let server: Server;

	beforeAll(async () => {
		server = await startFakeRecorder(join(import.meta.dir, "../demo"));
	});

	afterAll(() => {
		server.close();
	});

	const source = (signal: AbortSignal) => ({
		address: {
			host: "127.0.0.1",
			port: (server.address() as AddressInfo).port,
			user: "admin",
			password: "",
		},
		channel: 1,
		quality: "main" as const,
		day: "2026-11-06",
		from: 0,
		to: 240_000,
		signal,
	});

	test("stops when the viewer leaves", async () => {
		const leaving = new AbortController();
		const reading = readClip(source(leaving.signal));
		setTimeout(() => leaving.abort(), 200);
		const started = Date.now();
		await expect(reading).rejects.toThrow("The viewer left");
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test("reads multiple channels in one pass and skips a silent channel", async () => {
		const address = {
			host: "127.0.0.1",
			port: (server.address() as AddressInfo).port,
			user: "admin",
			password: "",
		};
		// Channel 1 records all hour; channel 2 records only the first ten minutes of each hour.
		const [both] = await readClips({
			recorders: [{ address, channels: [1, 2] }],
			quality: "sub",
			day: "2026-11-06",
			from: 3_660_500,
			to: 3_664_500,
			signal: new AbortController().signal,
		});
		expect(both?.has(1)).toBe(true);
		expect(both?.has(2)).toBe(true);
		expect(both?.get(1)?.ms ?? 0).toBeGreaterThanOrEqual(3900);
		expect(both?.get(2)?.ms ?? 0).toBeGreaterThanOrEqual(3900);

		// At 01:11:40 to 01:11:44 channel 2 is in a gap while channel 1 is recording.
		const [partial] = await readClips({
			recorders: [{ address, channels: [1, 2] }],
			quality: "sub",
			day: "2026-11-06",
			from: 4_300_000,
			to: 4_304_000,
			signal: new AbortController().signal,
		});
		expect(partial?.has(1)).toBe(true);
		expect(partial?.has(2)).toBe(false);
	});
});

describe("zipping clips", () => {
	test("computes standard CRC-32 across chunks", () => {
		expect(crc32([Buffer.from("12345"), Buffer.from("6789")])).toBe(0xcbf43926);
	});

	test("packs entries cleanly and deduplicates colliding names", () => {
		const a = Buffer.from("alpha-mp4");
		const b = Buffer.from("beta-mp4-data");
		const archive = Buffer.concat(
			buildZip(
				[
					{ name: "Gate_2026-11-06_10-05-00.mp4", parts: [a] },
					{ name: "Gate_2026-11-06_10-05-00.mp4", parts: [b] },
				],
				{ day: "2026-11-06", ms: 36_300_000 },
			),
		);
		// Local file header magic at start, EOCD magic at end with 2 entries.
		expect(archive.readUInt32LE(0)).toBe(0x04034b50);
		const eocd = archive.length - 22;
		expect(archive.readUInt32LE(eocd)).toBe(0x06054b50);
		expect(archive.readUInt16LE(eocd + 10)).toBe(2);
		expect(archive.includes("Gate_2026-11-06_10-05-00.mp4")).toBe(true);
		expect(archive.includes("Gate_2026-11-06_10-05-00-2.mp4")).toBe(true);
		expect(archive.includes(a)).toBe(true);
		expect(archive.includes(b)).toBe(true);
	});
});
