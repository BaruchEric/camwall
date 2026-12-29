import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo, Server } from "node:net";
import { join } from "node:path";
import { ClipFrames, NothingRecorded, readClip } from "@/server/clip";
import { startFakeRecorder } from "@/server/dvr/fake";
import type { VideoFrame } from "@/server/dvr/protocol";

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
});
