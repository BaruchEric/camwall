import { useEffect, useState } from "react";
import type { CameraId, DayRange } from "@/shared/schema";
import { STILLS } from "@/shared/stills";
import { api } from "@/web/lib/api";
import { lengthText } from "@/web/lib/clip";

/** A picture and when it was taken, null where nothing was recorded, or missing until it comes. */
export type Still = { ms: number; src: string } | null;

type Found = ReadonlyMap<number, Still>;
type Reading = { key: string; found: Found; problem: string | null };
const NONE: Found = new Map();

export type Stills = {
	found: Found;
	loading: boolean;
	problem: string | null;
	retry: () => void;
};

/** Stills closer together than this are near enough: picking one plays it. */
const NEAR_MS = 60_000;
const DECODE_MS = 5000;
const DRAW_TRIES = 100;
const DRAW_WAIT_MS = 20;
/** Keeps a thumbnail small in memory and still sharp on a dense screen. */
const JPEG_QUALITY = 0.8;

export const canNarrow = ({ from, to }: DayRange) => (to - from) / STILLS > NEAR_MS;

/** "14:00 to 15:00". The day ends at 24:00, and seconds show only when an end has them. */
export function rangeText({ from, to }: DayRange): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	const seconds = [from, to].some((ms) => Math.floor(ms / 1000) % 60 !== 0);
	const text = (ms: number) => {
		const total = Math.floor(ms / 1000);
		const parts = [Math.floor(total / 3600), Math.floor(total / 60) % 60];
		return (seconds ? [...parts, total % 60] : parts).map(pad).join(":");
	};
	return `${text(from)} to ${text(to)}`;
}

/** "one an hour", "one every 2 min 30 s". */
export function everyText({ from, to }: DayRange): string {
	const step = (to - from) / STILLS;
	return step === 3_600_000 ? "one an hour" : `one every ${lengthText(step)}`;
}

/**
 * Turns a one-picture MP4 into an image, through a video element that is never on the page. A
 * seek brings the picture up without playing. Safari's engine sometimes says it is there a moment
 * before it is, and then draws nothing, so this looks at what it drew.
 */
async function decode(video: HTMLVideoElement, mp4: string): Promise<string> {
	const bytes = Uint8Array.from(atob(mp4), (char) => char.charCodeAt(0));
	const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
	try {
		await new Promise<void>((resolve, reject) => {
			const failed = () => reject(new Error("This browser could not show the stills"));
			const timer = setTimeout(failed, DECODE_MS);
			video.onloadedmetadata = () => {
				video.currentTime = video.duration / 2;
			};
			video.onseeked = () => {
				clearTimeout(timer);
				resolve();
			};
			video.onerror = () => {
				clearTimeout(timer);
				failed();
			};
			video.src = url;
			video.load();
		});
		const canvas = document.createElement("canvas");
		canvas.width = video.videoWidth;
		canvas.height = video.videoHeight;
		const context = canvas.getContext("2d", { willReadFrequently: true });
		for (let tries = 0; context && tries < DRAW_TRIES; tries++) {
			context.drawImage(video, 0, 0);
			// Nothing drawn leaves the canvas clear, which no video picture is.
			if (context.getImageData(0, 0, 1, 1).data[3] === 255) {
				return canvas.toDataURL("image/jpeg", JPEG_QUALITY);
			}
			await new Promise((resolve) => setTimeout(resolve, DRAW_WAIT_MS));
		}
		throw new Error("This browser could not show the stills");
	} finally {
		URL.revokeObjectURL(url);
	}
}

/**
 * The stills of one stretch, filling in as they come. Finished sets are kept until this closes,
 * so stepping back out to a wider stretch is instant.
 */
export function useStills(camera: CameraId, day: string | null, { from, to }: DayRange): Stills {
	const key = [camera, day, from, to].join("|");
	const [kept] = useState(() => new Map<string, Found>());
	/** What has come so far, and for which set, so one set's pictures never show as another's. */
	const [reading, setReading] = useState<Reading>({ key, found: NONE, problem: null });
	const [attempt, setAttempt] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` reads again on purpose
	useEffect(() => {
		if (day === null || kept.has(key)) return;
		const leaving = new AbortController();
		let found = NONE;
		const read = async () => {
			setReading({ key, found, problem: null });
			const video = document.createElement("video");
			video.muted = true;
			video.playsInline = true;
			video.preload = "auto";
			for await (const { slot, picture } of api.replayStills(
				{ camera, day, from, to },
				leaving.signal,
			)) {
				const still = picture && { ms: picture.ms, src: await decode(video, picture.mp4) };
				if (leaving.signal.aborted) return;
				found = new Map(found).set(slot, still);
				if (found.size === STILLS) kept.set(key, found);
				setReading({ key, found, problem: null });
			}
			if (found.size < STILLS) throw new Error("The stills stopped coming");
		};
		read().catch((error: unknown) => {
			if (leaving.signal.aborted) return;
			const problem = error instanceof Error ? error.message : "The stills stopped coming";
			setReading({ key, found, problem });
		});
		return () => leaving.abort();
	}, [key, attempt, kept]);

	const found = kept.get(key) ?? (reading.key === key ? reading.found : NONE);
	const problem = reading.key === key ? reading.problem : null;
	return {
		found,
		loading: found.size < STILLS && problem === null,
		problem,
		retry: () => setAttempt((value) => value + 1),
	};
}
