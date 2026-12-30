/**
 * How many of a wall's pictures play when its video arrives slower than it plays, and which. A
 * wall that cannot keep up stops and starts on every tile. With fewer of them the rest play
 * smoothly, and the others wait on their last picture until there is room for them again.
 */

/** One reading of a wall in playback. The player takes one five times a second. */
export type Pace = {
	/** Seconds of video held ahead of the playhead. */
	lead: number;
	/** Where the newest video held ends, in seconds after midnight. */
	end: number;
	/** Bytes of video that have arrived on this connection. */
	bytes: number;
	/** Playing or trying to: not paused, not at the end of the footage, not waiting on a seek. */
	running: boolean;
	rate: number;
	/** Pictures that play. */
	tracks: number;
	/** Counts each seek, each jump over a gap and each change of cameras. */
	moves: number;
};

/** The wall the readings come from. */
export type PaceWall = {
	/** Pictures that would play with no limit. */
	wanted: number;
	/** They play the big stream by Auto's choice, so the small one is there to fall back on. */
	big: boolean;
};

/** Seconds of video ahead of the playhead, at the speed it plays. Under this it is about to stop. */
const SHORT_S = 1;
/** A wall that ran short this long ago, and has not filled its lead since, is judged by its speed. */
const SHORT_MS = 6000;
/** Seconds ahead that say the video keeps up. The server sends six and then waits. */
const FULL_S = 4;
/** Video that arrives this many times faster than it plays is filling the lead, if slowly. */
const FILLING = 1.03;
/** The share of what arrived that the pictures kept may need, so the lead can grow again. */
const ROOM = 0.9;
/** One reading can be wrong, so a wall never loses more than this share of its pictures at once. */
const LEAST_SPEED = 0.25;
/**
 * Pictures come back after the lead has held this long, a quarter as many again each time. The
 * ones let in are those that waited longest, so each try is also a look at what they show.
 */
const WAIT_MS = 20_000;
const STEP = 0.25;
/** After a try that failed the wait doubles, up to this. */
const MAX_WAIT_MS = 60_000;
/**
 * Pictures let back in that the link cannot carry run the lead down. Once it has been under
 * this many seconds for a second they go again, before the wall stops for them.
 */
const SAGGED_S = 3;
const SAGGED_MS = 1000;
/** A lead this much lower at the end of a wait than at its start is running down. */
const SAG_S = 0.5;
/** Readings further apart than this are from a tab that slept, and measure nothing. */
const STALE_MS = 2000;

export class Shedder {
	/** The most pictures that may play. Null is all of them. */
	limit: number | null = null;
	/** Auto plays the small stream, whatever the size of the tiles. */
	small = false;
	/** Since when the wall has been short of video, and what it held then. */
	#short: { at: number; end: number; bytes: number } | null = null;
	/** Since when the lead has been full, and how long it was then. */
	#full: { at: number; left: number } | null = null;
	/** Since when the lead of pictures on trial has been low. */
	#sagged: number | null = null;
	#tracks = 0;
	#rate = 1;
	#moves = 0;
	#last = 0;
	#wait = WAIT_MS;
	/** How many played before the last were let in, until the link has shown it carries them. */
	#before: number | null = null;
	/** A count of pictures that proved too many. The next try stops one short of it. */
	#top: number | null = null;

