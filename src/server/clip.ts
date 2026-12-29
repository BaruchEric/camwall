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
import {
	clipFile,
	findParameterSets,
	type Sample,
	type StreamInfo,
	samplePayload,
} from "@/server/fmp4";
import {
	FALLBACK_FRAME_MS,
	MAX_FRAME_MS,
	nextRecorded,
	PULLS,
	QUIET_MS,
	STUCK_PULLS,
	TICK_MS,
} from "@/server/replay";
import type { Quality, Span } from "@/shared/schema";

/** A picture only decodes from a key frame, so reading starts early enough to find one. */
const LEAD_IN_MS = 5000;
/** Pulls sent and not yet answered. Two seconds of footage keeps a slow recorder from drowning. */
const MAX_OWED = 120;
const SILENT_MS = 8000;
const MAX_BYTES = 256 * 1024 * 1024;

export class NothingRecorded extends Error {
	constructor() {
		super("Nothing was recorded between those times");
	}
}

export type Clip = { parts: Buffer<ArrayBuffer>[]; ms: number };

type Held = { ms: number; key: boolean; payload: Buffer<ArrayBuffer> };

/** Keeps the frames of one clip, from the last key frame at or before `from`. */
export class ClipFrames {
	#from: number;
	#info: StreamInfo | null = null;
	#held: Held[] = [];
	#settling = true;
	bytes = 0;

	constructor(from: number) {
		this.#from = from;
	}

	add(frame: VideoFrame): void {
		if (this.#settling && !frame.key) return;
		const last = this.#held.at(-1);
		if (last && frame.ms <= last.ms) return;
		// Nothing from inside the clip yet, so this key frame is a closer place to start.
		if (frame.key && (last === undefined || last.ms < this.#from)) {
			const sets = findParameterSets(frame.data);
			if (!sets) return;
			this.#info = { ...sets, width: frame.width, height: frame.height };
			this.#held = [];
			this.bytes = 0;
		}
		this.#settling = false;
		const payload = samplePayload(frame.data);
		this.bytes += payload.length;
		this.#held.push({ ms: frame.ms, key: frame.key, payload });
	}

	/** The recorder jumped, so frames are no use again until the next key frame. */
	jump(): void {
		this.#settling = true;
	}

	/** The finished file. Gaps in the footage close up. `end` is where the next frame would be. */
	build(end: number | null): Clip {
		const last = this.#held.at(-1);
		if (!this.#info || !last || last.ms < this.#from) throw new NothingRecorded();
		const samples = this.#held.map(({ ms, key, payload }, i): Sample => {
			const gap = (this.#held[i + 1]?.ms ?? end ?? 0) - ms;
			return { key, payload, duration: gap > 0 && gap <= MAX_FRAME_MS ? gap : FALLBACK_FRAME_MS };
		});
		return {
			parts: clipFile(this.#info, samples),
			ms: samples.reduce((sum, { duration }) => sum + duration, 0),
		};
	}
}

export type ClipSource = {
	address: RecorderAddress;
	channel: number;
	quality: Quality;
	day: string;
	from: number;
	to: number;
	/** Aborts when whoever asked has gone. */
	signal: AbortSignal;
};

/** Reads part of a day off the recorder as fast as it plays, and returns it as one MP4. */
export async function readClip(source: ClipSource): Promise<Clip> {
	const { address, channel, quality, day, from, to, signal } = source;
	const spans = (await readChannelSpans(address, day, [channel])).get(channel) ?? [];
	const first = nextRecorded(spans, from);
	if (first === null || first >= to) throw new NothingRecorded();
	signal.throwIfAborted();
	const connection = await DvrConnection.open(address);
	try {
		const id = await dateId(connection, day);
		if (id === 0) throw new NothingRecorded();
		const target: ReplayTarget = { id, channels: [channel], quality };
		const start = first > from ? first : Math.max(0, from - LEAD_IN_MS);
		await openReplay(connection, target, start);
		const frames = new ClipFrames(from);
		const end = await pullFrames(connection, target, { spans, start, to, signal, frames });
		return frames.build(end);
	} finally {
		connection.close();
	}
}

/** Moves the recorder's clock to `to`, and answers with the time of the first frame past it. */
function pullFrames(
	connection: DvrConnection,
	target: ReplayTarget,
	{
		spans,
		start,
		to,
		signal,
		frames,
	}: {
		spans: readonly Span[];
		start: number;
		to: number;
		signal: AbortSignal;
		frames: ClipFrames;
	},
): Promise<number | null> {
	return new Promise((resolve, reject) => {
		let clock = start;
		let stuck = 0;
		let owed = 0;
		let heardAt = Date.now();
		/** The newest frame, or where the clock last jumped to. */
		let heardUpTo = start;
		let moving = false;

		const finish = (settle: () => void) => {
			clearInterval(timer);
			signal.removeEventListener("abort", gone);
			settle();
		};
		const done = (end: number | null) => finish(() => resolve(end));
		const fail = (error: Error) => finish(() => reject(error));
		const gone = () => fail(new Error("The viewer left"));

		connection.onClose = (reason) => fail(new Error(reason));
		connection.onPush = (message) => {
			heardAt = Date.now();
			if (message.type === REPLAY && message.code === Code.pull) {
				owed--;
				if (moving) return;
				const { ms } = parseStatus(message.body);
				stuck = ms === clock ? stuck + 1 : 0;
				clock = ms;
				// A silent channel sends no frame to end on, and near the present the clock stops.
				if (clock >= to + QUIET_MS || stuck >= STUCK_PULLS) done(null);
				return;
			}
			const frame = parseVideo(message);
			if (!frame || frame.channel !== target.channels[0] || moving) return;
			if (frame.ms >= to) {
				done(frame.ms);
				return;
			}
			heardUpTo = Math.max(heardUpTo, frame.ms);
			frames.add(frame);
			if (frames.bytes > MAX_BYTES) {
				fail(new Error("That clip is too big. Choose a shorter stretch, or SD"));
			}
		};

		const jump = async (ms: number) => {
			moving = true;
			frames.jump();
			try {
				await moveReplay(connection, target, ms);
			} catch (error) {
				fail(error instanceof Error ? error : new Error("The recorder stopped answering"));
				return;
			}
			clock = ms;
			heardUpTo = ms;
			stuck = 0;
			moving = false;
		};

		const tick = () => {
			if (moving) return;
			if (Date.now() - heardAt > SILENT_MS) {
				fail(new Error("The recorder stopped answering"));
				return;
			}
			if (clock - heardUpTo > QUIET_MS) {
				const next = nextRecorded(spans, clock);
				if (next === null || next >= to) {
					done(null);
					return;
				}
				if (next > clock + QUIET_MS) {
					void jump(next);
					return;
				}
			}
			for (let i = 0; i < PULLS && owed < MAX_OWED; i++) {
				connection.send(REPLAY, Code.pull);
				owed++;
			}
		};

		const timer = setInterval(tick, TICK_MS);
		signal.addEventListener("abort", gone, { once: true });
		if (signal.aborted) gone();
	});
}
