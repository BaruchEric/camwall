import { useCallback, useMemo, useRef } from "react";
import type { Bookmark, CameraId } from "@/shared/schema";
import { api } from "@/web/lib/api";
import { clockText, type Moment } from "@/web/lib/timeline";

/** The footage shot last comes first, the order the list shows. */
export function newestFirst(list: readonly Bookmark[]): Bookmark[] {
	return [...list].sort((a, b) => b.day.localeCompare(a.day) || b.ms - a.ms);
}

/** What a timeline shows: these cameras' bookmarks on one day. */
export function bookmarksOn(
	list: readonly Bookmark[],
	day: string | null,
	cameras: readonly CameraId[],
): Bookmark[] {
	return list.filter((item) => item.day === day && cameras.includes(item.camera));
}

/** The bookmark nearest to a moment, if one is within `reach` milliseconds of it. */
export function bookmarkNear(
	list: readonly Bookmark[],
	ms: number,
	reach: number,
): Bookmark | null {
	let best: Bookmark | null = null;
	for (const item of list) {
		const away = Math.abs(item.ms - ms);
		if (away <= reach && (best === null || away < Math.abs(best.ms - ms))) best = item;
	}
	return best;
}

export type BookmarkTool = {
	list: readonly Bookmark[];
	add: (camera: { id: CameraId; name: string }, moment: Moment, note: string) => void;
	note: (id: string, text: string) => void;
	remove: (id: string) => void;
};

/**
 * The bookmarks every device shares. Each change goes to the server, and the list it answers
 * with replaces the one shown, so another device's bookmarks turn up along the way.
 */
export function useBookmarks(
	list: readonly Bookmark[],
	onChange: (list: Bookmark[]) => void,
	say: (text: string) => void,
): BookmarkTool {
	const changed = useRef(onChange);
	changed.current = onChange;
	const sayNow = useRef(say);
	sayNow.current = say;

	const send = useCallback((request: Promise<Bookmark[]>, done: string | null) => {
		request.then(
			(next) => {
				changed.current(next);
				if (done) sayNow.current(done);
			},
			(error: unknown) =>
				sayNow.current(error instanceof Error ? error.message : "The bookmark was not saved"),
		);
	}, []);

	const add = useCallback(
		(camera: { id: CameraId; name: string }, { day, ms }: Moment, note: string) => {
			const at = Math.round(ms);
			send(
				api.addBookmark({ camera: camera.id, day, ms: at, note }),
				`Bookmarked ${clockText(at)} on ${camera.name}`,
			);
		},
		[send],
	);
	const note = useCallback(
		(id: string, text: string) => send(api.noteBookmark(id, text), null),
		[send],
	);
	const remove = useCallback(
		(id: string) => send(api.removeBookmark(id), "Bookmark deleted"),
		[send],
	);

	return useMemo(() => ({ list, add, note, remove }), [list, add, note, remove]);
}
