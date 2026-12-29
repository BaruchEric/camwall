import {
	DvrConnection,
	dateId,
	moveReplay,
	openReplay,
	type RecorderAddress,
	type ReplayTarget,
	readChannelSpans,
} from "@/server/dvr/client";
import { Code, parseStatus, parseVideo, REPLAY, type VideoFrame } from "@/server/dvr/protocol";
import { log } from "@/server/log";
import { nextRecorded, STUCK_PULLS } from "@/server/replay";
import { closeLook, MOTION_BYTES, MOTION_CELLS, MOTION_COLS, MOTION_ROWS } from "@/shared/motion";
import type { DayRange, Span } from "@/shared/schema";

/**
 * Faster than eight times normal, the recorder sends key frames only, which is all a search
 * needs. At 16 times it sends every one, and at 64 about one in six. The times it gives them
 * are the same ones they have at normal speed.
 */
const EVERY_KEY_FRAME = 16_000;
const SOME_KEY_FRAMES = 64_000;
/** Pulls out at once. Each is up to a second of footage here, and more than this gains nothing. */
const MAX_OWED = 60;
/** Key frames waiting for the decoder. Past this the recorder waits too. */
const MAX_WAITING = 40;
const SILENT_MS = 8000;
/** A stretch with nothing recorded is worth a jump when it is longer than this. */
const JUMP_MS = 60_000;
/** Pictures further apart than this are not compared, because the light has moved on by then. */
const COMPARE_MS = 60_000;
/** How often a search reports, found something or not. */
const REPORT_MS = 500;

const CELL_PX = 5;
const WIDTH = MOTION_COLS * CELL_PX;
const HEIGHT = MOTION_ROWS * CELL_PX;
const PICTURE_BYTES = WIDTH * HEIGHT;
/** Levels of grey, out of 255, that a point has to change by. */
const CHANGED = 20;
/** Points in a square that have to change, out of 25. */
const CHANGED_POINTS = 6;

/** When something moved, and in which squares of the picture. */
export type Movement = { ms: number; cells: Uint8Array };
/** What a search has found since it last said, and how far it has read. */
export type MotionReport = { upTo: number; movements: Movement[] };

export type MotionSource = DayRange & {
	address: RecorderAddress;
	channel: number;
	day: string;
	/** Aborts when whoever asked has gone. */
	signal: AbortSignal;
};

/**
 * The squares that differ between two grey pictures, or null if none do. A camera that adjusts
 * its exposure shifts every point at once, so the shift most points share is taken off first.
 */
export function changedCells(before: Uint8Array, after: Uint8Array): Uint8Array | null {
	const shifts = new Uint32Array(511);
	for (let i = 0; i < PICTURE_BYTES; i++) {
		const at = (after[i] ?? 0) - (before[i] ?? 0) + 255;
		shifts[at] = (shifts[at] ?? 0) + 1;
	}
	let shared = -255;
	for (let seen = 0, at = 0; at < shifts.length; at++) {
		seen += shifts[at] ?? 0;
		if (seen * 2 >= PICTURE_BYTES) {
			shared = at - 255;
			break;
		}
	}
	const points = new Uint8Array(MOTION_CELLS);
	for (let y = 0, i = 0; y < HEIGHT; y++) {
		const row = Math.floor(y / CELL_PX) * MOTION_COLS;
		for (let x = 0; x < WIDTH; x++, i++) {
			const change = (after[i] ?? 0) - (before[i] ?? 0) - shared;
			if (change <= CHANGED && change >= -CHANGED) continue;
			const cell = row + Math.floor(x / CELL_PX);
			points[cell] = (points[cell] ?? 0) + 1;
		}
	}
	const cells = new Uint8Array(MOTION_BYTES);
	let any = false;
	for (const [cell, count] of points.entries()) {
		if (count < CHANGED_POINTS) continue;
		cells[cell >> 3] = (cells[cell >> 3] ?? 0) | (1 << (cell & 7));
		any = true;
	}
	return any ? cells : null;
}

/** ffmpeg, turning key frames into small grey pictures. It gets nothing but its own pipes. */
function startDecoder() {
	const ffmpeg = Bun.which("ffmpeg", { PATH: process.env.PATH ?? "" });
	if (!ffmpeg) throw new Error("Finding movement needs ffmpeg on the machine that runs Camwall");
	return Bun.spawn(
		[
			ffmpeg,
			...["-loglevel", "error", "-protocol_whitelist", "pipe"],
			...["-threads", "1", "-flags", "low_delay"],
			...["-f", "h264", "-i", "pipe:0"],
			...["-vf", `scale=${WIDTH}:${HEIGHT}:flags=area,format=gray`],
			...["-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"],
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "ignore" },
	);
}

