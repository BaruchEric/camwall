import {
	DvrConnection as Connection,
	type DvrConnection,
	dateId,
	mergeSpans,
	moveReplay,
	openReplay,
	type RecorderAddress,
	type ReplayTarget,
	readChannelSpans,
	viewChannels,
} from "@/server/dvr/client";
import {
	Code,
	type Message,
	parseStatus,
	parseVideo,
	REPLAY,
	type VideoFrame,
} from "@/server/dvr/protocol";
import { codecOf, findParameterSets, fragment, initSegment } from "@/server/fmp4";
import { log } from "@/server/log";
import {
	DAY_MS,
	type Quality,
	type ReplayCommand,
	type ReplayEvent,
	type Span,
} from "@/shared/schema";

export const TICK_MS = 20;
/** Pulls per tick: about 13 times real time, so a buffer fills fast and then waits. */
export const PULLS = 16;
/** Seconds of video kept ahead of the viewer's playhead, at normal speed. */
const LEAD_MS = 6000;
/** Past this much recorder time with no frame, the channel has stopped recording. */
export const QUIET_MS = 2000;
/** The clock has reached the end of what exists if this many pulls do not move it. */
export const STUCK_PULLS = 400;
/**
 * Pulls a recorder may leave unanswered after a move before it counts as stuck. One that was
 * just moved on a wall of cameras takes seconds to send each of them its first pictures.
 */
const MOVE_GRACE_PULLS = 2400;
/**
 * Pulls the recorder may still owe an answer to. It answers in the order it was asked, so a seek
 * waits behind every pull sent before it, and a wall of cameras takes it seconds to work through
 * a pile of them.
 */
export const MAX_OWED = 48;
/** A recorder that owes answers and sends nothing through this many ticks has stopped. */
const SILENT_TICKS = 8000 / TICK_MS;
/**
 * Ticks the recorder may hold every pull it is allowed without answering one. After that the
 * pulls are written off, so an answer that never comes cannot stop the asking for good.
 */
const SHUT_TICKS = 3000 / TICK_MS;
/** The most the server's own socket may hold for a viewer. */
export const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
/** Video a viewer may have on its way, however slowly it takes it in. */
export const MIN_FLIGHT_BYTES = 128 * 1024;
/**
 * A viewer may have this long a run of video waiting in front of it, at the rate it takes it in.
 * The answer to a seek comes down the same socket after all of it, so this is about how long a
 * seek waits on a link too slow to keep up.
 */
export const FLIGHT_MS = 300;
/** The viewer's rate is read from this long a run of its reports. */
const RATE_WINDOW_MS = 500;
/** A report that comes this much later than the quickest says video is waiting on the link. */
export const LATE_MS = 100;
/** The size of one pull's video is a running mean over about this many pulls. */
const PER_PULL_SPAN = 32;
const SPANS_REFRESH_MS = 10_000;
export const FALLBACK_FRAME_MS = 67;
/**
 * A recorder can stamp the same picture a millisecond apart from one fetch to the next. A
 * picture that starts within this of one already sent is that one again.
 */
export const STAMP_SLACK_MS = 8;
/** Longer than any frame gap within one recording, so this marks a jump. */
export const MAX_FRAME_MS = 1000;

export type ReplayOutput = {
	event: (event: ReplayEvent) => void;
	/** Video for one track: the place its camera holds in the viewer's list. */
	bytes: (track: number, data: Uint8Array) => void;
	/** Bytes of video the viewer can be sent now. At nothing the recorder is asked for no more. */
	room: () => number;
	close: () => void;
};

/** A recorder channel, and the tracks that show it. Two tiles may show one channel. */
export type ReplayChannel = { channel: number; tracks: readonly number[] };

export type ReplayRequest = {
	address: RecorderAddress;
	channels: readonly ReplayChannel[];
	quality: Quality;
	day: string;
	ms: number;
};

/** What a session hears from its viewer. A change of cameras goes through `setChannels`. */
type PlayCommand = Exclude<ReplayCommand, { type: "tracks" | "got" }>;

/**
 * Video sent to a viewer and not yet reported as received. The socket's own count stops at the
 * first proxy, which takes megabytes in before it pushes back, so the viewer says what it has
 * got. Both ends count from nothing again each time a seek is answered.
 */
