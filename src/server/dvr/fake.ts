/**
 * A recorder for the demo stack and the tests. It speaks enough of the real protocol to replay
 * a looping test pattern, which keeps real footage out of this repository.
 *
 *   bun src/server/dvr/fake.ts [port]
 */
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
	Code,
	Control,
	encode,
	type Message,
	MessageReader,
	NORMAL_RATE,
	PULL_MS,
	REPLAY,
	SYSTEM,
	VIDEO_BASE,
	words,
} from "@/server/dvr/protocol";
import { splitNals } from "@/server/fmp4";
import { withoutRestriction } from "@/server/sps";

const CHANNELS = 32;
const DATE_ID = 1473;
const FRAME_MS = 1000 / 15;
const KEY_EVERY = 15;
/** After a seek only every fourth picture comes, up to the next key frame. */
const THIN_EVERY = 4;
/** Staggered, each channel's key frames come this many pictures after the channel before's. */
const STAGGER_FRAMES = 4;
/** From this rate up the recorder sends key frames only, and at the higher one it skips some. */
const KEYS_ONLY_RATE = 8000;
const FEW_KEYS_RATE = 64_000;
const FEW_KEYS_MS = 4800;
const DAYS_BACK = 3;
const HOUR_MINUTES = 60;
const HOUR_FRAMES = 3600 * 15;
/** A recording that starts as an hour begins has lost at least this many pictures. */
const HOUR_GAP_FRAMES = 8;
const NAL_SPS = 7;

export type FakeFrame = { data: Buffer; key: boolean };

/** Where this stand-in copies a habit of the real recorder that a test may want off. */
export type FakeOptions = {
	/**
	 * Milliseconds one pull takes for each channel playing. The real recorder slows down the same
	 * way on a wall of cameras, and takes everything it is sent in turn, so a seek waits behind
	 * the pulls sent before it.
	 */
	pullMs?: number;
	/**
	 * A seek that lands between two key frames gets the key frame before it and then one picture
	 * in four, up to the next key frame. False sends every picture.
	 */
	thin?: boolean;
	/** Answers one pull in this many. The pictures of the rest still come, with no word after. */
	answerEvery?: number;
	/** Says nothing more after this many pulls, as a recorder that has hung does. */
	muteAfter?: number;
	/**
	 * Each channel's key frames fall at moments of their own, as the real recorder's do, which
	 * makes a wall's video an even flow, and after a seek each channel starts on its own. False
	 * puts every channel's on the whole second.
	 */
	stagger?: boolean;
	/**
	 * Every other fetch, which is a seek and the pulls after it, stamps its pictures a millisecond
	 * later. So the same picture comes back with another time from one fetch to the next, never
	 * within one. False stamps them the same each time.
	 */
	jitter?: boolean;
	/**
	 * Recordings break off as each hour begins. Half a second to a second and a half is missing,
	 * and a channel starts again on a key frame. False records straight through.
	 */
	hourGap?: boolean;
};

/**
 * Annex B cut into one entry per picture, parameter sets staying with their key frame. The real
 * recorder never says how far its pictures may be reordered, which makes a browser hold the
 * newest ones back, so the encoder's word on that is taken out of these clips.
 */
export function framesOf(clip: Buffer): FakeFrame[] {
	const frames: FakeFrame[] = [];
	let pending: Uint8Array[] = [];
	const startCode = Buffer.from([0, 0, 0, 1]);
	for (const nal of splitNals(clip)) {
		const type = (nal[0] ?? 0) & 0x1f;
		pending.push(startCode, type === NAL_SPS ? withoutRestriction(nal) : nal);
		if (type === 1 || type === 5) {
			frames.push({ data: Buffer.concat(pending), key: type === 5 });
			pending = [];
		}
	}
	return frames;
}

type Clips = { main: FakeFrame[]; sub: FakeFrame[]; moving: FakeFrame[] };
type Playing = Exclude<keyof Clips, "moving">;

/**
 * Channel 12 shows a still picture, except that a white box jumps about in its lower right for
 * 20 seconds from minute 5, 15, 25 and so on. Every other channel moves all the time.
 */
export const MOVING_CHANNEL = 12;
const MOVING_EVERY_MS = 600_000;
const MOVING_FROM_MS = 300_000;
const MOVING_FOR_MS = 20_000;

