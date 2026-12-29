import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo, Server } from "node:net";
import { join } from "node:path";
import {
	mergeSpans,
	minutesToSpans,
	readChannelSpans,
	readDays,
	readSpans,
	testRecorder,
} from "@/server/dvr/client";
import { framesOf, startFakeRecorder } from "@/server/dvr/fake";
import {
	encode,
	loginAccepted,
	loginBody,
	MessageReader,
	parseMonths,
	parseStatus,
	parseVideo,
	REPLAY,
	usedSlots,
	words,
} from "@/server/dvr/protocol";
import {
	MAX_OWED,
	nextRecorded,
	ReplayMux,
	type ReplayOutput,
	type ReplayRequest,
	ReplaySession,
} from "@/server/replay";
import { type Camera, channelOf, linkCameras, type Recorder, RecorderId } from "@/shared/schema";
import { fragmentStart } from "@/web/lib/frames";

const clips = join(import.meta.dir, "../demo");

describe("wire format", () => {
	test("a message survives being split across reads", () => {
		const wire = Buffer.concat([encode(4, 0x83), encode(4, 0x80, words(7))]);
		const reader = new MessageReader();
		expect(reader.push(wire.subarray(0, 11))).toHaveLength(1);
		const [message] = reader.push(wire.subarray(11));
		expect(message?.code).toBe(0x80);
		expect(message?.body.readUInt32BE(0)).toBe(7);
	});

	test("anything else on the socket is refused", () => {
		expect(() => new MessageReader().push(Buffer.from("HTTP/1.1 200 OK"))).toThrow();
	});

	test("the login matches what the vendor's client sends for admin with no password", () => {
		expect(loginBody("admin", "").toString("hex")).toBe(
			"0100000500000002c888d0000000000500000000" + "52364d2e02",
		);
	});

	test("a login reply says yes with a zero first word", () => {
		expect(loginAccepted(words(0, 1))).toBe(true);
		expect(loginAccepted(words(1, 1))).toBe(false);
	});

	test("months list the days that hold footage, by day of the month", () => {
		const entry = Buffer.concat([words(2026, 11), Buffer.alloc(128)]);
		entry.writeUInt32BE(1, 8 + 6 * 4);
		entry.writeUInt32BE(1, 8 + 30 * 4);
		expect(parseMonths(entry)).toEqual(["2026-11-06", "2026-11-30"]);
	});

	test("a slot counts if either recording kind has it, and bit 0 is slot 0", () => {
		const table = Buffer.alloc(512);
		table.writeBigUInt64BE(0b101n, 8 * 2);
		table.writeBigUInt64BE(0b1000n, 256 + 8 * 2);
		expect(usedSlots(table, 3, 60)).toEqual([0, 2, 3]);
		expect(usedSlots(table, 2, 60)).toEqual([]);
	});

	test("the status clock and date", () => {
		expect(parseStatus(words(0xf010605b, 20261106, 36240000, 1000, 0))).toEqual({
			date: 20261106,
			ms: 36240000,
		});
	});

	test("a video frame gives its channel, time, size and key flag", () => {
		const body = Buffer.alloc(20);
		body.writeUInt32BE(36240000, 0);
		body.writeUInt16BE(1920, 4);
		body.writeUInt16BE(1080, 6);
		body[8] = 1;
		const frame = parseVideo({ type: REPLAY, code: 0x65, body });
		expect(frame).toMatchObject({ channel: 6, ms: 36240000, width: 1920, height: 1080, key: true });
		expect(frame?.data).toHaveLength(4);
		expect(parseVideo({ type: REPLAY, code: 0x83, body })).toBeNull();
	});
});

