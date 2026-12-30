import {
	changedCells,
	MOTION_CELLS,
	MOTION_HEIGHT,
	MOTION_PICTURE_BYTES,
	MOTION_WIDTH,
} from "@/shared/motion";

/**
 * When something last moved on each tile of a wall. A wall on a slow link plays only some of
 * its tiles, and these times choose them: the ones where something went on most lately.
 */

/** How often each playing tile's picture is looked at, in milliseconds. */
const LOOK_MS = 1000;
/** A tile's first looks only learn which squares never rest: a clock in a corner, a fan, a tree. */
const LEARNING = 4;
/** A square that changed in more than this share of the looks lately never rests. */
const RESTLESS = 0.3;
/** What the newest look counts for in that share. */
const NEWEST = 0.1;
/**
 * Squares that have to change between two looks for it to count as movement. A quiet camera
 * shows up to three now and then: grain, a reflection, a leaf.
 */
const REAL_SQUARES = 4;
/** Footage this many seconds from the last look is another scene. A seek is not movement. */
const SAME_SCENE_S = 20;
/** A tile not looked at for this long was waiting, and its old picture is not compared. */
const WAITED_MS = 4000;
/** The tiles are looked at in this many rounds a second, so no round takes long. */
const ROUNDS = 8;

type Seen = {
	grey: Uint8Array | null;
	/** Where in the footage that picture is, in seconds. */
	time: number;
	/** For each square, the share of the looks lately that it changed in. */
	restless: Float32Array;
	looks: number;
	/** When something last moved on it, or 0. */
	moved: number;
	/** When it was last looked at, which is when it last played. */
	at: number;
};

export class Moving {
	#tiles = new Map<number, Seen>();

	/**
	 * Takes a look at a tile: its picture as the search for movement cuts it, small and grey,
	 * and where in the footage it is, in seconds.
	 */
	look(index: number, grey: Uint8Array, time: number, now: number): void {
		let seen = this.#tiles.get(index);
		if (!seen) {
			seen = {
				grey: null,
				time: 0,
				restless: new Float32Array(MOTION_CELLS),
				looks: 0,
				moved: 0,
				at: now,
			};
			this.#tiles.set(index, seen);
		}
		const before = now - seen.at > WAITED_MS ? null : seen.grey;
		const apart = time - seen.time;
		seen.grey = grey;
		seen.time = time;
		seen.at = now;
		// The same picture again says nothing, and neither does footage from somewhere else.
		if (!before || apart <= 0 || apart > SAME_SCENE_S) return;
		const cells = changedCells(before, grey);
		const learning = seen.looks < LEARNING;
		seen.looks++;
		let fresh = 0;
		for (let cell = 0; cell < MOTION_CELLS; cell++) {
			const changed = cells !== null && (((cells[cell >> 3] ?? 0) >> (cell & 7)) & 1) === 1;
			const share = seen.restless[cell] ?? 0;
			if (changed && share < RESTLESS) fresh++;
			seen.restless[cell] = learning
				? Math.max(share, changed ? 0.5 : 0)
				: share + ((changed ? 1 : 0) - share) * NEWEST;
		}
		if (!learning && fresh >= REAL_SQUARES) seen.moved = now;
	}

	/** When something last moved on a tile, in milliseconds, or 0 if nothing has been seen to. */
	moved(index: number): number {
		return this.#tiles.get(index)?.moved ?? 0;
	}

	/** When a tile last played, or 0 if it never has. */
	played(index: number): number {
		return this.#tiles.get(index)?.at ?? 0;
	}
}

/** What a video shows, as the small grey picture two looks are compared on. Null before it has one. */
export function greyPicture(
	video: HTMLVideoElement,
	context: CanvasRenderingContext2D,
): Uint8Array | null {
	if (video.readyState < 2 || video.videoWidth === 0) return null;
	context.drawImage(video, 0, 0, MOTION_WIDTH, MOTION_HEIGHT);
	const { data } = context.getImageData(0, 0, MOTION_WIDTH, MOTION_HEIGHT);
	const grey = new Uint8Array(MOTION_PICTURE_BYTES);
	for (let i = 0, at = 0; i < MOTION_PICTURE_BYTES; i++, at += 4) {
		grey[i] = ((data[at] ?? 0) * 77 + (data[at + 1] ?? 0) * 150 + (data[at + 2] ?? 0) * 29) >> 8;
	}
	return grey;
}

/**
 * Looks at each playing tile about once a second until the function it returns is called.
 * `tiles` says which play now, and `video` gives a tile's picture.
 */
export function watchMoving(
	moving: Moving,
	tiles: () => readonly number[],
	video: (index: number) => HTMLVideoElement | null,
): () => void {
	const canvas = document.createElement("canvas");
	canvas.width = MOTION_WIDTH;
	canvas.height = MOTION_HEIGHT;
	const context = canvas.getContext("2d", { willReadFrequently: true });
	if (!context) return () => undefined;
	let turn = 0;
	const timer = setInterval(() => {
		const playing = tiles();
		if (document.hidden || playing.length === 0) return;
		for (let i = Math.ceil(playing.length / ROUNDS); i > 0; i--) {
			const index = playing[turn++ % playing.length];
			const picture = index === undefined ? null : video(index);
			if (index === undefined || !picture || picture.paused || picture.seeking) continue;
			const grey = greyPicture(picture, context);
			if (grey) moving.look(index, grey, picture.currentTime, performance.now());
		}
	}, LOOK_MS / ROUNDS);
	return () => clearInterval(timer);
}