/** The first frame of that clip has no box, and every other one has it somewhere else. */
function movingFrame(clip: readonly FakeFrame[], ms: number, index: number): FakeFrame | undefined {
	const into = (ms % MOVING_EVERY_MS) - MOVING_FROM_MS;
	const moving = into >= 0 && into < MOVING_FOR_MS;
	const frame = clip[moving ? 1 + (index % (clip.length - 1)) : 0];
	return frame && { data: frame.data, key: index % KEY_EVERY === 0 };
}

/** Channel 2 records for ten minutes each hour. Every other channel records the whole day. */
export function isRecorded(channel: number, minuteOfDay: number): boolean {
	return channel !== 2 || minuteOfDay % HOUR_MINUTES < 10;
}

/** Channel 32 has every minute marked but only its last 15 seconds, like a motion recording. */
const MOTION_CHANNEL = 32;
const hasFrame = (channel: number, ms: number) =>
	isRecorded(channel, Math.floor(ms / 60_000)) &&
	(channel !== MOTION_CHANNEL || ms % 60_000 >= 45_000);

/**
 * How many pictures a channel's key frames sit before the whole second. Staggered, each channel
 * has a place of its own, except the two whose recordings begin on a whole second part way
 * through an hour, which have to begin on a key frame.
 */
export function keyOffset(channel: number, stagger: boolean): number {
	if (!stagger || channel === MOVING_CHANNEL || channel === MOTION_CHANNEL) return 0;
	return (channel * STAGGER_FRAMES) % KEY_EVERY;
}

/**
 * How many pictures into an hour a channel's recording starts again: on its first key frame
 * after the pictures every channel loses there.
 */
export function hourRestart(offset: number): number {
	const short = (HOUR_GAP_FRAMES + offset) % KEY_EVERY;
	return HOUR_GAP_FRAMES + ((KEY_EVERY - short) % KEY_EVERY);
}

function minuteMasks(hour: number): Buffer {
	const table = Buffer.alloc(512);
	for (let channel = 1; channel <= CHANNELS; channel++) {
		let mask = 0n;
		for (let minute = 0; minute < HOUR_MINUTES; minute++) {
			if (isRecorded(channel, hour * HOUR_MINUTES + minute)) mask |= 1n << BigInt(minute);
		}
		table.writeBigUInt64BE(mask, (channel - 1) * 8);
	}
	return table;
}

function hourMasks(): Buffer {
	const table = Buffer.alloc(512);
	for (let channel = 1; channel <= CHANNELS; channel++) {
		table.writeBigUInt64BE((1n << 24n) - 1n, (channel - 1) * 8);
	}
	return table;
}

function monthEntries(now: Date): Buffer {
	const months = new Map<string, Buffer>();
	for (let back = DAYS_BACK; back >= 0; back--) {
		const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
		const key = `${date.getFullYear()}-${date.getMonth()}`;
		const entry =
			months.get(key) ??
			Buffer.concat([words(date.getFullYear(), date.getMonth() + 1), Buffer.alloc(128)]);
		entry.writeUInt32BE(1, 8 + date.getDate() * 4);
		months.set(key, entry);
	}
	return Buffer.concat([...months.values()]);
}

function monthCount(now: Date): number {
	const oldest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - DAYS_BACK);
	return oldest.getMonth() === now.getMonth() ? 1 : 2;
}

class Session {
	#socket: Socket;
	#clips: Clips;
	#pullMs: number;
	#thin: boolean;
	#answerEvery: number;
	#muteAfter: number;
	#stagger: boolean;
	#jitter: boolean;
	#hourGap: boolean;
	#pulls = 0;
	#reader = new MessageReader();
	/** Messages not looked at yet, while a pull takes its time. */
	#waiting: Message[] = [];
	#working = false;
	#busyUntil = 0;
	/** The last picture at or before the moment of the last seek, counted from midnight. */
	#seekIndex = 0;
	#seekMs = 0;
	/** The last seek thins each channel's pictures up to its next key frame. */
	#thinning = false;
	/** Milliseconds added to every stamp of this fetch: none, one, none, and so on. */
	#late = 0;
	#fetches = 0;
	/** A seek came since the last pull, so the next pull begins a fetch. */
	#moved = false;
	#clock = 0;
	#nextFrame = 0;
	/** Every channel in the last mask, played on one clock the way the real recorder does. */
	#channels: number[] = [];
	#quality: Playing = "sub";
	/** How far a pull moves the clock, in thousandths of normal. */
	#rate = NORMAL_RATE;
	#lastKey = new Map<number, number>();