describe("spans", () => {
	test("join minutes that touch", () => {
		expect(minutesToSpans([0, 1, 2, 10])).toEqual([
			[0, 180_000],
			[600_000, 660_000],
		]);
	});

	test("from several channels merge into one timeline", () => {
		expect(
			mergeSpans([
				[600_000, 660_000],
				[0, 120_000],
				[60_000, 180_000],
				[660_000, 720_000],
			]),
		).toEqual([
			[0, 180_000],
			[600_000, 720_000],
		]);
		expect(mergeSpans([])).toEqual([]);
	});

	test("playback stays put inside a span and jumps across a gap", () => {
		const spans: [number, number][] = [
			[1000, 2000],
			[5000, 6000],
		];
		expect(nextRecorded(spans, 1500)).toBe(1500);
		expect(nextRecorded(spans, 3000)).toBe(5000);
		expect(nextRecorded(spans, 6000)).toBeNull();
	});
});

describe("linking cameras to a recorder", () => {
	const recorder: Recorder = {
		id: RecorderId.parse("store"),
		name: "Store",
		host: "10.0.0.5",
		port: 8780,
		user: "admin",
		password: "",
	};
	const camera = (main: string) => ({ main }) as Camera;

	test("reads a channel number from common RTSP paths", () => {
		expect(channelOf("rtsp://h:554/mainStream7")).toBe(7);
		expect(channelOf("rtsp://h/ch07/")).toBe(7);
		expect(channelOf("rtsp://h/live?channel=12")).toBe(12);
		expect(channelOf("rtsp://h/live")).toBeNull();
		expect(channelOf("rtsp://h/stream99")).toBeNull();
	});

	test("links only this host's cameras, and leaves a chosen channel alone", () => {
		const replay = { recorder: recorder.id, channel: 9 };
		const linked = linkCameras(
			[
				{ ...camera("rtsp://10.0.0.5/mainStream3"), replay: null },
				{ ...camera("rtsp://10.0.0.6/mainStream3"), replay: null },
				{ ...camera("rtsp://10.0.0.5/mainStream4"), replay },
			],
			recorder,
		);
		expect(linked.map((c) => c.replay?.channel ?? null)).toEqual([3, null, 9]);
	});
});

