import { z } from "zod";
import {
	AppState,
	type Bookmark,
	BookmarkList,
	CLIP_COUNT_HEADER,
	CLIP_LENGTH_HEADER,
	CLIP_SKIPPED_HEADER,
	type ClipRequest,
	type DiscoveredCamera,
	type DiscoverRequest,
	DiscoverResponse,
	type LoginChange,
	LoginNeeded,
	MotionLine,
	type MotionRequest,
	type NewBookmark,
	type NewCamera,
	type NewRecorder,
	ReplayDays,
	ReplaySpans,
	type StatePatch,
	StillLine,
	type StillsRequest,
} from "@/shared/schema";

const ErrorBody = z.object({ error: z.string() });

type Listener = () => void;
const lockedListeners = new Set<Listener>();

/** Tells `listener` whenever the server wants a password. Returns the way to stop. */
export function onLocked(listener: Listener): Listener {
	lockedListeners.add(listener);
	return () => void lockedListeners.delete(listener);
}

function problemIn(body: unknown, status: number): Error {
	if (status === 401 && LoginNeeded.safeParse(body).success) {
		for (const listener of lockedListeners) listener();
	}
	const parsed = ErrorBody.safeParse(body);
	return new Error(parsed.success ? parsed.data.error : `The server answered ${status}`);
}

async function call<T>({
	path,
	schema,
	init,
}: {
	path: string;
	schema: z.ZodType<T>;
	init?: RequestInit;
}): Promise<T> {
	const response = await fetch(path, init);
	const body: unknown = await response.json().catch(() => null);
	if (!response.ok) throw problemIn(body, response.status);
	return schema.parse(body);
}

const send = (method: string, body: unknown): RequestInit => ({
	method,
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify(body),
});

/** Safari can't loop over a stream directly, so this reads it by hand. */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			yield* lines;
			if (done) break;
		}
		if (pending !== "") yield pending;
	} finally {
		reader.cancel().catch(() => undefined);
	}
}

/** An answer that comes one line of JSON at a time. A line with an error ends it. */
async function* stream<T extends object>({
	path,
	schema,
	body,
	signal,
}: {
	path: string;
	schema: z.ZodType<T>;
	body: unknown;
	signal: AbortSignal;
}): AsyncGenerator<Exclude<T, { error: string }>> {
	const response = await fetch(path, { ...send("POST", body), signal });
	if (!response.ok || !response.body) {
		throw problemIn(await response.json().catch(() => null), response.status);
	}
	for await (const text of readLines(response.body)) {
		const line = schema.parse(JSON.parse(text));
		if (isProblem(line)) throw new Error(line.error);
		yield line as Exclude<T, { error: string }>;
	}
}

const isProblem = (line: object): line is { error: string } => "error" in line;

const Done = z.object({ ok: z.literal(true) });

export const api = {
	login: (password: string) =>
		call({ path: "/api/login", schema: Done, init: send("POST", { password }) }),
	changeLogin: (body: LoginChange) =>
		call({ path: "/api/login", schema: AppState, init: send("PUT", body) }),
	logout: () => call({ path: "/api/logout", schema: Done, init: send("POST", {}) }),
	state: () => call({ path: "/api/state", schema: AppState }),
	saveState: (patch: StatePatch) =>
		call({ path: "/api/state", schema: AppState, init: send("PUT", patch) }),
	addCameras: (body: { cameras: NewCamera[]; user: string; password: string }) =>
		call({ path: "/api/cameras", schema: AppState, init: send("POST", body) }),
	removeCamera: (id: string) =>
		call({
			path: `/api/cameras/${encodeURIComponent(id)}`,
			schema: AppState,
			init: { method: "DELETE" },
		}),
	addRecorder: (body: NewRecorder) =>
		call({ path: "/api/recorders", schema: AppState, init: send("POST", body) }),
	removeRecorder: (id: string) =>
		call({
			path: `/api/recorders/${encodeURIComponent(id)}`,
			schema: AppState,
			init: { method: "DELETE" },
		}),
	bookmarks: async (): Promise<Bookmark[]> =>
		(await call({ path: "/api/bookmarks", schema: BookmarkList })).bookmarks,
	addBookmark: async (bookmark: NewBookmark): Promise<Bookmark[]> =>
		(await call({ path: "/api/bookmarks", schema: BookmarkList, init: send("POST", bookmark) }))
			.bookmarks,
	noteBookmark: async (id: string, note: string): Promise<Bookmark[]> => {
		const path = `/api/bookmarks/${encodeURIComponent(id)}`;
		return (await call({ path, schema: BookmarkList, init: send("PUT", { note }) })).bookmarks;
	},
	removeBookmark: async (id: string): Promise<Bookmark[]> => {
		const path = `/api/bookmarks/${encodeURIComponent(id)}`;
		return (await call({ path, schema: BookmarkList, init: { method: "DELETE" } })).bookmarks;
	},
	/** Every day any of these cameras holds footage for. */
	replayDays: async (cameras: readonly string[]): Promise<string[]> => {
		const query = new URLSearchParams({ cameras: cameras.join(",") });
		return (await call({ path: `/api/replay/days?${query}`, schema: ReplayDays })).days;
	},
	/** What any of these cameras recorded that day, joined into one timeline. */
	replaySpans: async (cameras: readonly string[], day: string) => {
		const query = new URLSearchParams({ cameras: cameras.join(","), day });
		return (await call({ path: `/api/replay/spans?${query}`, schema: ReplaySpans })).spans;
	},
	/** One stretch of footage as an MP4, or a ZIP of MP4s when several cameras are asked for. */
	replayClip: async (
		clip: ClipRequest,
		signal: AbortSignal,
	): Promise<{ file: Blob; zip: boolean; ms: number; count: number; skipped: number }> => {
		const response = await fetch("/api/replay/clip", { ...send("POST", clip), signal });
		if (!response.ok) throw problemIn(await response.json().catch(() => null), response.status);
		const type = response.headers.get("content-type") ?? "";
		return {
			file: await response.blob(),
			zip: type.includes("application/zip"),
			ms: Number(response.headers.get(CLIP_LENGTH_HEADER)) || clip.to - clip.from,
			count: Number(response.headers.get(CLIP_COUNT_HEADER)) || 1,
			skipped: Number(response.headers.get(CLIP_SKIPPED_HEADER)) || 0,
		};
	},
	/** Stills from one camera's footage, handed over one at a time as the recorder finds them. */
	replayStills: (request: StillsRequest, signal: AbortSignal) =>
		stream({ path: "/api/replay/stills", schema: StillLine, body: request, signal }),
	/** What moved in one camera's footage, handed over as the server reads it. */
	replayMotion: (request: MotionRequest, signal: AbortSignal) =>
		stream({ path: "/api/replay/motion", schema: MotionLine, body: request, signal }),
	discover: async (body: DiscoverRequest): Promise<DiscoveredCamera[]> => {
		const { cameras } = await call({
			path: "/api/discover",
			schema: DiscoverResponse,
			init: send("POST", body),
		});
		return cameras;
	},
};
