import {
	type CameraId,
	DAY_MS,
	MAX_REPLAY_TRACKS,
	MAX_TRACK_ID,
	type Quality,
	type ReplayCommand,
	ReplayEvent,
	type ReplayRate,
} from "@/shared/schema";
import {
	addFrame,
	dropFramesBefore,
	fragmentStart,
	frameAt,
	INTO_FRAME_MS,
	trimPoint,
} from "@/web/lib/frames";
import { mediaSource } from "@/web/lib/player";
import type { Pace } from "@/web/lib/shed";
import { noteClose } from "@/web/lib/signedout";
import { clampDay, covers, nextRange } from "@/web/lib/timeline";

export type ReplayState = "opening" | "playing" | "paused" | "buffering" | "ended" | "failed";

/** One picture to fill: a tile (or the one big picture), its camera, and its video. */
export type ReplayEntry = { key: number; camera: CameraId; video: HTMLVideoElement };

type Listener = {
	onState: (state: ReplayState, detail?: string) => void;
	onTime: (ms: number) => void;
	/** Which pictures, by key, hold footage at the playhead, each time that changes. */
	onCover?: (covered: ReadonlyMap<number, boolean>) => void;
	/** How the video keeps up with the playhead, at every watch. */
	onPace?: (pace: Pace) => void;
};

type Range = [number, number];

const WATCH_MS = 200;
/** The server hears how much video has arrived at most this often. */
const GOT_MS = 50;
/** A blip this short between two appends is not worth a message on the picture. */
const STALL_WATCHES = 3;
/** Seconds. The decoder keeps up to 16 frames back, which is about one second at 15 fps. */
const STALLED_MARGIN = 1.2;
/** Seconds of played video kept behind the playhead, so a short step back is instant. */
const KEEP = 30;
/** Seconds a track may wander from the playhead before it is put back in step. */
const DRIFT = 0.3;
/** Held on one picture, every track shows the same one. This is far less than a picture lasts. */
const HELD_DRIFT = 0.005;
/** How often a held track is sent again to a picture it did not go to. */
const HELD_TRIES = 3;
/**
 * Watches a playing leader may stand on one picture, with video ahead of it, before it is sent
 * on. About two tries in three start it, so it gets several at one spot before it is left alone.
 */
const STUCK_WATCHES = 2;
const STUCK_TRIES = 8;
/** Seconds it is sent on by. Far less than a picture lasts, so the same one shows. */
const NUDGE = 0.001;
/**
 * A step that needs video the browser doesn't hold asks for it from this far before, so the
 * picture wanted comes with every picture around it. The server sends six seconds from there.
 */
const STEP_FETCH_MS = 4500;
/**
 * A recorder can stamp the same picture a millisecond or two apart from one fetch to the next,
 * so the picture before another is the last to start at least this long before it.
 */
const STAMP_SLACK_MS = 8;
/** A held picture that hasn't shown after this long is one the decoder keeps back. */
const STEP_SHOWS_MS = 400;

type Track = ReplayEntry & {
	id: number;
	source: MediaSource;
	objectUrl: string | null;
	opened: Promise<void>;
	buffer: SourceBuffer | null;
	queue: Uint8Array[];
	/** The buffer still holds video from before a seek. */
	clearing: boolean;
	/** Its first picture since the last start or seek has arrived. */
	landed: boolean;
	/** Where each picture it holds starts, in milliseconds after midnight, in order. */
	frames: number[];
	/** The held picture it was last sent to again, and how often. */
	resent: { time: number; tries: number } | null;
};

function bufferedRanges(buffer: SourceBuffer | null): Range[] {
	if (!buffer) return [];
	const { buffered } = buffer;
	const ranges: Range[] = [];
	for (let i = 0; i < buffered.length; i++) ranges.push([buffered.start(i), buffered.end(i)]);
	return ranges;
}

/** Seconds of video held from `time` on, whatever gaps lie between. */
function ahead(ranges: readonly Range[], time: number): number {
	let seconds = 0;
	for (const [start, end] of ranges) if (end > time) seconds += end - Math.max(start, time);
	return seconds;
}