describe("against a fake recorder", () => {
	let server: Server;
	let address: { host: string; port: number; user: string; password: string };

	beforeAll(async () => {
		server = await startFakeRecorder(clips);
		const { port } = server.address() as AddressInfo;
		address = { host: "127.0.0.1", port, user: "admin", password: "" };
	});

	afterAll(() => {
		server.close();
	});

	const today = () => {
		const now = new Date();
		const pad = (n: number) => String(n).padStart(2, "0");
		return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	};

	test("a login works, and a closed port says so", async () => {
		await testRecorder(address);
		await expect(testRecorder({ ...address, port: 1 })).rejects.toThrow();
	});

	test("the calendar ends today", async () => {
		const days = await readDays(address);
		expect(days).toHaveLength(4);
		expect(days.at(-1)).toBe(today());
	});

	test("a motion channel has one span an hour", async () => {
		const spans = await readSpans(address, today(), 2);
		expect(spans).toHaveLength(24);
		expect(spans[1]).toEqual([3_600_000, 4_200_000]);
	});

	test("one connection reads several channels' spans", async () => {
		const spans = await readChannelSpans(address, today(), [1, 2]);
		expect(spans.get(1)).toEqual([[0, 86_400_000]]);
		expect(spans.get(2)).toHaveLength(24);
	});

	function collect() {
		const events: string[] = [];
		const sent: Uint8Array[] = [];
		const tracks: number[] = [];
		const out: ReplayOutput = {
			event: (event) => events.push(event.type === "mse" ? `mse ${event.track}` : event.type),
			bytes: (track, data) => {
				tracks.push(track);
				sent.push(data);
			},
			queued: () => 0,
			close: () => undefined,
		};
		return { events, sent, tracks, out };
	}

	const request = (channel: number, ms: number): ReplayRequest => ({
		address,
		channels: [{ channel, tracks: [0] }],
		quality: "sub",
		day: today(),
		ms,
	});

	const until = async (done: () => boolean) => {
		for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(10);
		expect(done()).toBe(true);
	};

	test("a replay opens with the codec, then an init segment, then fragments", async () => {
		const { events, sent, out } = collect();
		const session = new ReplaySession(request(1, 3_600_000), out);
		await session.start();
		await until(() => sent.length > 5);
		session.stop();
		expect(events[0]).toBe("mse 0");
		expect(Buffer.from(sent[0] ?? []).toString("latin1", 4, 8)).toBe("ftyp");
		expect(Buffer.from(sent[1] ?? []).toString("latin1", 4, 8)).toBe("moof");
	});

	test("it stops pulling once the viewer has enough, and resumes when the playhead moves", async () => {
		const { sent, out } = collect();
		const session = new ReplaySession(request(1, 3_600_000), out);
		await session.start();
		await until(() => sent.length > 80);
		await Bun.sleep(150);
		const held = sent.length;
		await Bun.sleep(150);
		expect(sent.length).toBe(held);
		session.handle({ type: "at", ms: 3_660_000 });
		await until(() => sent.length > held);
		session.stop();
	});

	test("a seek is announced before the frames from the new spot", async () => {
		const { events, out } = collect();
		const session = new ReplaySession(request(1, 0), out);
		await session.start();
		await until(() => events.includes("mse 0"));
		session.handle({ type: "seek", ms: 7_200_000 });
		await until(() => events.includes("seeked"));
		session.stop();
	});

	test("a channel that went quiet jumps to its next recording", async () => {
		const { sent, out } = collect();
		const session = new ReplaySession(request(2, 590_000), out);
		await session.start();
		const newest = () => {
			const tfdt = Buffer.from(sent.at(-1) ?? []);
			const at = tfdt.indexOf("tfdt", 0, "latin1");
			return at < 0 ? 0 : tfdt.readUInt32BE(at + 12);
		};
		session.handle({ type: "at", ms: 600_000 });
		await until(() => newest() >= 3_600_000);
		session.stop();
	});

	test("the last picture before a gap is sent before the jump", async () => {
		const { sent, out } = collect();
		const session = new ReplaySession(request(2, 598_000), out);
		await session.start();
		const starts = () =>
			sent.flatMap((data) => {
				const start = fragmentStart(data);
				return start === null ? [] : [start];
			});
		session.handle({ type: "at", ms: 600_000 });
		await until(() => starts().some((start) => start >= 3_600_000));
		session.stop();
		// The recorder made 15 pictures a second up to 0:10:00, so the last starts 67 ms before.
		const before = starts().filter((start) => start < 3_600_000);
		expect(before.at(-1)).toBe(599_933);
		expect(before).toHaveLength(30);
	});

	test("several channels play on one clock, each on its own track", async () => {
		const { events, sent, tracks, out } = collect();
		const session = new ReplaySession(
			{
				address,
				channels: [
					{ channel: 1, tracks: [0] },
					{ channel: 3, tracks: [1, 2] },
				],
				quality: "sub",
				day: today(),
				ms: 3_600_000,
			},
			out,
		);
		await session.start();
		await until(() => new Set(tracks).size === 3 && sent.length > 30);
		session.stop();
		expect(events.filter((e) => e.startsWith("mse")).toSorted()).toEqual([
			"mse 0",
			"mse 1",
			"mse 2",
		]);
		const decodeTime = (data: Uint8Array) => {
			const box = Buffer.from(data);
			const at = box.indexOf("tfdt", 0, "latin1");
			return at < 0 ? null : box.readUInt32BE(at + 12);
		};
		const firstOn = (track: number) =>
			sent.map(decodeTime).find((time, i) => tracks[i] === track && time !== null);
		expect(firstOn(0)).toBe(firstOn(1));
		expect(firstOn(1)).toBe(firstOn(2));
	});

	test("cameras change without a new connection, and the ones kept never restart", async () => {
		const { events, sent, tracks, out } = collect();
		const session = new ReplaySession(request(1, 3_600_000), out);
		await session.start();
		await until(() => sent.length > 20);
		const decodeTime = (data: Uint8Array) => {
			const box = Buffer.from(data);
			const at = box.indexOf("tfdt", 0, "latin1");
			return at < 0 ? null : box.readUInt32BE(at + 12);
		};
		const timesOf = (track: number) =>
			sent
				.flatMap((data, i) => (tracks[i] === track ? [decodeTime(data)] : []))
				.filter((t) => t !== null);
		const before = timesOf(0).length;
		session.setChannels(
			[
				{ channel: 1, tracks: [0] },
				{ channel: 3, tracks: [1] },
			],
			3_601_000,
		);
		session.handle({ type: "at", ms: 3_601_000 });
		await until(() => timesOf(1).length > 10 && timesOf(0).length > before + 10);
		session.stop();
		expect(events.filter((e) => e === "mse 0")).toHaveLength(1);
		expect(events).toContain("mse 1");
		const kept = timesOf(0);
		expect(kept.every((time, i) => i === 0 || time > (kept[i - 1] ?? 0))).toBe(true);
		const joined = timesOf(1)[0] ?? 0;
		expect(joined).toBeGreaterThanOrEqual(3_601_000);
		expect(joined).toBeLessThan(3_603_000);
	});

	test("a seek between key frames gets one picture in four up to the next key frame", async () => {
		const { sent, out } = collect();
		const session = new ReplaySession(request(1, 3_600_400), out);
		await session.start();
		await until(() => sent.length > 12);
		session.stop();
		const starts = sent.flatMap((data) => fragmentStart(data) ?? []);
		expect(starts.slice(0, 7)).toEqual([
			3_600_000, 3_600_267, 3_600_533, 3_600_800, 3_601_000, 3_601_067, 3_601_133,
		]);
	});

	test("a seek waits behind few pulls on a recorder that has fallen behind", async () => {
		// Five milliseconds a pull is 200 a second, a quarter of what a session would send.
		const slow = await startFakeRecorder(clips, 0, { pullMs: 5 });
		const { port } = slow.address() as AddressInfo;
		const { events, out } = collect();
		const session = new ReplaySession(
			{ ...request(1, 3_600_000), address: { ...address, port } },
			out,
		);
		try {
			await session.start();
			await Bun.sleep(1000);
			const asked = performance.now();
			session.handle({ type: "seek", ms: 7_200_000 });
			await until(() => events.includes("seeked"));
			// 48 pulls are a quarter of a second here. Unbounded, a second's pile took three.
			expect(performance.now() - asked).toBeLessThan(1200);
			expect(MAX_OWED).toBeLessThanOrEqual(60);
		} finally {
			session.stop();
			slow.close();
		}
	});

	test("pulls a recorder never answers do not stop the asking for good", async () => {
		// Half the answers missing fills the 48 it may owe within 96 pulls, a second and a half
		// of footage. More than that can only come once those are written off.
		const lossy = await startFakeRecorder(clips, 0, { answerEvery: 2 });
		const { port } = lossy.address() as AddressInfo;
		const { events, sent, out } = collect();
		const session = new ReplaySession(
			{ ...request(1, 3_600_000), address: { ...address, port } },
			out,
		);
		try {
			await session.start();
			for (let i = 0; i < 600 && sent.length <= 36; i++) await Bun.sleep(10);
			expect(sent.length).toBeGreaterThan(36);
			expect(events).not.toContain("error");
		} finally {
			session.stop();
			lossy.close();
		}
	});

	test("a recorder that goes silent ends the replay with an error, not a wait without end", async () => {
		const hung = await startFakeRecorder(clips, 0, { muteAfter: 40 });
		const { port } = hung.address() as AddressInfo;
		const { events, out } = collect();
		const session = new ReplaySession(
			{ ...request(1, 3_600_000), address: { ...address, port } },
			out,
		);
		try {
			await session.start();
			await Bun.sleep(6000);
			expect(events).not.toContain("error");
			for (let i = 0; i < 400 && !events.includes("error"); i++) await Bun.sleep(10);
			expect(events).toContain("error");
			expect(events).not.toContain("end");
		} finally {
			session.stop();
			hung.close();
		}
	});

	test("the last recording of a day ends the replay", async () => {
		const { events, out } = collect();
		const session = new ReplaySession(request(2, 83_395_000), out);
		await session.start();
		session.handle({ type: "at", ms: 83_400_000 });
		await until(() => events.includes("end"));
		session.stop();
	});
});

