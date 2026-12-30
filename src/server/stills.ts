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
import { clipFile, findParameterSets, samplePayload } from "@/server/fmp4";
import { nextRecorded, STUCK_PULLS } from "@/server/replay";
import type { DayRange } from "@/shared/schema";
import { STILLS, stillSlot } from "@/shared/stills";

/** Pulls out at once: a second of footage to begin with, which usually holds a key frame. */
const FIRST_PULLS = 60;
/** And once that second had none, as many as a clip uses. */
const MAX_OWED = 120;
/**
 * The recorder's timeline is by the minute, and a camera that records on motion may have only
 * the last seconds of one. So a search reads past the whole minute before it moves on.
 */
const SEARCH_MS = 65_000;
/** The same limit on the wall clock, for a recorder that has stopped moving. */
const WAIT_MS = 5000;
/** Places to look in one slot before calling it empty. */
const SEARCHES = 3;
/** How long a file shows its one picture. Only a decoder that wants a length cares. */
const PICTURE_MS = 1000;

export type Still = { slot: number; picture: { ms: number; mp4: Buffer } | null };

export type StillsSource = DayRange & {
	address: RecorderAddress;
	channel: number;
	day: string;
	/** Aborts when whoever asked has gone. */
	signal: AbortSignal;
};

/** The first picture of each slot, in order, as the recorder hands them over. */
export async function* readStills(source: StillsSource): AsyncGenerator<Still> {
	const { address, channel, day, signal } = source;
	const spans = (await readChannelSpans(address, day, [channel])).get(channel) ?? [];
	const slots = Array.from({ length: STILLS }, (_, slot) => stillSlot(source, slot));
	const first = nextRecorded(spans, source.from);
	if (first === null || first >= source.to) {
		for (const slot of slots.keys()) yield { slot, picture: null };
		return;
	}
	signal.throwIfAborted();
	const connection = await DvrConnection.open(address);
	try {
		const id = await dateId(connection, day);
		// The small stream: a still is a thumbnail, and 24 big key frames are 5 MB.
		const target: ReplayTarget = { id, channels: [channel], quality: "sub" };
		await openReplay(connection, target, first);
		for (const [slot, { from, to }] of slots.entries()) {
			let frame: VideoFrame | null = null;
			let at = nextRecorded(spans, from);
			for (let i = 0; i < SEARCHES && !frame && at !== null && at < to; i++) {
				signal.throwIfAborted();
				const until = Math.min(to, at + SEARCH_MS);
				frame = await keyFrame(connection, target, { from: at, to: until, signal });
				at = nextRecorded(spans, until);
			}
			yield { slot, picture: frame && picture(frame) };
		}
	} finally {
		connection.close();
	}
}

function picture(frame: VideoFrame): Still["picture"] {
	const sets = findParameterSets(frame.data);
	if (!sets) return null;
	const info = { ...sets, width: frame.width, height: frame.height };
	const sample = { payload: samplePayload(frame.data), duration: PICTURE_MS, key: true };
	return { ms: frame.ms, mp4: Buffer.concat(clipFile(info, [sample])) };
}

/** Sends the recorder to `from` and answers with the first key frame before `to`, if there is one. */
async function keyFrame(
	connection: DvrConnection,
	target: ReplayTarget,
	{ from, to, signal }: DayRange & { signal: AbortSignal },
): Promise<VideoFrame | null> {
	// Until the recorder confirms the move, frames are still from the last spot.
	connection.onPush = () => undefined;
	await moveReplay(connection, target, from);
	return new Promise((resolve, reject) => {
		let owed = 0;
		let answered = 0;
		let clock = from;
		let stuck = 0;

		const finish = (settle: () => void) => {
			clearTimeout(limit);
			signal.removeEventListener("abort", gone);
			connection.onPush = () => undefined;
			connection.onClose = () => undefined;
			settle();
		};
		const found = (frame: VideoFrame | null) => finish(() => resolve(frame));
		const gone = () => finish(() => reject(new Error("The viewer left")));
		const pull = (upTo: number) => {
			while (owed < upTo) {
				connection.send(REPLAY, Code.pull);
				owed++;
			}
		};

		connection.onClose = (reason) => finish(() => reject(new Error(reason)));
		connection.onPush = (message) => {
			if (message.type === REPLAY && message.code === Code.pull) {
				owed--;
				answered++;
				const { ms } = parseStatus(message.body);
				stuck = ms === clock ? stuck + 1 : 0;
				clock = ms;
				if (clock >= to || stuck >= STUCK_PULLS) found(null);
				else pull(answered < FIRST_PULLS ? FIRST_PULLS : MAX_OWED);
				return;
			}
			const frame = parseVideo(message);
			if (!frame?.key || frame.channel !== target.channels[0]) return;
			// A recorder that was just moved starts on the key frame before the moment, which is
			// the slot before this one's, or the end of an older recording.
			if (frame.ms < from) return;
			found(frame.ms < to ? frame : null);
		};

		const limit = setTimeout(() => found(null), WAIT_MS);
		signal.addEventListener("abort", gone, { once: true });
		if (signal.aborted) gone();
		else pull(FIRST_PULLS);
	});
}
