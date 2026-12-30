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
import { framesOf, hourRestart, keyOffset, startFakeRecorder } from "@/server/dvr/fake";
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
	FLIGHT_MS,
	InFlight,
	LATE_MS,
	MAX_OWED,
	MIN_FLIGHT_BYTES,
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
			room: () => Number.POSITIVE_INFINITY,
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
		const session = new ReplaySession(request(1, 3_630_000), out);
		await session.start();
		await until(() => sent.length > 80);
		await Bun.sleep(150);
		const held = sent.length;
		await Bun.sleep(150);
		expect(sent.length).toBe(held);
		session.handle({ type: "at", ms: 3_690_000 });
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
		// The key frame before 0:09:58, one picture in four up to the next, and all 23 from there.
		expect(before[0]).toBe(597_467);
		expect(before).toHaveLength(27);
	});

	test("a viewer still before a gap is sent the six seconds after it", async () => {
		// Unstaggered, the channel's first picture of the hour comes on the last of a tick's
		// pulls, with nothing after it to say how long it lasts.
		const plain = await startFakeRecorder(clips, 0, { stagger: false });
		const { port } = plain.address() as AddressInfo;
		const { sent, out } = collect();
		const session = new ReplaySession(
			{ ...request(2, 598_000), address: { ...address, port } },
			out,
		);
		try {
			await session.start();
			session.handle({ type: "at", ms: 600_000 });
			const starts = () => sent.flatMap((data) => fragmentStart(data) ?? []);
			await until(() => starts().some((start) => start >= 3_606_000));
			expect(starts().find((start) => start >= 3_600_000)).toBe(3_601_001);
			await Bun.sleep(150);
			expect(starts().at(-1)).toBeLessThan(3_607_000);
		} finally {
			session.stop();
			plain.close();
		}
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
				ms: 3_660_000,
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
		// Each channel starts on its own key frame, the last one at or before the moment asked for.
		expect(firstOn(0)).toBe(3_659_733);
		expect(firstOn(1)).toBe(3_659_200);
		expect(firstOn(2)).toBe(firstOn(1));
	});

	test("cameras change without a new connection, and the ones kept never restart", async () => {
		const { events, sent, tracks, out } = collect();
		const session = new ReplaySession(request(1, 3_660_000), out);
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
			3_661_000,
		);
		session.handle({ type: "at", ms: 3_661_000 });
		await until(() => timesOf(1).length > 10 && timesOf(0).length > before + 10);
		session.stop();
		expect(events.filter((e) => e === "mse 0")).toHaveLength(1);
		expect(events).toContain("mse 1");
		// The recorder stamps the second fetch a millisecond later, and a picture the viewer has
		// must not go out again under its new time.
		const kept = timesOf(0);
		expect(kept.every((time, i) => i === 0 || time - (kept[i - 1] ?? 0) > 60)).toBe(true);
		// The camera that joins starts on its key frame before the playhead.
		const joined = timesOf(1)[0] ?? 0;
		expect(joined).toBeGreaterThan(3_660_000);
		expect(joined).toBeLessThanOrEqual(3_661_001);
	});

	/** The times of the pictures a track was sent, in the order they went out. */
	const timesOn = (
		track: number,
		{ sent, tracks }: Pick<ReturnType<typeof collect>, "sent" | "tracks">,
	) => sent.flatMap((data, i) => (tracks[i] === track ? (fragmentStart(data) ?? []) : []));

	/**
	 * Every picture a recorder makes from `from` up to the last of `times`, stamped as in its first
	 * fetch. A second fetch stamps them a millisecond later, so times that match these also show
	 * that the recorder was never moved.
	 */
	const everyPicture = (from: number, times: readonly number[]) => {
		const all: number[] = [];
		for (let i = Math.round((from * 15) / 1000); ; i++) {
			const ms = Math.round((i * 1000) / 15);
			if (ms > (times.at(-1) ?? 0)) return all;
			all.push(ms);
		}
	};

	/** After the thin pictures of the first second, each channel sends all of its own. */
	const WHOLE_FROM = 3_661_000;

	test("cameras that only leave cost the ones that stay no picture and no wait", async () => {
		const { events, sent, tracks, out } = collect();
		const both = [
			{ channel: 1, tracks: [0] },
			{ channel: 3, tracks: [1] },
		];
		const session = new ReplaySession({ ...request(1, 3_660_000), channels: both }, out);
		const times = (track: number) => timesOn(track, { sent, tracks });
		await session.start();
		await until(() => (times(0).at(-1) ?? 0) > 3_662_000 && times(1).length > 0);
		const before = times(0).length;
		const left = times(1).length;
		session.setChannels(both.slice(0, 1), 3_661_000);
		session.handle({ type: "at", ms: 3_664_000 });
		await until(() => (times(0).at(-1) ?? 0) > 3_669_000);
		session.stop();
		const stayed = times(0).filter((time) => time >= WHOLE_FROM);
		expect(times(0).length).toBeGreaterThan(before);
		expect(stayed).toEqual(everyPicture(WHOLE_FROM, stayed));
		expect(times(1)).toHaveLength(left);
		expect(events.toSorted()).toEqual(["mse 0", "mse 1"]);
	});

	test("a camera that joins ahead starts on a key frame, and the ones kept never wait", async () => {
		const { events, sent, tracks, out } = collect();
		const session = new ReplaySession(request(1, 3_660_000), out);
		const times = (track: number) => timesOn(track, { sent, tracks });
		await session.start();
		await until(() => (times(0).at(-1) ?? 0) > 3_662_000);
		const newest = times(0).at(-1) ?? 0;
		const at = sent.length;
		session.setChannels(
			[
				{ channel: 1, tracks: [0] },
				{ channel: 3, tracks: [1] },
			],
			3_661_000,
			true,
		);
		session.handle({ type: "at", ms: 3_664_000 });
		await until(() => (times(0).at(-1) ?? 0) > 3_669_000 && times(1).length > 10);
		session.stop();
		const kept = times(0).filter((time) => time >= WHOLE_FROM);
		expect(kept).toEqual(everyPicture(WHOLE_FROM, kept));
		// The codec is said once for each, then the new track gets its init segment and pictures.
		expect(events).toEqual(["mse 0", "mse 1"]);
		const joined = sent
			.filter((_, i) => i >= at && tracks[i] === 1)
			.map((data) => Buffer.from(data));
		expect(joined[0]?.toString("latin1", 4, 8)).toBe("ftyp");
		const first = joined[1] ?? Buffer.alloc(0);
		// The flags of a fragment's one picture come 24 bytes after the name of the box they are in.
		expect(first.readUInt32BE(first.indexOf("trun", 0, "latin1") + 24)).toBe(0x02000000);
		const start = times(1)[0] ?? 0;
		expect(start).toBeGreaterThan(newest);
		expect(times(1)).toEqual(everyPicture(start, times(1)));
	});

	test("a seek between key frames gets one picture in four up to the next key frame", async () => {
		const { sent, out } = collect();
		const session = new ReplaySession(request(1, 3_660_400), out);
		await session.start();
		await until(() => sent.length > 12);
		session.stop();
		const starts = sent.flatMap((data) => fragmentStart(data) ?? []);
		// Channel 1 has a key frame 267 ms before each whole second.
		expect(starts.slice(0, 7)).toEqual([
			3_659_733, 3_660_000, 3_660_267, 3_660_533, 3_660_733, 3_660_800, 3_660_867,
		]);
	});

	test("the same picture comes back a millisecond later on the next fetch", async () => {
		const { events, sent, out } = collect();
		const session = new ReplaySession(request(1, 3_660_000), out);
		await session.start();
		await until(() => sent.length > 12);
		const first = sent.flatMap((data) => fragmentStart(data) ?? []);
		sent.length = 0;
		session.handle({ type: "seek", ms: 3_660_000 });
		await until(() => events.includes("seeked") && sent.length > 12);
		session.stop();
		const second = sent.flatMap((data) => fragmentStart(data) ?? []);
		expect(first.slice(0, 3)).toEqual([3_659_733, 3_660_000, 3_660_267]);
		expect(second.slice(0, 3)).toEqual([3_659_734, 3_660_001, 3_660_268]);
	});

	test("about a second of footage is missing as each hour begins", async () => {
		const { events, sent, out } = collect();
		const session = new ReplaySession(request(1, 3_599_000), out);
		await session.start();
		session.handle({ type: "at", ms: 3_600_000 });
		const starts = () => sent.flatMap((data) => fragmentStart(data) ?? []);
		await until(() => starts().some((start) => start >= 3_602_000));
		session.stop();
		const before = starts().filter((start) => start < 3_600_000);
		const after = starts().filter((start) => start >= 3_600_000);
		// Channel 1 comes back on its first key frame 8 pictures or more into the hour.
		expect(before.at(-1)).toBe(3_599_933);
		expect(after[0]).toBe(3_600_733);
		expect(after[1]).toBe(3_600_800);
		// Under two seconds of nothing is a break in one recording, not the end of it.
		expect(events).not.toContain("end");
		expect(events.filter((event) => event.startsWith("mse"))).toHaveLength(1);
	});

	test("each channel's recording starts again on one of its own key frames", () => {
		expect(hourRestart(0)).toBe(15);
		for (let channel = 1; channel <= 32; channel++) {
			const offset = keyOffset(channel, true);
			const restart = hourRestart(offset);
			expect((restart + offset) % 15).toBe(0);
			expect(restart).toBeGreaterThanOrEqual(8);
			expect(restart).toBeLessThan(23);
			expect(keyOffset(channel, false)).toBe(0);
		}
		// The two channels whose recordings begin part way through an hour begin on a key frame.
		expect(keyOffset(12, true)).toBe(0);
		expect(keyOffset(32, true)).toBe(0);
		expect(new Set([1, 2, 3, 4].map((channel) => keyOffset(channel, true))).size).toBe(4);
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

	test("a recorder is asked for no more video than the viewer has room for", async () => {
		// Two milliseconds a pull for each of eight cameras is about as fast as the footage ran,
		// a twelfth of what a session would ask, so 48 pulls stay owed: 0.8 s of footage, and
		// 570 KB of it in HD, on its way whatever the viewer's room.
		const slow = await startFakeRecorder(clips, 0, { pullMs: 2 });
		const { port } = slow.address() as AddressInfo;
		const most = 200_000;
		let sent = 0;
		let got = 0;
		const out: ReplayOutput = {
			event: () => undefined,
			bytes: (_track, data) => {
				sent += data.length;
			},
			room: () => Math.max(0, most - (sent - got)),
			close: () => undefined,
		};
		const session = new ReplaySession(
			{
				address: { ...address, port },
				channels: [1, 3, 4, 5, 6, 7, 8, 9].map((channel, track) => ({ channel, tracks: [track] })),
				quality: "main",
				day: today(),
				ms: 3_660_000,
			},
			out,
		);
		try {
			await session.start();
			// The first pulls go out before one is answered, with nothing to size them by.
			await Bun.sleep(1000);
			got = sent;
			const from = sent;
			await Bun.sleep(1200);
			expect(sent - from).toBeGreaterThan(most / 2);
			// Over by a moment's pictures at most, one of them a key frame.
			expect(sent - from).toBeLessThan(most + 150_000);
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
			{ ...request(1, 3_660_000), address: { ...address, port } },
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

describe("video on its way to a viewer", () => {
	test("leaves room for the least, less what was sent and not reported", () => {
		const flight = new InFlight();
		flight.got(0, 0, 0);
		expect(flight.room).toBe(MIN_FLIGHT_BYTES);
		flight.sent(50_000, 1);
		flight.sent(10_000, 2);
		expect(flight.room).toBe(MIN_FLIGHT_BYTES - 60_000);
		flight.got(40_000, 0, 10);
		expect(flight.room).toBe(MIN_FLIGHT_BYTES - 20_000);
		flight.sent(MIN_FLIGHT_BYTES, 11);
		expect(flight.room).toBe(0);
	});

	test("starts from nothing when a seek is answered", () => {
		const flight = new InFlight();
		flight.got(0, 0, 0);
		flight.sent(MIN_FLIGHT_BYTES, 1);
		flight.answered();
		expect(flight.room).toBe(MIN_FLIGHT_BYTES);
	});

	test("a report sent before the viewer heard of the answer counts for nothing", () => {
		const flight = new InFlight();
		flight.got(0, 0, 0);
		flight.sent(900_000, 1);
		flight.answered();
		flight.sent(50_000, 2);
		flight.got(40_000, 0, 20);
		expect(flight.room).toBe(MIN_FLIGHT_BYTES - 50_000);
		flight.got(30_000, 1, 70);
		expect(flight.room).toBe(MIN_FLIGHT_BYTES - 20_000);
	});

	/**
	 * A server that sends at `rate` bytes a second for three seconds, every 10 ms, to a viewer
	 * whose reports of it come back `tripMs` later, 50 ms apart.
	 */
	function steady(rate: number, tripMs: number): InFlight {
		const flight = new InFlight();
		flight.got(0, 0, 0);
		const each = rate / 100;
		for (let now = 10; now <= 3000; now += 10) {
			flight.sent(each, now);
			if (now % 50 === 0 && now > tripMs) flight.got(((now - tripMs) / 10) * each, 0, now);
		}
		return flight;
	}

	test("a viewer that takes video in fast is allowed more on its way", () => {
		// What a fixed limit would cost: a wall in HD on a fast link could not keep up.
		const flight = steady(8_000_000, 10);
		expect(flight.room).toBeGreaterThan((8_000_000 * FLIGHT_MS) / 1000 - 100_000);
	});

	test("a slow viewer is held to the least", () => {
		expect(steady(200_000, 10).room).toBeLessThanOrEqual(MIN_FLIGHT_BYTES);
	});

	test("a link with a long way round still has room, for what is on that way", () => {
		// Half a second there and back holds a megabyte at this rate before a report can say so.
		const flight = steady(2_000_000, 500);
		expect(flight.room).toBeGreaterThan((2_000_000 * FLIGHT_MS) / 1000 - 150_000);
		expect(flight.room).toBeLessThan((2_000_000 * FLIGHT_MS) / 1000 + 150_000);
	});

	test("the rate outlasts a seek, on the same link", () => {
		const flight = steady(8_000_000, 10);
		flight.answered();
		expect(flight.room).toBeGreaterThan(MIN_FLIGHT_BYTES * 4);
	});

	test("normal play after a burst leaves the rate where the burst put it", () => {
		// One camera's footage is a twentieth of what the link took in the burst. The reports
		// stay prompt, so they say how little was sent, not how little the link carries. A step
		// back that fetches video again starts with the room the burst earned.
		const flight = steady(8_000_000, 10);
		let sent = 8_000_000 * 3;
		for (let now = 3010; now <= 6000; now += 10) {
			flight.sent(4_000, now);
			sent += 4_000;
			if (now % 50 === 0) flight.got(sent - 4_000, 0, now);
		}
		expect(flight.room).toBeGreaterThan((8_000_000 * FLIGHT_MS) / 1000 - 100_000);
	});

	test("the rate comes down once video waits on the link", () => {
		// The link drops to 500 KB a second while the server goes on sending as before. The
		// reports now come long after the video they report was sent.
		const flight = steady(8_000_000, 10);
		let got = 8_000_000 * 3 - 80_000;
		for (let now = 3010; now <= 4500; now += 10) {
			flight.sent(80_000, now);
			got += 5_000;
			if (now % 50 === 0) flight.got(got, 0, now);
		}
		expect(flight.room).toBe(0);
		// The answer to a seek empties the count. What is allowed next is by the slower rate.
		flight.answered();
		flight.got(0, 1, 4510);
		expect(flight.room).toBeLessThan((500_000 * (FLIGHT_MS + LATE_MS)) / 1000);
		expect(flight.room).toBeGreaterThanOrEqual(MIN_FLIGHT_BYTES);
	});

	test("video sent before the reports began does not pass for a short way round", () => {
		// Half a second there and back. Two megabytes leave before the viewer's first word, and
		// its reports of them come in as newer video goes out. Taken for reports of the newer
		// video, they would put the round trip at 40 ms and leave no room on a link this far.
		const flight = new InFlight();
		const early = 2_000_000;
		flight.sent(early, 0);
		flight.got(0, 0, 250);
		flight.got(early * 0.5, 0, 600);
		flight.got(early * 0.95, 0, 700);
		flight.sent(20_000, 701);
		flight.got(early * 0.98, 0, 740);
		flight.got(early, 0, 760);
		const each = 20_000;
		for (let now = 810; now <= 3800; now += 10) {
			flight.sent(each, now);
			if (now % 50 === 0 && now > 1300) {
				flight.got(early + 20_000 + ((now - 1300) / 10) * each, 0, now);
			}
		}
		expect(flight.room).toBeGreaterThan((2_000_000 * FLIGHT_MS) / 1000 - 150_000);
	});

	test("is without limit until the viewer reports", () => {
		const flight = new InFlight();
		flight.sent(5_000_000, 0);
		expect(flight.room).toBe(Number.POSITIVE_INFINITY);
		flight.got(0, 0, 100);
		expect(flight.room).toBe(0);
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
			room: () => Number.POSITIVE_INFINITY,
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