describe("two recorders behind one viewer", () => {
	let first: Server;
	let second: Server;
	const addressOf = (server: Server) => ({
		host: "127.0.0.1",
		port: (server.address() as AddressInfo).port,
		user: "admin",
		password: "",
	});

	beforeAll(async () => {
		first = await startFakeRecorder(clips);
		second = await startFakeRecorder(clips);
	});

	afterAll(() => {
		first.close();
		second.close();
	});

	const today = () => {
		const now = new Date();
		const pad = (n: number) => String(n).padStart(2, "0");
		return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	};

	function watch() {
		const events: string[] = [];
		const tracks = new Set<number>();
		const out: ReplayOutput = {
			event: (event) => events.push(event.type),
			bytes: (track) => tracks.add(track),
			queued: () => 0,
			close: () => undefined,
		};
		return { events, tracks, out };
	}

	test("a seek is done once both recorders have moved, and said once", async () => {
		const { events, tracks, out } = watch();
		const mux = new ReplayMux(
			[
				{ address: addressOf(first), channels: [{ channel: 1, tracks: [0] }] },
				{ address: addressOf(second), channels: [{ channel: 4, tracks: [1] }] },
			],
			{ quality: "sub", day: today(), ms: 0 },
			out,
		);
		await mux.start();
		for (let i = 0; i < 300 && tracks.size < 2; i++) await Bun.sleep(10);
		expect([...tracks].toSorted()).toEqual([0, 1]);
		mux.handle({ type: "seek", ms: 7_200_000 });
		for (let i = 0; i < 300 && !events.includes("seeked"); i++) await Bun.sleep(10);
		await Bun.sleep(100);
		mux.stop();
		expect(events.filter((e) => e === "seeked")).toHaveLength(1);
	});

	test("a camera on another recorder joins, and one no longer shown goes", async () => {
		const { tracks, out } = watch();
		const mux = new ReplayMux(
			[{ address: addressOf(first), channels: [{ channel: 1, tracks: [0] }] }],
			{ quality: "sub", day: today(), ms: 3_600_000 },
			out,
		);
		await mux.start();
		for (let i = 0; i < 300 && !tracks.has(0); i++) await Bun.sleep(10);
		mux.retarget([
			{ address: addressOf(first), channels: [{ channel: 1, tracks: [0] }] },
			{ address: addressOf(second), channels: [{ channel: 4, tracks: [1] }] },
		]);
		for (let i = 0; i < 300 && !tracks.has(1); i++) await Bun.sleep(10);
		expect(tracks.has(1)).toBe(true);
		mux.retarget([{ address: addressOf(second), channels: [{ channel: 4, tracks: [1] }] }]);
		await Bun.sleep(100);
		tracks.clear();
		mux.handle({ type: "at", ms: 3_700_000 });
		await Bun.sleep(300);
		mux.stop();
		expect([...tracks]).toEqual([1]);
	});
});

describe("the demo clips", () => {
	test("are cut into pictures, starting on a key frame", async () => {
		const clip = await Bun.file(join(clips, "clip-sub.h264")).arrayBuffer();
		const frames = framesOf(Buffer.from(clip));
		expect(frames.length).toBeGreaterThan(30);
		expect(frames[0]?.key).toBe(true);
	});
});