function replayUrl(cameras: readonly string[], quality: Quality, day: string, ms: number): string {
	const scheme = location.protocol === "https:" ? "wss" : "ws";
	const query = new URLSearchParams({
		cameras: cameras.join(","),
		quality,
		day,
		ms: String(clampDay(ms)),
	});
	return `${scheme}://${location.host}/ws/replay?${query}`;
}

/**
 * Plays one replay socket into one video per camera. Timestamps are the recorder's time of day,
 * the same on every track, so keeping tracks in step is a matter of matching `currentTime`. One
 * track, the master, sets the playhead and the rest follow it. When the master's camera stops
 * recording or leaves the screen, another that still has footage takes over in place.
 *
 * Cameras come and go without a new socket: those kept keep playing, and new ones join at the
 * playhead. A track number is never given out twice, so video still on its way for a camera
 * that left can't land in the tile that replaced it.
 */
export class ReplayPlayer {
	#tracks = new Map<number, Track>();
	#nextId = 0;
	#listener: Listener;
	#socket: WebSocket | null = null;
	#timer: ReturnType<typeof setInterval> | undefined;
	#stepCheck: ReturnType<typeof setTimeout> | undefined;
	#stopped = false;
	#paused = false;
	#rate: ReplayRate;
	/** Drops everything from the old spot until the server says the seek is done. */
	#discarding = false;
	/** Until a track lands after a start or a seek, nothing knows where the playhead is. */
	#landing = true;
	/** Seconds. Where the seek under way should land, when the first picture to arrive won't do. */
	#landAt: number | null = null;
	/** The landing takes the picture after that moment, not the one on show at it. */
	#landAfter = false;
	/**
	 * Milliseconds. Video from here on holds every picture of every camera. Before it, a recorder
	 * that was just moved may have sent a few pictures of the first second only, and each camera
	 * starts on a key frame of its own.
	 */
	#solidFrom = 0;
	/**
	 * Where a picture starts, in milliseconds, when a step back from it found nothing recorded
	 * just before. Asking again would fetch the same video to show the same picture.
	 */
	#floor: number | null = null;
	#master: number | null = null;
	/** Seconds. The playhead as last seen, for when the master goes. */
	#time = 0;
	#ended = false;
	#state: ReplayState | null = null;
	#stalls = 0;
	/** Where the leader stands still with video ahead of it, for how long, and how often sent on. */
	#stuck: { time: number; watches: number; tries: number } | null = null;
	/** Seeks, jumps over a gap and changes of cameras so far. Each empties or shifts the lead. */
	#moves = 0;
	/** Bytes of video received on this socket. */
	#bytes = 0;
	#covered = "";
	/** The cameras the server last heard about, as `track:camera` pairs. */
	#announced = "";
	/** Bytes of video received since the last seek was answered. */
	#got = 0;
	/** Seeks the server has answered on this socket. */
	#seeks = 0;
	#gotSaid = 0;
	#gotTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(listener: Listener, rate: ReplayRate = 1) {
		this.#listener = listener;
		this.#rate = rate;
	}

	start(entries: readonly ReplayEntry[], quality: Quality, day: string, ms: number): void {
		this.#set("opening");
		this.#time = ms / 1000;
		this.#solidFrom = ms + STALLED_MARGIN * 1000;
		// Tracks start at 0, in the order of the socket's camera list.
		const tracks = entries.flatMap((entry) => this.#add(entry) ?? []);
		this.#announced = this.#trackList().text;
		void Promise.all(tracks.map((track) => track.opened)).then(() => {
			if (!this.#stopped) {
				this.#connect(
					replayUrl(
						tracks.map((t) => t.camera),
						quality,
						day,
						ms,
					),
				);
			}
		});
	}

	/**
	 * Shows these pictures from now on. False when the socket has given out all its track
	 * numbers, and only a new one can take more. With `ahead` the new ones may start a few
	 * seconds late, and the ones that stay play on without the recorder reading them again.
	 */
	setEntries(entries: readonly ReplayEntry[], ahead = false): boolean {
		const wanted = new Map(entries.map((entry) => [entry.key, entry]));
		let changed = false;
		for (const [id, track] of this.#tracks) {
			const entry = wanted.get(track.key);
			if (entry?.camera === track.camera && entry.video === track.video) {
				wanted.delete(track.key);
				continue;
			}
			this.#drop(id);
			changed = true;
		}
		for (const entry of wanted.values()) {
			if (this.#tracks.size >= MAX_REPLAY_TRACKS) break;
			if (!this.#add(entry)) return false;
			changed = true;
		}
		if (changed) {
			this.#moves++;
			this.#announce(ahead);
			this.#report();
		}
		return true;
	}

	#trackList() {
		const tracks = [...this.#tracks.values()].map(({ id, camera }) => ({ track: id, camera }));
		return { tracks, text: tracks.map(({ track, camera }) => `${track}:${camera}`).join(",") };
	}

	/** Tells the server the cameras now on screen, if it does not know them yet. */
	#announce(ahead = false): void {
		const { tracks, text } = this.#trackList();
		if (text === this.#announced || this.#socket?.readyState !== WebSocket.OPEN) return;
		this.#announced = text;
		this.#say(ahead ? { type: "tracks", tracks, ahead } : { type: "tracks", tracks });
	}

	stop(): void {
		this.#stopped = true;
		clearInterval(this.#timer);
		clearTimeout(this.#stepCheck);
		clearTimeout(this.#gotTimer);
		const socket = this.#socket;
		this.#socket = null;
		socket?.close();
		for (const track of this.#tracks.values()) this.#release(track);
		this.#tracks.clear();
	}

	get paused(): boolean {
		return this.#paused;
	}

	video(key: number): HTMLVideoElement | null {
		for (const track of this.#tracks.values()) if (track.key === key) return track.video;
		return null;
	}

	seek(ms: number): void {
		this.#floor = null;
		this.#fetch(ms, ms, null);
	}

	/**
	 * Starts over with video from `from`. The clock reads `shown` meanwhile. The playhead lands
	 * on the first picture to arrive, or at `landAt` seconds once the video reaches that far.
	 */
	#fetch(from: number, shown: number, landAt: number | null, after = false): void {
		clearTimeout(this.#stepCheck);
		this.#ended = false;
		this.#landing = true;
		this.#moves++;
		this.#landAt = landAt;
		this.#landAfter = after;
		this.#solidFrom = clampDay(from) + STALLED_MARGIN * 1000;
		this.#discarding = true;
		this.#time = shown / 1000;
		for (const track of this.#tracks.values()) {
			track.clearing = true;
			track.landed = false;
			track.queue = [];
			track.frames = [];
		}
		this.#set("buffering");
		this.#listener.onTime(shown);
		this.#say({ type: "seek", ms: clampDay(from) });
		for (const track of this.#tracks.values()) this.#pump(track);
	}

	/**
	 * Shows the picture after the one on show, or the one before, and holds it there. On a wall
	 * every tile goes to the same instant, counted in the pictures of the camera that leads.
	 */
	stepFrame(direction: 1 | -1): void {
		const lead = this.#landing ? null : this.#lead();
		if (!lead) return;
		if (!this.#paused || this.#state === "ended") this.setPaused(true);
		const ranges = bufferedRanges(lead.buffer);
		const here = frameAt(lead.frames, lead.video.currentTime * 1000 + 0.5);
		const next = lead.frames[here + direction];
		// Short of that, pictures may be missing between this one and the next the browser holds.
		const solid = next !== undefined && next >= this.#solidFrom;
		if (next !== undefined && solid && covers(ranges, (next + INTO_FRAME_MS) / 1000, 0)) {
			const from = lead.video.currentTime;
			this.#show((next + INTO_FRAME_MS) / 1000);
			this.#confirm(lead, direction, from);
			return;
		}
		const start = lead.frames[Math.max(here, 0)] ?? Math.round(lead.video.currentTime * 1000);
		const from = Math.max(0, start - STEP_FETCH_MS);
		if (direction > 0) {
			// The next picture is still on its way, or the footage ends here.
			if (next === undefined || solid) return;
			this.#fetch(from, start, (start + STAMP_SLACK_MS) / 1000, true);
			return;
		}
		// Back, the video before this was never fetched or has been let go, so it is asked for.
		const before = start - STAMP_SLACK_MS;
		if (before < 0 || start === this.#floor) return;
		this.#fetch(from, before, before / 1000);
	}

	/**
	 * Checks that the picture just stepped to came up. A decoder shows a picture once it has seen
	 * the ones that follow or the next key frame, so the last pictures before a gap stay hidden
	 * while the playhead is held, as they do in play. A step onto one carries on to a picture that
	 * shows: forward across the gap, back to the newest with a key frame after it.
	 */
	#confirm(track: Track, direction: 1 | -1, from: number): void {
		clearTimeout(this.#stepCheck);
		this.#stepCheck = setTimeout(() => {
			const { video } = track;
			if (this.#tracks.get(track.id) !== track || this.#landing || !this.#paused) return;
			if (!video.seeking) return;
			const time = video.currentTime;
			const ranges = bufferedRanges(track.buffer);
			const range = ranges.find(([start, end]) => time >= start - 0.05 && time < end);
			if (!range) return;
			const [start, end] = range;
			// More of this stretch may still be on its way, and then the picture shows by itself.
			if (!this.#ended && !ranges.some(([later]) => later > end)) {
				this.#confirm(track, direction, from);
				return;
			}
			// Further from the end than that, the decoder has what it needs and is only slow.
			if (end - time > STALLED_MARGIN) return;
			const at = (ms: number) => (ms + INTO_FRAME_MS) / 1000;
			if (direction < 0) {
				const shows = track.frames[frameAt(track.frames, (end - STALLED_MARGIN) * 1000)];
				if (shows !== undefined && shows / 1000 >= start - 0.05) {
					this.#show(at(shows));
					return;
				}
				// The stretch is too short to show any of it held. The video before it may do.
				const oldest = track.frames[frameAt(track.frames, start * 1000 - 0.5) + 1];
				if (oldest !== undefined && oldest !== this.#floor) {
					this.#fetch(
						Math.max(0, oldest - STEP_FETCH_MS),
						Math.round(time * 1000),
						Math.max(0, end - STALLED_MARGIN),
					);
					return;
				}
			}
			const across = track.frames[frameAt(track.frames, end * 1000 - 0.5) + 1];
			if (across !== undefined && covers(ranges, at(across), 0)) this.#show(at(across));
			else if (direction > 0) this.#show(from);
		}, STEP_SHOWS_MS);
	}

	/** Puts every track that holds `time` on it, without changing which of them leads. */
	#show(time: number): void {
		for (const track of this.#tracks.values()) {
			if (track.landed && covers(bufferedRanges(track.buffer), time, 0)) {
				track.video.currentTime = time;
			}
		}
		this.#time = time;
		this.#listener.onTime(Math.min(DAY_MS, Math.round(time * 1000)));
		this.#report();
	}

	setRate(value: ReplayRate): void {
		this.#rate = value;
		for (const track of this.#tracks.values()) track.video.playbackRate = value;
		this.#say({ type: "rate", value });
	}

	setPaused(paused: boolean): void {
		this.#paused = paused;
		if (paused) {
			for (const track of this.#tracks.values()) track.video.pause();
			this.#set("paused");
			return;
		}
		const lead = this.#landing ? null : this.#lead();
		lead?.video.play().catch(() => undefined);
		if (lead) this.#align(lead.video.currentTime);
		this.#set(lead && lead.video.readyState >= 3 ? "playing" : "buffering");
	}

	#add(entry: ReplayEntry): Track | null {
		if (this.#nextId > MAX_TRACK_ID) return null;
		const { video } = entry;
		video.disableRemotePlayback = true;
		video.playbackRate = this.#rate;
		const { source, managed } = mediaSource();
		let objectUrl: string | null = null;
		if (managed) {
			video.srcObject = source;
		} else {
			objectUrl = URL.createObjectURL(source);
			video.src = objectUrl;
		}
		const opened = new Promise<void>((resolve) => {
			source.addEventListener("sourceopen", () => resolve(), { once: true });
		});
		const track: Track = {
			...entry,
			id: this.#nextId++,
			source,
			objectUrl,
			opened,
			buffer: null,
			queue: [],
			clearing: false,
			landed: false,
			frames: [],
			resent: null,
		};
		this.#tracks.set(track.id, track);
		return track;
	}

	/** A camera left. Its tile keeps its last picture until it plays again or goes. */
	#drop(id: number): void {
		const track = this.#tracks.get(id);
		if (!track) return;
		this.#tracks.delete(id);
		track.video.pause();
		if (track.objectUrl !== null) URL.revokeObjectURL(track.objectUrl);
		if (this.#master === id) this.#master = null;
	}

	#release(track: Track): void {
		const { video } = track;
		video.pause();
		video.srcObject = null;
		video.removeAttribute("src");
		video.load();
		if (track.objectUrl !== null) URL.revokeObjectURL(track.objectUrl);
	}

	#set(state: ReplayState, detail?: string): void {
		if (state === this.#state) return;
		this.#state = state;
		this.#listener.onState(state, detail);
	}

	#say(command: ReplayCommand): void {
		if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(command));
	}

	/**
	 * Tells the server how much video has arrived, so it sends only a little more than that. What
	 * is on its way has to arrive before the answer to a seek can, however old it is by then.
	 */
	#tell(): void {
		if (this.#gotTimer !== undefined) return;
		const send = () => {
			this.#gotTimer = undefined;
			// The count starts again when the seek is answered, and the server's with it.
			if (this.#discarding) return;
			this.#gotSaid = performance.now();
			this.#say({ type: "got", bytes: this.#got, seeks: this.#seeks });
		};
		const wait = GOT_MS - (performance.now() - this.#gotSaid);
		if (wait <= 0) send();
		else this.#gotTimer = setTimeout(send, wait);
	}

	#connect(url: string): void {
		const socket = new WebSocket(url);
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		this.#got = 0;
		this.#seeks = 0;

		// Cameras that changed while the socket was opening go with its first words.
		socket.onopen = () => {
			this.#announce();
			this.#say({ type: "got", bytes: this.#got, seeks: this.#seeks });
		};

		socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
			if (this.#socket !== socket) return;
			if (typeof event.data === "string") {
				this.#event(event.data);
				return;
			}
			// Every picture counts, wanted or not, less the byte that names its track.
			this.#got += event.data.byteLength - 1;
			this.#bytes += event.data.byteLength - 1;
			this.#tell();
			if (this.#discarding) return;
			const data = new Uint8Array(event.data);
			const track = this.#tracks.get(data[0] ?? -1);
			if (!track) return;
			const picture = data.subarray(1);
			const start = fragmentStart(picture);
			if (start !== null) addFrame(track.frames, start);
			track.queue.push(picture);
			this.#pump(track);
		};

		socket.onclose = (event) => {
			noteClose(event);
			if (this.#socket !== socket) return;
			this.#set("failed", "The connection to Camwall dropped.");
		};

		this.#timer = setInterval(() => this.#watch(), WATCH_MS);
	}

	#event(text: string): void {
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(text);
		} catch {
			return;
		}
		const event = ReplayEvent.safeParse(parsed);
		if (!event.success) return;
		switch (event.data.type) {
			case "mse": {
				const track = this.#tracks.get(event.data.track);
				if (!track || track.buffer) return;
				const codec = event.data.value;
				// A camera that just joined may still be opening its picture.
				void track.opened.then(() => {
					if (this.#tracks.get(track.id) !== track || track.buffer) return;
					const buffer = track.source.addSourceBuffer(codec);
					buffer.mode = "segments";
					buffer.addEventListener("updateend", () => this.#updated(track));
					track.buffer = buffer;
					this.#say({ type: "rate", value: this.#rate });
					this.#pump(track);
				});
				break;
			}
			case "seeked":
				this.#discarding = false;
				this.#got = 0;
				this.#seeks++;
				break;
			case "end":
				this.#ended = true;
				// Nothing more is coming, so a seek that waits for one picture takes what there is.
				if (this.#landAt !== null) for (const track of this.#tracks.values()) this.#updated(track);
				break;
			case "error":
				this.#set("failed", event.data.value);
				break;
			default: {
				const _exhaustive: never = event.data;
				throw new Error(`Unknown event ${String(_exhaustive)}`);
			}
		}
	}

	#updated(track: Track): void {
		const buffer = track.buffer;
		if (this.#tracks.get(track.id) !== track) return;
		const arrived = buffer && !track.landed && !track.clearing && buffer.buffered.length > 0;
		if (arrived && !this.#awaited(track, buffer)) {
			track.landed = true;
			const first = buffer.buffered.start(0);
			const { video } = track;
			video.playbackRate = this.#rate;
			if (this.#landing) {
				// The first picture after a start or a seek sets the playhead, unless the seek
				// named a moment and the video reaches it. Then it is the picture on show there.
				const wanted = this.#landAt;
				this.#landAt = null;
				let at = first;
				if (wanted !== null) {
					// The last picture before that moment, which may sit on the far side of a gap,
					// or the one that follows it.
					const ranges = bufferedRanges(buffer);
					const held = (ms: number | undefined) => ms !== undefined && covers(ranges, ms / 1000, 0);
					const index = frameAt(track.frames, wanted * 1000);
					const start = track.frames[index];
					const after = this.#landAfter ? track.frames[index + 1] : undefined;
					if (after !== undefined && held(after)) at = (after + INTO_FRAME_MS) / 1000;
					else if (start !== undefined && held(start)) at = (start + INTO_FRAME_MS) / 1000;
					else if (!this.#landAfter) this.#floor = track.frames[0] ?? null;
				}
				this.#landing = false;
				this.#moves++;
				this.#master = track.id;
				this.#time = at;
				video.currentTime = at;
				if (this.#paused) {
					this.#listener.onTime(Math.round(at * 1000));
					this.#set("paused");
					if (wanted !== null) this.#confirm(track, this.#landAfter ? 1 : -1, at);
				} else {
					video.play().catch(() => undefined);
				}
			} else {
				// A later track joins the playhead, or waits on its first picture until it gets there.
				const time = this.#lead()?.video.currentTime ?? this.#time;
				video.currentTime = covers(bufferedRanges(buffer), time) ? time : first;
				this.#align(time);
			}
		}
		this.#pump(track);
	}

	/**
	 * True while a seek that is to land on one moment still waits for this track's video to reach
	 * it. The server sends on to that moment, past it, or says the footage has ended.
	 */
	#awaited(track: Track, buffer: SourceBuffer): boolean {
		const wanted = this.#landAt;
		if (!this.#landing || wanted === null) return false;
		const { buffered } = buffer;
		// The picture after the moment needs a little more than the moment itself.
		const reach = wanted + (this.#landAfter ? 0.5 : 0);
		if (!this.#ended && buffered.end(buffered.length - 1) <= reach) return true;
		// On a wall, a camera with nothing before that moment leaves the landing to one that has.
		const before = (other: Track) => (other.frames[0] ?? Number.POSITIVE_INFINITY) <= wanted * 1000;
		return !before(track) && [...this.#tracks.values()].some(before);
	}

	#pump(track: Track): void {
		const buffer = track.buffer;
		if (!buffer || buffer.updating) return;
		if (track.clearing) {
			// The flag stays up until the buffer is seen empty. An append that ended just before
			// the seek reports in after the removal has begun, with the old video still there, and
			// the track would land on it.
			if (buffer.buffered.length > 0) {
				buffer.remove(0, Number.POSITIVE_INFINITY);
				return;
			}
			track.clearing = false;
		}
		const ranges = bufferedRanges(buffer);
		const oldest = ranges[0]?.[0];
		const cut = trimPoint(ranges, track.video.currentTime, KEEP);
		if (oldest !== undefined && cut !== null) {
			buffer.remove(oldest, cut);
			dropFramesBefore(track.frames, cut * 1000);
			return;
		}
		if (track.queue.length === 0) return;
		const data = new Uint8Array(track.queue.reduce((sum, part) => sum + part.byteLength, 0));
		let offset = 0;
		for (const part of track.queue) {
			data.set(part, offset);
			offset += part.byteLength;
		}
		track.queue = [];
		try {
			buffer.appendBuffer(data);
		} catch {
			this.#set("failed", "This browser could not take the video.");
		}
	}

	/**
	 * The track that sets the playhead. When it left the screen, the next one with footage at the
	 * playhead takes over from there. Null when no track has a picture yet.
	 */
	#lead(): Track | null {
		const current = this.#master === null ? undefined : this.#tracks.get(this.#master);
		if (current?.landed) return current;
		const landed = [...this.#tracks.values()].filter((track) => track.landed);
		const next = landed.find((t) => covers(bufferedRanges(t.buffer), this.#time)) ?? landed[0];
		if (!next) return null;
		this.#master = next.id;
		if (Math.abs(next.video.currentTime - this.#time) > DRIFT) {
			if (covers(bufferedRanges(next.buffer), this.#time)) next.video.currentTime = this.#time;
		}
		if (!this.#paused && this.#state !== "ended") next.video.play().catch(() => undefined);
		return next;
	}

	/**
	 * The moment on the picture right now. The watch reports it five times a second, which at 8x
	 * is a second and a half of footage. Null while nothing has landed after a start or a seek.
	 */
	now(): number | null {
		if (this.#landing || this.#master === null) return null;
		const lead = this.#tracks.get(this.#master);
		return lead?.landed ? Math.min(DAY_MS, Math.round(lead.video.currentTime * 1000)) : null;
	}

	/** Puts every track with footage at `time` in step with it, and parks the rest. */
	#align(time: number): void {
		for (const track of this.#tracks.values()) {
			if (track.id === this.#master || !track.landed) continue;
			const { video } = track;
			if (!covers(bufferedRanges(track.buffer), time)) {
				if (!video.paused) video.pause();
				continue;
			}
			if (this.#paused) this.#hold(track, time);
			else if (Math.abs(video.currentTime - time) > DRIFT) video.currentTime = time;
			if (video.playbackRate !== this.#rate) video.playbackRate = this.#rate;
			const running = !this.#paused && this.#state !== "ended";
			if (running && video.paused) video.play().catch(() => undefined);
		}
		this.#report();
	}

	/**
	 * Puts a track that came to rest on another picture than the held one back on it. Safari
	 * drops a move that comes while the track is still on its way to the picture before, so a
	 * second step pressed soon after the first left some tiles of a wall one picture behind.
	 */
	#hold(track: Track, time: number): void {
		const { video } = track;
		if (video.seeking || Math.abs(video.currentTime - time) <= HELD_DRIFT) return;
		// One that will not go there is left alone after a few tries, not sent again for good.
		if (track.resent?.time !== time) track.resent = { time, tries: 0 };
		if (track.resent.tries >= HELD_TRIES) return;
		track.resent.tries++;
		video.currentTime = time;
	}

	#report(): void {
		const covered = new Map<number, boolean>();
		for (const track of this.#tracks.values()) {
			covered.set(track.key, covers(bufferedRanges(track.buffer), this.#time));
		}
		const text = [...covered].map(([key, on]) => `${key}:${on ? 1 : 0}`).join(",");
		if (text === this.#covered) return;
		this.#covered = text;
		this.#listener.onCover?.(covered);
	}

	/** Every track with footage there goes to `time`, and the first of them leads. */
	#jump(time: number): void {
		const there = [...this.#tracks.values()].filter(
			(track) => track.landed && covers(bufferedRanges(track.buffer), time),
		);
		if (there[0]) this.#master = there[0].id;
		for (const track of there) track.video.currentTime = time;
		this.#time = time;
		this.#moves++;
		// The one that leads from here was parked while another led, and nothing else starts it.
		if (!this.#paused && this.#state !== "ended") there[0]?.video.play().catch(() => undefined);
		// Say where the jump landed now. Until the next watch the clock, and anything that
		// reads it like a camera step or a skip, would still be at the old spot.
		this.#listener.onTime(Math.min(DAY_MS, Math.round(time * 1000)));
	}

	#watch(): void {
		if (this.#landing) {
			this.#pace(false, 0, 0);
			return;
		}
		const lead = this.#lead();
		if (!lead) {
			// Every camera with a picture left. The next to arrive sets the playhead.
			this.#landing = true;
			return;
		}
		const buffer = lead.buffer;
		if (!buffer || buffer.updating) return;
		const video = lead.video;
		const time = video.currentTime;
		this.#time = time;
		const ms = Math.min(DAY_MS, Math.round(time * 1000));
		this.#say({ type: "at", ms });
		this.#listener.onTime(ms);
		const stalled = !video.paused && video.readyState < 3;
		// Held on one picture, the last of a stretch is as good as any. Playing, the playhead is
		// about to run out of it, so the jump to the next stretch comes a little early.
		const margin = stalled ? STALLED_MARGIN : this.#paused ? 0 : undefined;
		const ranges = bufferedRanges(buffer);
		if (!covers(ranges, time, margin)) {
			// This camera has nothing here. Another that does takes the lead without a jump.
			const other = [...this.#tracks.values()].find(
				(track) =>
					track.id !== lead.id && track.landed && covers(bufferedRanges(track.buffer), time),
			);
			if (other) {
				this.#master = other.id;
				if (!this.#paused && other.video.paused) other.video.play().catch(() => undefined);
			} else {
				const all = [...this.#tracks.values()]
					.flatMap((track) => bufferedRanges(track.buffer))
					.toSorted((a, b) => a[0] - b[0]);
				const next = nextRange(all, time, margin);
				if (next !== null) {
					this.#jump(next);
					return;
				}
			}
		}
		this.#align(time);
		const end = Math.max(
			0,
			...[...this.#tracks.values()].flatMap((t) => bufferedRanges(t.buffer).map(([, e]) => e)),
		);
		if (this.#paused || this.#state === "ended") {
			this.#pace(false, ahead(ranges, time), end);
			return;
		}
		const leader = this.#lead()?.video ?? video;
		if (this.#ended && time >= end - (margin ?? 0.15)) {
			for (const track of this.#tracks.values()) track.video.pause();
			// The playhead may have been caught a picture or two short of the end. The footage
			// ends on its last picture, and a step back from here counts from that one.
			const last = lead.frames.at(-1);
			if (last !== undefined && last > time * 1000) this.#show((last + INTO_FRAME_MS) / 1000);
			this.#set("ended");
			this.#pace(false, 0, end);
			return;
		}
		if (leader.readyState >= 3 && !leader.paused) {
			this.#stalls = 0;
			this.#set("playing");
		} else if (++this.#stalls >= STALL_WATCHES) {
			this.#set("buffering");
		}
		this.#pace(!this.#ended, ahead(ranges, time), end);
		if (leader === video)
			this.#unstick(video, time, stalled && covers(ranges, time, STALLED_MARGIN));
	}

	#pace(running: boolean, lead: number, end: number): void {
		this.#listener.onPace?.({
			lead,
			end,
			bytes: this.#bytes,
			running,
			rate: this.#rate,
			tracks: this.#tracks.size,
			moves: this.#moves,
		});
	}

	/**
	 * Chrome can stop on the first picture after a jump over a gap, with seconds of video ahead
	 * of it, and stay there for good. It did so with the demo recorder, when the jump came right
	 * after the few pictures a recorder sends first. Sent a millisecond on, it plays more often
	 * than not. `held` says the leader stands like that now.
	 */
	#unstick(video: HTMLVideoElement, time: number, held: boolean): void {
		// On its way somewhere, it says nothing yet about the last try.
		if (video.seeking) return;
		const stuck = this.#stuck;
		if (!held) {
			this.#stuck = null;
			return;
		}
		if (!stuck || Math.abs(time - stuck.time) > 0.05) {
			this.#stuck = { time, watches: 1, tries: 0 };
			return;
		}
		stuck.watches++;
		if (stuck.tries >= STUCK_TRIES || stuck.watches < STUCK_WATCHES) return;
		stuck.tries++;
		stuck.watches = 0;
		stuck.time = time + NUDGE;
		video.currentTime = stuck.time;
	}
}