	/** Takes a reading at `now`, in milliseconds. True when `limit` or `small` changed. */
	take(pace: Pace, now: number, wall: PaceWall): boolean {
		const slept = now - this.#last > STALE_MS;
		this.#last = now;
		const same =
			pace.tracks === this.#tracks && pace.rate === this.#rate && pace.moves === this.#moves;
		if (slept || !same || !pace.running || pace.tracks === 0) {
			// Cameras that just joined have no video yet, and a seek empties every picture. Neither
			// says anything about the link.
			this.#tracks = pace.tracks;
			this.#rate = pace.rate;
			this.#moves = pace.moves;
			this.#short = null;
			this.#full = null;
			this.#sagged = null;
			return false;
		}
		const left = pace.lead / pace.rate;
		if (left < FULL_S) {
			this.#full = null;
			// A wall that ran short stays so until its lead is full again. One that stops to wait
			// for video holds a second or two of it each time it starts, and is no better off.
			if (left < SHORT_S || this.#short) return this.#whileShort(pace, now, wall);
			if (this.#before !== null && left < SAGGED_S) return this.#whileSagged(pace, now);
			this.#sagged = null;
			return false;
		}
		this.#short = null;
		this.#sagged = null;
		this.#full ??= { at: now, left };
		const full = this.#full;
		if (now - full.at < this.#wait) return false;
		this.#full = { at: now, left };
		// Still full, but less so than a wait ago: more plays than arrives. No more are let in.
		if (left < full.left - SAG_S) return false;
		// The lead held for a whole wait, so the link carries what plays now.
		if (this.#before !== null) {
			this.#before = null;
			this.#wait = WAIT_MS;
		}
		if (this.#top !== null && pace.tracks >= this.#top) this.#top = null;
		if (this.limit === null || this.limit >= wall.wanted) return false;
		return this.#raise(this.limit, wall);
	}

	#whileShort(pace: Pace, now: number, wall: PaceWall): boolean {
		this.#full = null;
		this.#sagged = null;
		this.#short ??= { at: now, end: pace.end, bytes: pace.bytes };
		const run = this.#short;
		if (now - run.at < SHORT_MS) return false;
		this.#short = null;
		const seconds = (now - run.at) / 1000;
		const speed = (pace.end - run.end) / (seconds * pace.rate);
		// No video at all is a recorder with no more to send, or a link that has gone, and fewer
		// pictures help neither. Video that fills the lead needs no help.
		if (pace.bytes === run.bytes || speed >= FILLING) return false;
		if (wall.big) {
			this.small = true;
			return true;
		}
		if (pace.tracks <= 1) return false;
		const share = Math.min(1, Math.max(LEAST_SPEED, speed)) * ROOM;
		this.#failed(pace.tracks);
		const before = this.limit;
		this.limit = Math.max(1, Math.min(pace.tracks - 1, Math.floor(pace.tracks * share)));
		return this.limit !== before;
	}

	#whileSagged(pace: Pace, now: number): boolean {
		this.#sagged ??= now;
		if (now - this.#sagged < SAGGED_MS) return false;
		this.#sagged = null;
		const back = this.#before;
		this.#failed(pace.tracks);
		if (back === null || back === this.limit) return false;
		this.limit = back;
		return true;
	}

	/** This many pictures were too many. A try that ends so makes the next one wait longer. */
	#failed(tracks: number): void {
		if (this.#before !== null) this.#wait = Math.min(this.#wait * 2, MAX_WAIT_MS);
		this.#before = null;
		this.#top = tracks;
	}

	#raise(from: number, wall: PaceWall): boolean {
		let next = from + Math.max(1, Math.round(from * STEP));
		const top = this.#top;
		if (top !== null && next >= top) next = Math.max(from + 1, top - 1);
		this.#before = from;
		this.limit = next >= wall.wanted ? null : next;
		return true;
	}
}

/** What is known of each tile's picture, to choose between them. Times are in milliseconds. */
export type Standing = {
	/** When something last moved on it, or 0 if nothing has been seen to. */
	moved: (index: number) => number;
	/** When it last played. The one that waited longest is let in first. */
	played: (index: number) => number;
};

/** Movement within the same ten seconds is as recent as each other. */
const AS_RECENT_MS = 10_000;
/** A tile nothing has moved on for this long shows nothing going on. */
const QUIET_MS = 60_000;
/** The share of the playing tiles that may give their place to waiting ones at one time. */
const TURN = 0.25;

/**
 * The tiles that play at `now` when only `limit` may, in the order of the page. A tile that
 * plays goes on playing while there is room. When there is less, those where something moved
 * longest ago wait. When there is more, those that waited longest come back, and some of the
 * quiet tiles give them their place too, so every waiting tile is looked in on within a few
 * turns. The selected tile always plays.
 */
export function tilesToPlay(
	was: readonly number[],
	tiles: readonly number[],
	limit: number | null,
	selected: number | null,
	standing: Standing,
	now: number,
): readonly number[] {
	if (limit === null || tiles.length <= limit) return tiles;
	const place = new Map(tiles.map((index, at) => [index, at]));
	const at = (index: number) => place.get(index) ?? 0;
	const still = (index: number) => Math.max(0, now - standing.moved(index));
	const age = (index: number) => Math.floor(still(index) / AS_RECENT_MS);
	const playing = new Set(was.filter((index) => place.has(index)));
	if (selected !== null && place.has(selected)) playing.add(selected);
	// The one still for longest first, and of two as still the one further down the page.
	const stillest = () =>
		[...playing]
			.filter((index) => index !== selected)
			.toSorted((a, b) => age(b) - age(a) || at(b) - at(a));
	while (playing.size > Math.max(limit, 1)) {
		const out = stillest()[0];
		if (out === undefined) break;
		playing.delete(out);
	}
	const waiting = tiles
		.filter((index) => !playing.has(index))
		.toSorted((a, b) => standing.played(a) - standing.played(b) || at(a) - at(b));
	const room = limit - playing.size;
	if (room > 0) {
		// Only a tile that has been looked at is known to be quiet.
		const turns = Math.min(Math.max(1, Math.round(limit * TURN)), waiting.length - room);
		const quiet = stillest().filter(
			(index) => standing.played(index) > 0 && still(index) > QUIET_MS,
		);
		for (const index of quiet.slice(0, turns)) playing.delete(index);
	}
	for (const index of waiting) {
		if (playing.size >= limit) break;
		playing.add(index);
	}
	return tiles.filter((index) => playing.has(index));
}
