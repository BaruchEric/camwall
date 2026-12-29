import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type CameraId, MAX_CLIP_MS, type Quality } from "@/shared/schema";
import { api } from "@/web/lib/api";
import { fileName, saveFile } from "@/web/lib/snapshot";
import { clockText, type Moment } from "@/web/lib/timeline";

/** Where a clip starts and ends on one day. Either end may still be missing. */
export type ClipMarks = { day: string; from: number | null; to: number | null };

/** A mark on another day starts over, and one that would turn the clip around drops the other. */
export function markClip(
	marks: ClipMarks | null,
	end: "from" | "to",
	{ day, ms }: Moment,
): ClipMarks {
	const same = marks?.day === day ? marks : { day, from: null, to: null };
	return end === "from"
		? { day, from: ms, to: same.to !== null && same.to > ms ? same.to : null }
		: { day, from: same.from !== null && same.from < ms ? same.from : null, to: ms };
}

export function lengthText(ms: number): string {
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	if (minutes === 0) return `${seconds} s`;
	return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
}

export type ClipState =
	| { ready: true; from: number; to: number; text: string }
	| { ready: false; text: string };

/** What the clip bar says, and whether there is a clip to save yet. */
export function clipState({ from, to }: ClipMarks): ClipState {
	if (from === null) return { ready: false, text: `Ends ${clockText(to ?? 0)}. Mark the start.` };
	if (to === null) return { ready: false, text: `Starts ${clockText(from)}. Mark the end.` };
	const text = `${clockText(from)} to ${clockText(to)}, ${lengthText(to - from)}`;
	if (to - from > MAX_CLIP_MS) {
		return { ready: false, text: `${text}. A clip can be ${lengthText(MAX_CLIP_MS)} at most.` };
	}
	return { ready: true, from, to, text };
}

export type ClipTool = {
	marks: ClipMarks | null;
	saving: boolean;
	mark: (end: "from" | "to", moment: Moment | null) => void;
	/** Forgets the marks, and stops a clip that is still being saved. */
	clear: () => void;
	save: (camera: { id: CameraId; name: string }, quality: Quality) => void;
};

/** Holds the marks above the playback views, so they survive a move between wall and camera. */
export function useClip(say: (text: string) => void): ClipTool {
	const [marks, setMarks] = useState<ClipMarks | null>(null);
	const [saving, setSaving] = useState(false);
	const request = useRef<AbortController | null>(null);
	const sayNow = useRef(say);
	sayNow.current = say;

	useEffect(() => () => request.current?.abort(), []);

	const mark = useCallback((end: "from" | "to", moment: Moment | null) => {
		if (moment) setMarks((current) => markClip(current, end, moment));
	}, []);

	const clear = useCallback(() => {
		request.current?.abort();
		setMarks(null);
	}, []);

	const save = useCallback(
		(camera: { id: CameraId; name: string }, quality: Quality) => {
			const state = marks && clipState(marks);
			if (!marks || !state?.ready || request.current) return;
			const { from, to } = state;
			const control = new AbortController();
			request.current = control;
			setSaving(true);
			api
				.replayClip({ camera: camera.id, day: marks.day, from, to, quality }, control.signal)
				.then(
					({ file, ms }) => {
						if (control.signal.aborted) return;
						saveFile(file, `${fileName(camera.name, { day: marks.day, ms: from })}.mp4`);
						sayNow.current(`Clip saved, ${lengthText(ms)} long`);
					},
					(error: unknown) => {
						if (control.signal.aborted) return;
						sayNow.current(error instanceof Error ? error.message : "Saving the clip failed");
					},
				)
				.finally(() => {
					request.current = null;
					setSaving(false);
				});
		},
		[marks],
	);

	return useMemo(() => ({ marks, saving, mark, clear, save }), [marks, saving, mark, clear, save]);
}