	constructor(socket: Socket, clips: Clips, options: FakeOptions) {
		const {
			pullMs = 0,
			thin = true,
			answerEvery = 1,
			muteAfter = Number.POSITIVE_INFINITY,
			stagger = true,
			jitter = true,
			hourGap = true,
		} = options;
		this.#socket = socket;
		this.#clips = clips;
		this.#pullMs = pullMs;
		this.#thin = thin;
		this.#answerEvery = answerEvery;
		this.#muteAfter = muteAfter;
		this.#stagger = stagger;
		this.#jitter = jitter;
		this.#hourGap = hourGap;
		socket.on("data", (chunk) => {
			for (const message of this.#reader.push(Buffer.from(chunk))) {
				if (this.#pullMs > 0) this.#waiting.push(message);
				else this.#handle(message);
			}
			void this.#work();
		});
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			this.#waiting = [];
		});
	}

	/** Takes the waiting messages in turn, each pull using up its time before the next. */
	async #work(): Promise<void> {
		if (this.#working) return;
		this.#working = true;
		while (this.#waiting.length > 0) {
			const wait = this.#busyUntil - performance.now();
			if (wait >= 1) await Bun.sleep(wait);
			const message = this.#waiting.shift();
			if (message && !this.#socket.destroyed) this.#handle(message);
		}
		this.#working = false;
	}

	#send(type: number, code: number, body?: Buffer): void {
		this.#socket.write(encode(type, code, body));
	}

	#handle({ type, code, body }: Message): void {
		if (this.#pulls > this.#muteAfter) return;
		if (type === SYSTEM) {
			if (code === Code.login) this.#send(SYSTEM, Code.login, words(0, 0x01000005, 0x8000001f));
			else this.#send(SYSTEM, code, Buffer.alloc(4));
			return;
		}
		if (type !== REPLAY) return;
		const now = new Date();
		switch (code) {
			case Code.calendar:
				this.#send(
					REPLAY,
					code,
					words(
						0,
						monthCount(now),
						DAYS_BACK + 1,
						now.getFullYear(),
						now.getMonth() + 1,
						now.getDate(),
					),
				);
				break;
			case Code.months:
				this.#send(REPLAY, code, monthEntries(now));
				break;
			case Code.date:
				this.#send(REPLAY, code, words(CHANNELS, DATE_ID, 0));
				break;
			case Code.dayHours:
				this.#send(REPLAY, code, hourMasks());
				break;
			case Code.hourMinutes:
				this.#send(REPLAY, code, minuteMasks(body.readUInt32BE(0)));
				break;
			case Code.open:
				this.#send(REPLAY, code, Buffer.alloc(328));
				break;
			case Code.control:
				this.#control(body);
				break;
			case Code.pull:
				this.#pull();
				break;
			default:
				break;
		}
	}

	#control(body: Buffer): void {
		const flags = body.readUInt32BE(0);
		const main = body.readUInt32BE(20);
		const sub = body.readUInt32BE(32);
		if (main !== 0 || sub !== 0) {
			this.#quality = main !== 0 ? "main" : "sub";
			const mask = main || sub;
			this.#channels = [];
			for (let channel = 1; channel <= CHANNELS; channel++) {
				if ((mask >>> (channel - 1)) & 1) this.#channels.push(channel);
			}
		}
		if (flags === Control.rate || flags === Control.seek) {
			this.#rate = body.readUInt32BE(4) || NORMAL_RATE;
		}
		if (flags === Control.seek) {
			this.#lastKey.clear();
			this.#clock = body.readUInt32BE(8);
			this.#seekMs = this.#clock;
			let index = Math.floor(this.#clock / FRAME_MS);
			if (Math.round((index + 1) * FRAME_MS) <= this.#clock) index++;
			this.#seekIndex = index;
			// The channel whose key frame is furthest back has it this many pictures before.
			this.#nextFrame = Math.max(0, index - (KEY_EVERY - 1)) * FRAME_MS;
			this.#thinning = this.#thin;
			this.#moved = true;
		}
		this.#send(REPLAY, Code.control, body.subarray(0, 28));
	}

	/** Whether the rate lets this frame through. */
	#sends(channel: number, frame: FakeFrame, ms: number): boolean {
		if (this.#rate < KEYS_ONLY_RATE) return true;
		if (!frame.key) return false;
		if (this.#rate < FEW_KEYS_RATE) return true;
		if (ms - (this.#lastKey.get(channel) ?? -FEW_KEYS_MS) < FEW_KEYS_MS) return false;
		this.#lastKey.set(channel, ms);
		return true;
	}

	/**
	 * The picture a channel sends for this moment, if any. After a seek a channel starts on the
	 * key frame before the moment asked for, and sends one picture in four up to its next key
	 * frame. The real recorder's video comes in layers, so its thinned pictures decode without
	 * the ones left out. These clips have no layers, so a thinned picture here is its key frame
	 * again, which decodes on its own.
	 */
	#frame(channel: number, ms: number, index: number): FakeFrame | undefined {
		if (!hasFrame(channel, ms)) return undefined;
		const moving = channel === MOVING_CHANNEL;
		const offset = keyOffset(channel, this.#stagger);
		if (this.#hourGap && index % HOUR_FRAMES < hourRestart(offset)) return undefined;
		const start = this.#seekIndex - ((this.#seekIndex + offset) % KEY_EVERY);
		if (index < start) return undefined;
		const thinned =
			this.#thinning && index < start + KEY_EVERY && this.#seekMs > Math.round(start * FRAME_MS);
		if (thinned && (index - start) % THIN_EVERY !== 0) return undefined;
		if (moving) return movingFrame(this.#clips.moving, ms, index);
		const clips = this.#clips[this.#quality];
		const at = index + offset;
		const into = at % KEY_EVERY;
		const frame = clips[(thinned ? at - into : at) % clips.length];
		return frame && thinned && into > 0 ? { data: frame.data, key: false } : frame;
	}

	#pull(): void {
		this.#pulls++;
		if (this.#pulls > this.#muteAfter) return;
		if (this.#pullMs > 0) {
			const cost = this.#pullMs * Math.max(1, this.#channels.length);
			this.#busyUntil = Math.max(this.#busyUntil, performance.now()) + cost;
		}
		if (this.#moved) {
			this.#moved = false;
			this.#late = this.#jitter ? this.#fetches % 2 : 0;
			this.#fetches++;
		}
		this.#clock += (PULL_MS * this.#rate) / NORMAL_RATE;
		while (this.#channels.length > 0 && this.#nextFrame <= this.#clock) {
			const ms = Math.round(this.#nextFrame);
			const index = Math.round(ms / FRAME_MS);
			for (const channel of this.#channels) {
				const frame = this.#frame(channel, ms, index);
				if (!frame || !this.#sends(channel, frame, ms)) continue;
				const head = Buffer.alloc(16);
				head.writeUInt32BE(ms + this.#late, 0);
				head.writeUInt16BE(this.#quality === "main" ? 1280 : 640, 4);
				head.writeUInt16BE(this.#quality === "main" ? 720 : 352, 6);
				head[8] = frame.key ? 1 : 0;
				this.#send(REPLAY, VIDEO_BASE + channel - 1, Buffer.concat([head, frame.data]));
			}
			this.#nextFrame += FRAME_MS;
		}
		if (this.#pulls % this.#answerEvery !== 0) return;
		const status = words(0, 20260101, Math.round(this.#clock), 1000, 0);
		this.#send(REPLAY, Code.pull, status);
	}
}

export async function startFakeRecorder(
	clipDir: string,
	port = 0,
	options: FakeOptions = {},
): Promise<Server> {
	const read = async (name: string) =>
		framesOf(Buffer.from(await Bun.file(join(clipDir, name)).arrayBuffer()));
	const clips = {
		main: await read("clip-main.h264"),
		sub: await read("clip-sub.h264"),
		moving: await read("clip-moving.h264"),
	};
	const server = createServer((socket) => new Session(socket, clips, options));
	await new Promise<void>((resolve) => server.listen(port, "0.0.0.0", resolve));
	return server;
}

if (import.meta.main) {
	const port = Number(process.argv[2] ?? 8780);
	// A quarter of a millisecond for each channel puts a wall of sixteen at four times real time.
	const pullMs = Number(process.env.CAMWALL_FAKE_PULL_MS ?? 0.25);
	await startFakeRecorder(process.env.CAMWALL_CLIPS ?? "demo", port, { pullMs });
	console.log(`fake recorder on ${port}`);
}