export class InFlight {
	#sent = 0;
	#got = 0;
	#reports = false;
	/** Seeks answered so far. A report that counts fewer is from before the last. */
	#seeks = 0;
	/**
	 * Bytes a second the link has shown it carries. Video that arrives as fast as it is sent
	 * says only how much the server sent, so a lower rate counts once video waits on the link.
	 */
	#rate = 0;
	#marks: { at: number; got: number; late: boolean }[] = [];
	/** When video went out, as the count sent by then, kept until the viewer reports it. */
	#log: { at: number; sent: number }[] = [];
	/** Milliseconds. The quickest a report has come back for the video it reports. */
	#least = Number.POSITIVE_INFINITY;

	sent(bytes: number, now = performance.now()): void {
		this.#sent += bytes;
		const last = this.#log.at(-1);
		// One entry is enough until the reports start, and for a viewer that never sends any.
		if (last && (now - last.at < 1 || !this.#reports)) last.sent = this.#sent;
		else this.#log.push({ at: now, sent: this.#sent });
	}

	got(bytes: number, seeks: number, now = performance.now()): void {
		this.#reports = true;
		if (seeks !== this.#seeks) return;
		const more = bytes > this.#got;
		this.#got = bytes;
		const log = this.#log;
		let reported = 0;
		while (reported < log.length && (log[reported]?.sent ?? 0) < bytes) reported++;
		const newest = log[reported];
		let late = false;
		if (newest && more) {
			const trip = now - newest.at;
			this.#least = Math.min(this.#least, trip);
			late = trip - this.#least >= LATE_MS;
		}
		log.splice(0, newest?.sent === bytes ? reported + 1 : reported);
		const marks = this.#marks;
		marks.push({ at: now, got: bytes, late });
		while (marks.length > 2 && now - (marks[1]?.at ?? now) >= RATE_WINDOW_MS) marks.shift();
		const first = marks[0];
		if (first && now - first.at >= RATE_WINDOW_MS / 2) {
			const rate = ((bytes - first.got) * 1000) / (now - first.at);
			// After a stretch of normal play the next burst would else start from the rate of one
			// camera's footage, and a step back past the fetched video waited longer for it.
			if (rate > this.#rate || marks.some((mark) => mark.late)) this.#rate = rate;
		}
	}

	/** The rate and the round trip stay: the link is the same one after a seek. */
	answered(): void {
		this.#seeks++;
		this.#sent = 0;
		this.#got = 0;
		this.#marks.length = 0;
		this.#log.length = 0;
	}

	/**
	 * Bytes the viewer can be sent now. It may have on its way what it takes in over the link's
	 * round trip and `FLIGHT_MS` more, so a fast or a far link is not held back, and a slow one
	 * has that long a wait in front of the answer to a seek. Without limit for a viewer that
	 * sends no reports: a page loaded before there were any.
	 */
	get room(): number {
		if (!this.#reports) return Number.POSITIVE_INFINITY;
		const span = FLIGHT_MS + (Number.isFinite(this.#least) ? this.#least : 0);
		const most = Math.max(MIN_FLIGHT_BYTES, (this.#rate * span) / 1000);
		return Math.max(0, most - (this.#sent - this.#got));
	}
}

/** Where playback should go from `clock`. Null means nothing is recorded after it. */
export function nextRecorded(spans: readonly Span[], clock: number): number | null {
	const span = spans.find(([, end]) => end > clock);
	if (!span) return null;
	return Math.max(span[0], clock);
}

type ChannelState = {
	tracks: readonly number[];
	started: boolean;
	/** True from a seek until this channel's first key frame after it. */
	settling: boolean;
	held: VideoFrame | null;
	sequence: number;
	/** The newest frame the viewer already has. */
	sent: number | null;
	/**
	 * After a change of cameras the recorder starts again from the playhead, behind what this
	 * channel already sent. Its frames up to here are dropped, so its picture never restarts.
	 */
	resumeAfter: number | null;
};

const freshChannel = (tracks: readonly number[]): ChannelState => ({
	tracks,
	started: false,
	settling: true,
	held: null,
	sequence: 0,
	sent: null,
	resumeAfter: null,
});

const sameTracks = (a: readonly number[], b: readonly number[]) =>
	a.length === b.length && a.every((track, i) => track === b[i]);

/**
 * Feeds one viewer from one recorder. The recorder plays every channel asked for on one clock,
 * and only moves when it is pulled, which makes this loop the throttle: it pulls until the
 * viewer has enough, so pausing needs no message at all.
 */
export class ReplaySession {
	#request: ReplayRequest;
	#out: ReplayOutput;
	#connection: DvrConnection | null = null;
	#target: ReplayTarget | null = null;
	#channels: Map<number, ChannelState>;
	#timer: ReturnType<typeof setInterval> | undefined;
	#stopped = false;
	#rate = 1;
	#playhead: number;
	/** Where the recorder was last sent. After a jump over a gap this is ahead of the viewer. */
	#movedTo: number;
	#clock: number;
	#lastClock = -1;
	#stuck = 0;
	/** Pulls sent and not yet answered. */
	#owed = 0;
	/** Ticks that wanted video while the recorder sent nothing at all. */
	#silent = 0;
	/** Ticks that could not ask, with no pull answered since the last of them. */
	#shut = 0;
	/** Bytes of video one pull brings, as a running mean. Nothing until a pull is answered. */
	#perPull = 0;
	/** The next pull answered is the first since a move. */
	#first = true;
	/** Bytes sent to the viewer since the last answer to a pull. */
	#pulled = 0;
	/** The newest frame from any channel since the last move. */
	#lastFrameMs: number | null = null;
	#moving = false;
	#queuedMove: { ms: number; announce: boolean; view: boolean } | null = null;
	#ended = false;
	/** Every channel's recordings, joined. Silence is skipped only where all of them are quiet. */
	#spans: Span[] | null = null;
	#spansAt = 0;

	constructor(request: ReplayRequest, out: ReplayOutput) {
		this.#request = request;
		this.#out = out;
		this.#playhead = request.ms;
		this.#movedTo = request.ms;
		this.#clock = request.ms;
		this.#channels = new Map(
			request.channels.map(({ channel, tracks }) => [channel, freshChannel(tracks)]),
		);
	}

	async start(): Promise<void> {
		const { address, quality, day, ms } = this.#request;
		try {
			const connection = await Connection.open(address);
			if (this.#stopped) {
				connection.close();
				return;
			}
			this.#connection = connection;
			connection.onPush = (message) => this.#receive(message);
			connection.onClose = (reason) => this.#lost(reason);
			const id = await dateId(connection, day);
			if (id === 0) throw new Error("The recorder has nothing for that day");
			this.#target = { id, channels: [...this.#channels.keys()], quality };
			void this.#refreshSpans();
			await openReplay(connection, this.#target, ms);
			this.#timer = setInterval(() => this.#tick(), TICK_MS);
		} catch (error) {
			this.#fail(error);
		}
	}

	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		clearInterval(this.#timer);
		this.#connection?.close();
	}

	/**
	 * Plays these channels from now on, without a new connection. Channels it already plays keep
	 * going. New ones start at `playhead`, which is where the viewer is, and for that the recorder
	 * goes back there and reads the others again, which the viewer waits out on the video it
	 * holds. With `ahead` the recorder stays where it is: a new channel starts on its next key
	 * frame, seconds ahead of the viewer, and the others never wait. It stays too when channels
	 * only leave.
	 */
	setChannels(channels: readonly ReplayChannel[], playhead: number, ahead = false): void {
		const kept = ({ channel, tracks }: ReplayChannel) => {
			const old = this.#channels.get(channel);
			return old && sameTracks(old.tracks, tracks) ? old : null;
		};
		const stays =
			this.#target !== null && !this.#moving && (ahead || channels.every((entry) => kept(entry)));
		const next = new Map<number, ChannelState>();
		for (const entry of channels) {
			const old = kept(entry);
			if (!old?.started) next.set(entry.channel, old && stays ? old : freshChannel(entry.tracks));
			// Should the recorder send a picture again all the same, the viewer does not get it twice.
			else if (stays) next.set(entry.channel, { ...old, resumeAfter: old.held?.ms ?? old.sent });
			else next.set(entry.channel, { ...old, held: null, settling: false, resumeAfter: old.sent });
		}
		const before = this.#channels.size;
		this.#channels = next;
		if (this.#target) this.#target = { ...this.#target, channels: [...next.keys()] };
		this.#playhead = playhead;
		void this.#refreshSpans();
		if (!stays) {
			this.#move(playhead, false, true);
			return;
		}
		// Fewer channels bring less with each pull, and the mean would take a second to show it.
		if (before > 0) this.#perPull *= Math.min(1, next.size / before);
		void this.#view();
	}

	/** Tells the recorder which channels to send from here on, and leaves its clock alone. */
	async #view(): Promise<void> {
		const connection = this.#connection;
		const target = this.#target;
		if (!connection || !target) return;
		try {
			await viewChannels(connection, target, Math.round(this.#clock));
		} catch (error) {
			this.#fail(error);
		}
	}

	handle(command: PlayCommand): void {
		switch (command.type) {
			case "at":
				this.#playhead = command.ms;
				break;
			case "rate":
				this.#rate = command.value;
				break;
			case "seek":
				this.#move(command.ms, true);
				break;
			default: {
				const _exhaustive: never = command;
				throw new Error(`Unknown command ${String(_exhaustive)}`);
			}
		}
	}

	#fail(error: unknown): void {
		if (this.#stopped) return;
		const value = error instanceof Error ? error.message : "The replay stopped";
		this.#out.event({ type: "error", value });
		this.stop();
		this.#out.close();
	}

	#lost(reason: string): void {
		if (this.#stopped) return;
		log.warn("replay lost its recorder", { reason });
		this.#fail(new Error(reason));
	}

	async #refreshSpans(): Promise<void> {
		this.#spansAt = Date.now();
		const { address, day } = this.#request;
		try {
			const found = await readChannelSpans(address, day, [...this.#channels.keys()]);
			this.#spans = mergeSpans([...found.values()].flat());
		} catch (error) {
			log.warn("replay could not read the timeline", { error: String(error) });
		}
	}

	/** `view` also tells the recorder which channels to send, after a change of cameras. */
	#move(ms: number, announce: boolean, view = false): void {
		if (this.#moving) {
			const queued = this.#queuedMove;
			this.#queuedMove = {
				ms,
				announce: announce || queued?.announce === true,
				view: view || queued?.view === true,
			};
			return;
		}
		void this.#moveNow(ms, announce, view);
	}

	async #moveNow(ms: number, announce: boolean, view = false): Promise<void> {
		const connection = this.#connection;
		const target = this.#target;
		if (!connection || !target) return;
		this.#moving = true;
		// A change of cameras has set up its channels already. Anything else starts them over.
		if (!view) {
			for (const channel of this.#channels.values()) {
				channel.settling = true;
				channel.held = null;
				channel.resumeAfter = null;
			}
		}
		this.#ended = false;
		this.#stuck = -MOVE_GRACE_PULLS;
		this.#clock = ms;
		this.#movedTo = ms;
		this.#lastFrameMs = null;
		if (announce) this.#playhead = ms;
		try {
			if (view) await viewChannels(connection, target, ms);
			await moveReplay(connection, target, ms);
		} catch (error) {
			this.#fail(error);
			return;
		}
		// Frames ahead of this point in the stream were already on their way from the old spot, and
		// so were the answers to every pull sent before the move.
		this.#moving = false;
		this.#clock = ms;
		this.#owed = 0;
		this.#silent = 0;
		this.#shut = 0;
		this.#pulled = 0;
		this.#first = true;
		if (announce) this.#out.event({ type: "seeked", ms });
		const queued = this.#queuedMove;
		this.#queuedMove = null;
		if (queued) void this.#moveNow(queued.ms, queued.announce, queued.view);
	}

	#receive(message: Message): void {
		this.#silent = 0;
		if (message.type === REPLAY && message.code === Code.pull) {
			this.#shut = 0;
			// An answer that arrives during a move is to a pull from the old spot.
			if (this.#moving) return;
			this.#owed = Math.max(0, this.#owed - 1);
			this.#clock = parseStatus(message.body).ms;
			// The first pull after a move brings a key frame for every camera at once. Counted in,
			// it made a pull look many times its size, and a wall just opened filled one pull at a time.
			if (this.#first) this.#first = false;
			else {
				this.#perPull =
					this.#perPull > 0
						? this.#perPull + (this.#pulled - this.#perPull) / PER_PULL_SPAN
						: this.#pulled;
			}
			this.#pulled = 0;
			return;
		}
		const frame = parseVideo(message);
		const channel = frame ? this.#channels.get(frame.channel) : undefined;
		if (!frame || !channel || this.#moving) return;
		// Any frame shows how far the recorder has read, even one the viewer already has. It also
		// shows the recorder is at work, whatever its clock says: with many cameras a second of
		// footage is more pictures than the pulls that count as stuck.
		this.#lastFrameMs = Math.max(this.#lastFrameMs ?? 0, frame.ms);
		this.#stuck = Math.min(this.#stuck, 0);
		if (channel.resumeAfter !== null) {
			if (frame.ms <= channel.resumeAfter + STAMP_SLACK_MS) return;
			channel.resumeAfter = null;
		}
		if (channel.settling) {
			if (!frame.key) return;
			channel.settling = false;
		}
		if (!channel.started && !this.#begin(channel, frame)) return;
		const held = channel.held;
		channel.held = frame;
		if (held) this.#emit(channel, held, frame.ms - held.ms);
	}

	#begin(channel: ChannelState, frame: VideoFrame): boolean {
		const sets = findParameterSets(frame.data);
		if (!sets) return false;
		channel.started = true;
		const value = `video/mp4; codecs="${codecOf(sets.sps)}"`;
		const init = initSegment({ ...sets, width: frame.width, height: frame.height });
		for (const track of channel.tracks) {
			this.#out.event({ type: "mse", track, value });
			this.#out.bytes(track, init);
		}
		return true;
	}

	#emit(channel: ChannelState, frame: VideoFrame, gap: number): void {
		channel.sequence++;
		channel.sent = frame.ms;
		const data = fragment({
			sequence: channel.sequence,
			dts: frame.ms,
			duration: gap > 0 && gap <= MAX_FRAME_MS ? gap : FALLBACK_FRAME_MS,
			key: frame.key,
			data: frame.data,
		});
		for (const track of channel.tracks) this.#out.bytes(track, data);
		this.#pulled += data.length * channel.tracks.length;
	}

	/**
	 * Sends the picture each channel holds back. One waits for the next to learn how long it
	 * lasts, and where the footage stops or breaks off there is no next.
	 */
	#flush(): void {
		for (const channel of this.#channels.values()) {
			const held = channel.held;
			channel.held = null;
			if (held) this.#emit(channel, held, FALLBACK_FRAME_MS);
		}
	}

	#finish(): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#flush();
		this.#out.event({ type: "end" });
	}

	/** A channel that records on motion is silent for hours, so silence is skipped, not played. */
	#skipSilence(): boolean {
		if (this.#spans === null) return false;
		const silent = this.#clock - (this.#lastFrameMs ?? this.#clock) > QUIET_MS;
		if (this.#lastFrameMs !== null && !silent) return false;
		const next = nextRecorded(this.#spans, this.#clock);
		if (next === null) {
			if (Date.now() - this.#spansAt > SPANS_REFRESH_MS) void this.#refreshSpans();
			else this.#finish();
			return true;
		}
		if (next <= this.#clock + QUIET_MS) return false;
		// The move starts every channel over, so the last picture before the gap goes out first.
		this.#flush();
		this.#move(next, false);
		return true;
	}

	#tick(): void {
		const connection = this.#connection;
		if (!connection || this.#moving || this.#ended) return;
		const room = this.#out.room();
		if (room <= 0) return;
		if (this.#clock >= DAY_MS - 1) {
			this.#finish();
			return;
		}
		// A viewer follows a jump over a gap only once it has video from the far side. Measured
		// from where it still is, the first picture there looked like an hour's lead, the asking
		// stopped, and that picture waited for a next one that never came.
		const from = Math.max(this.#playhead, this.#movedTo);
		const ahead = this.#lastFrameMs === null ? 0 : this.#lastFrameMs - from;
		// Slow motion keeps the whole lead. A decoder holds its newest pictures back until more
		// arrive, and a shorter lead would leave it waiting on them.
		if (ahead >= LEAD_MS * Math.max(1, this.#rate)) return;
		if (this.#skipSilence()) return;
		// Both counts are in ticks that want video, so a long hold on one picture adds nothing.
		if (this.#owed > 0 && ++this.#silent > SILENT_TICKS) {
			this.#fail(new Error("The recorder stopped answering"));
			return;
		}
		if (this.#owed >= MAX_OWED && ++this.#shut > SHUT_TICKS) {
			this.#owed = 0;
			this.#shut = 0;
		}
		// What the pulls already asked for will bring counts against the viewer's room. One pull
		// always goes when none is owed, so a picture bigger than the room cannot stop the asking.
		const fits = this.#perPull > 0 ? Math.floor(room / this.#perPull) - this.#owed : PULLS;
		// A recorder that has fallen behind gets only as many pulls as it has answered.
		const pulls = Math.min(PULLS, MAX_OWED - this.#owed, Math.max(fits, this.#owed > 0 ? 0 : 1));
		this.#stuck = this.#clock === this.#lastClock ? this.#stuck + pulls : 0;
		this.#lastClock = this.#clock;
		if (this.#stuck >= STUCK_PULLS) {
			this.#finish();
			return;
		}
		for (let i = 0; i < pulls; i++) connection.send(REPLAY, Code.pull);
		this.#owed += pulls;
	}
}

/** One recorder's part of a viewer's replay. */
export type RecorderPart = { address: RecorderAddress; channels: readonly ReplayChannel[] };

const partKey = ({ host, port }: RecorderAddress) => `${host}:${port}`;

/**
 * One viewer's replay across however many recorders its cameras sit on, one session each. A
 * seek counts as done, and the footage as over, only once every recorder has said so.
 */
export class ReplayMux {
	#sessions = new Map<string, ReplaySession>();
	#out: ReplayOutput;
	#quality: Quality;
	#day: string;
	#playhead: number;
	#rate: Extract<ReplayCommand, { type: "rate" }> = { type: "rate", value: 1 };
	#seeking = new Set<ReplaySession>();
	#ended = new Set<ReplaySession>();

	constructor(
		parts: readonly RecorderPart[],
		{ quality, day, ms }: { quality: Quality; day: string; ms: number },
		out: ReplayOutput,
	) {
		this.#out = out;
		this.#quality = quality;
		this.#day = day;
		this.#playhead = ms;
		for (const part of parts) this.#add(part);
	}

	start(): Promise<void> {
		const sessions = [...this.#sessions.values()];
		return Promise.all(sessions.map((session) => session.start())).then(() => undefined);
	}

	stop(): void {
		for (const session of this.#sessions.values()) session.stop();
	}

	handle(command: PlayCommand): void {
		if (command.type === "seek") {
			this.#seeking = new Set(this.#sessions.values());
			this.#ended.clear();
		}
		if (command.type === "seek" || command.type === "at") this.#playhead = command.ms;
		if (command.type === "rate") this.#rate = command;
		for (const session of this.#sessions.values()) session.handle(command);
	}

	/**
	 * The viewer's cameras changed. Recorders it still uses carry on, and others join or leave.
	 * `ahead` lets new cameras start late, so the ones that stay are not read again.
	 */
	retarget(parts: readonly RecorderPart[], ahead = false): void {
		const wanted = new Map(parts.map((part) => [partKey(part.address), part]));
		for (const [key, session] of this.#sessions) {
			const part = wanted.get(key);
			if (part) {
				session.setChannels(part.channels, this.#playhead, ahead);
				wanted.delete(key);
				continue;
			}
			session.stop();
			this.#sessions.delete(key);
			this.#seeking.delete(session);
			this.#ended.delete(session);
		}
		for (const part of wanted.values()) {
			const session = this.#add(part);
			void session.start();
			session.handle(this.#rate);
		}
	}

	#add(part: RecorderPart): ReplaySession {
		const session: ReplaySession = new ReplaySession(
			{
				address: part.address,
				channels: part.channels,
				quality: this.#quality,
				day: this.#day,
				ms: this.#playhead,
			},
			{ ...this.#out, event: (event) => this.#event(session, event) },
		);
		this.#sessions.set(partKey(part.address), session);
		return session;
	}

	#event(session: ReplaySession, event: ReplayEvent): void {
		switch (event.type) {
			case "seeked":
				this.#seeking.delete(session);
				if (this.#seeking.size === 0) this.#out.event(event);
				return;
			case "end":
				this.#ended.add(session);
				if (this.#ended.size === this.#sessions.size) this.#out.event(event);
				return;
			default:
				this.#out.event(event);
		}
	}
}