/** Reads part of a day at the recorder's fast speed, and reports what moved as it goes. */
export async function* readMotion(source: MotionSource): AsyncGenerator<MotionReport> {
	const { address, channel, day, from, to, signal } = source;
	const spans = (await readChannelSpans(address, day, [channel])).get(channel) ?? [];
	const first = nextRecorded(spans, from);
	if (first === null || first >= to) {
		yield { upTo: to, movements: [] };
		return;
	}
	signal.throwIfAborted();
	const decoder = startDecoder();
	const stop = new AbortController();
	const stopped = AbortSignal.any([signal, stop.signal]);
	let connection: DvrConnection | null = null;
	/** When each picture the decoder still owes was taken. They come out in the order they went in. */
	const owed: number[] = [];
	let upTo = from;
	let movements: Movement[] = [];

	const feed = async (open: DvrConnection) => {
		const id = await dateId(open, day);
		const target: ReplayTarget = { id, channels: [channel], quality: "sub" };
		await openReplay(open, target, first);
		const rate = closeLook(source) ? EVERY_KEY_FRAME : SOME_KEY_FRAMES;
		for await (const frame of keyFrames(open, target, { spans, from: first, to, rate, stopped })) {
			owed.push(frame.ms);
			decoder.stdin.write(frame.data);
			await decoder.stdin.flush();
		}
		await decoder.stdin.end();
	};

	const compare = async () => {
		let before: { ms: number; picture: Uint8Array } | null = null;
		for await (const picture of pictures(decoder.stdout)) {
			const ms = owed.shift();
			if (ms === undefined) throw new Error("The decoder returned more pictures than it was given");
			if (before && ms - before.ms <= COMPARE_MS) {
				const cells = changedCells(before.picture, picture);
				if (cells) movements.push({ ms, cells });
			}
			before = { ms, picture };
			upTo = ms;
		}
	};

	try {
		connection = await DvrConnection.open(address);
		let working = true;
		const work = Promise.all([feed(connection), compare()]).finally(() => {
			working = false;
		});
		// Awaited below. This only keeps a failure between two reports from counting as unhandled.
		work.catch(() => undefined);
		while (working) {
			await Promise.race([work, Bun.sleep(REPORT_MS)]);
			signal.throwIfAborted();
			const report = { upTo: working ? upTo : to, movements };
			movements = [];
			yield report;
		}
		if (owed.length > 0) {
			// Each lost picture puts the times after it one step early, and there is no telling where.
			log.warn("motion search lost pictures", { lost: owed.length });
			throw new Error(
				"Some of the footage could not be read, so these times may be a little early",
			);
		}
	} finally {
		stop.abort();
		decoder.kill("SIGKILL");
		connection?.close();
	}
}

/** Cuts the decoder's output into pictures. */
async function* pictures(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	let picture = new Uint8Array(PICTURE_BYTES);
	let filled = 0;
	for await (const chunk of stream) {
		for (let at = 0; at < chunk.length; ) {
			const part = chunk.subarray(at, at + PICTURE_BYTES - filled);
			picture.set(part, filled);
			filled += part.length;
			at += part.length;
			if (filled < PICTURE_BYTES) continue;
			yield picture;
			picture = new Uint8Array(PICTURE_BYTES);
			filled = 0;
		}
	}
}

/** The key frames from `from` to `to`, as fast as the recorder and whoever reads them can go. */
async function* keyFrames(
	connection: DvrConnection,
	target: ReplayTarget,
	{
		spans,
		from,
		to,
		rate,
		stopped,
	}: DayRange & { spans: readonly Span[]; rate: number; stopped: AbortSignal },
): AsyncGenerator<VideoFrame> {
	let waiting: VideoFrame[] = [];
	let owed = 0;
	let stuck = 0;
	let clock = from;
	let lost: string | null = null;
	let heardAt = Date.now();
	let wake: () => void = () => undefined;

	connection.onClose = (reason) => {
		lost = reason;
		wake();
	};
	stopped.addEventListener("abort", () => wake(), { once: true });

	const listen = (message: Parameters<DvrConnection["onPush"]>[0]) => {
		heardAt = Date.now();
		if (message.type === REPLAY && message.code === Code.pull) {
			owed--;
			const { ms } = parseStatus(message.body);
			stuck = ms === clock ? stuck + 1 : 0;
			clock = ms;
			wake();
			return;
		}
		const frame = parseVideo(message);
		if (!frame?.key || frame.channel !== target.channels[0] || frame.ms >= to) return;
		waiting.push(frame);
		wake();
	};
	const move = async (ms: number) => {
		// Until the recorder confirms the move, frames are still from the last spot.
		connection.onPush = () => undefined;
		await moveReplay(connection, target, ms, rate);
		clock = ms;
		owed = 0;
		stuck = 0;
		heardAt = Date.now();
		connection.onPush = listen;
	};

	await move(from);
	while (true) {
		stopped.throwIfAborted();
		if (lost !== null) throw new Error(lost);
		const ready = waiting;
		waiting = [];
		yield* ready;
		if (waiting.length > 0) continue;
		// Near the present the clock stops, and past the end there is nothing more to want.
		if (clock >= to || stuck >= STUCK_PULLS) return;
		const next = nextRecorded(spans, clock);
		if (next === null || next >= to) return;
		if (next - clock > JUMP_MS) {
			await move(next);
			continue;
		}
		if (owed > 0 && Date.now() - heardAt > SILENT_MS)
			throw new Error("The recorder stopped answering");
		while (owed < MAX_OWED && waiting.length < MAX_WAITING) {
			connection.send(REPLAY, Code.pull);
			owed++;
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, SILENT_MS);
			wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
	}
}
