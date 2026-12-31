import { randomBytes } from "node:crypto";
import { join, normalize, sep } from "node:path";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { z } from "zod";
import { NothingRecorded, readClip, readClips } from "@/server/clip";
import { mergeSpans, readChannelSpans, readDays, testRecorder } from "@/server/dvr/client";
import { type Go2rtc, streamName } from "@/server/go2rtc";
import { log } from "@/server/log";
import { type Login, signedOut } from "@/server/login";
import { readMotion } from "@/server/motion";
import { discover } from "@/server/onvif";
import {
	InFlight,
	MAX_QUEUED_BYTES,
	type RecorderPart,
	type ReplayChannel,
	ReplayMux,
} from "@/server/replay";
import { readStills } from "@/server/stills";
import type { Store } from "@/server/store";
import { buildZip, type ZipEntry } from "@/server/zip";
import {
	type AppState,
	applyPatch,
	type Bookmark,
	BookmarkId,
	BookmarkNote,
	type Camera,
	CameraId,
	CLIP_COUNT_HEADER,
	CLIP_LENGTH_HEADER,
	CLIP_SKIPPED_HEADER,
	ClipRequest,
	type Config,
	DAY_MS,
	Day,
	DiscoverRequest,
	ImportRequest,
	LoginChange,
	LoginRequest,
	linkCameras,
	listBookmarks,
	MAX_BOOKMARKS,
	MAX_REPLAY_TRACKS,
	type MotionLine,
	MotionRequest,
	NewBookmark,
	NewRecorder,
	Quality,
	type Recorder,
	RecorderId,
	ReplayCommand,
	SIGNED_OUT,
	StatePatch,
	type StillLine,
	StillsRequest,
	toPublic,
	uniqueSlug,
	withCredentials,
} from "@/shared/schema";

/** A viewer this far behind gets dropped and reconnects at the live edge. */
const MAX_BUFFERED = 8 * 1024 * 1024;

/** Clips built at once. Each one holds its footage in memory and a recorder connection. */
const MAX_CLIPS = 2;

/** Sets of stills read at once. Each has a recorder connection of its own for some seconds. */
const MAX_STILLS = 4;

/** Searches for movement at once. Each reads the recorder's disk as fast as it goes. */
const MAX_SEARCHES = 2;

/** From a change of password to closing the sockets opened before it. */
const SIGN_OUT_MS = 500;

/** All of the API a signed-out browser may use. */
const OPEN_ROUTES = new Set(["POST /api/login", "POST /api/logout"]);

/** What comes before the id in the address of one bookmark. */
const BOOKMARK_PATH = "/api/bookmarks/";

const CSP = [
	"default-src 'self'",
	"img-src 'self' data: blob:",
	"media-src 'self' blob:",
	"connect-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"base-uri 'none'",
	"frame-ancestors 'none'",
].join("; ");

const MseHello = z.object({ type: z.literal("mse"), value: z.string().max(512) });

type LiveSocket = {
	kind: "live";
	target: string;
	upstream: WebSocket | null;
	hello: string | null;
};

type ReplaySocket = {
	kind: "replay";
	parts: RecorderPart[];
	play: { quality: Quality; day: string; ms: number };
	session: ReplayMux | null;
	flight: InFlight | null;
};

export type SocketData = LiveSocket | ReplaySocket;

export type AppDeps = {
	store: Store;
	login: Login;
	go2rtc: Go2rtc;
	staticDir: string;
	allowedOrigins: readonly string[];
};

/**
 * Sends what `read` finds, one line of JSON each, as it finds it. A failure partway is a last
 * line that says so. `finished` runs once, when the reading ends or the viewer leaves.
 */
function lineResponse(
	request: Request,
	read: (signal: AbortSignal) => AsyncGenerator<unknown>,
	finished: () => void,
): Response {
	const gone = new AbortController();
	const signal = AbortSignal.any([request.signal, gone.signal]);

	async function* lines() {
		try {
			for await (const value of read(signal)) yield `${JSON.stringify(value)}\n`;
		} catch (error) {
			const message = error instanceof Error ? error.message : "The recorder did not answer";
			yield `${JSON.stringify({ error: message })}\n`;
		}
	}

	const reading = lines();
	const encoder = new TextEncoder();
	let open = true;
	const finish = () => {
		if (open) finished();
		open = false;
	};
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reading.next();
			if (!done) {
				controller.enqueue(encoder.encode(value));
				return;
			}
			finish();
			controller.close();
		},
		cancel() {
			gone.abort();
			// A slow viewer leaves the reading parked between lines, where no signal reaches it.
			void reading.return();
			finish();
		},
	});
	return new Response(body, {
		headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
	});
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

function withCookies(response: Response, cookies: readonly string[]): Response {
	for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
	return response;
}

/** The proxy that adds https talks plain http to this server, but the browser's Origin says so. */
const overHttps = (request: Request) =>
	request.headers.get("origin")?.startsWith("https://") ?? false;

const problem = (message: string, status: number) => json({ error: message }, status);

/** A browser always sends Origin on a write or a websocket, so a foreign page is caught here. */
export function originAllowed(request: Request, allowed: readonly string[]): boolean {
	const origin = request.headers.get("origin");
	if (origin === null) return true;
	if (allowed.includes(origin)) return true;
	try {
		return new URL(origin).host === request.headers.get("host");
	} catch {
		return false;
	}
}

async function readJson(request: Request): Promise<unknown> {
	try {
		return await request.json();
	} catch {
		return null;
	}
}

/** Thrown inside a store update to call it off. Nothing is written. */
class Refused extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

const newBookmarkId = () =>
	BookmarkId.parse(Array.from(randomBytes(12), (byte) => (byte % 36).toString(36)).join(""));

const pad2 = (value: number) => String(value).padStart(2, "0");

function clipEntryName(camera: string, day: string, ms: number): string {
	const seconds = Math.floor(ms / 1000);
	const clock = `${pad2(Math.floor(seconds / 3600))}-${pad2(Math.floor(seconds / 60) % 60)}-${pad2(seconds % 60)}`;
	const stem = camera.replace(/[^\w-]+/g, "-") || "camera";
	return `${stem}_${day}_${clock}.mp4`;
}

/** A camera's recorder and channel, if it has recordings. */
function replaySource(config: Config, id: string | undefined) {
	const camera = config.cameras.find((c) => c.id === id);
	const recorder = config.recorders.find((r) => r.id === camera?.replay?.recorder);
	return camera?.replay && recorder ? { camera, recorder, channel: camera.replay.channel } : null;
}

type RecorderChannels = { recorder: Recorder; channels: ReplayChannel[] };

/**
 * Each recorder these cameras sit on, and the channels it plays for which tracks. Null when the
 * list is too long or names a camera with no recordings.
 */
function replayParts(
	config: Config,
	tracks: readonly { track: number; camera: string }[],
): RecorderChannels[] | null {
	if (tracks.length > MAX_REPLAY_TRACKS) return null;
	const byRecorder = new Map<string, RecorderChannels>();
	for (const { track, camera } of tracks) {
		const source = replaySource(config, camera);
		if (!source) return null;
		const entry = byRecorder.get(source.recorder.id) ?? { recorder: source.recorder, channels: [] };
		const channel = entry.channels.find((c) => c.channel === source.channel);
		if (channel) channel.tracks = [...channel.tracks, track];
		else entry.channels.push({ channel: source.channel, tracks: [track] });
		byRecorder.set(source.recorder.id, entry);
	}
	return [...byRecorder.values()];
}

/** `?cameras=a,b,c` as recorders and channels. A camera's place in the list is its track. */
function replaySources(config: Config, list: string | null): RecorderChannels[] | null {
	const ids = list?.split(",") ?? [];
	if (ids.length === 0) return null;
	return replayParts(
		config,
		ids.map((camera, track) => ({ track, camera })),
	);
}

const toParts = (sources: readonly RecorderChannels[]): RecorderPart[] =>
	sources.map(({ recorder, channels }) => ({ address: recorder, channels }));

function firstIssue(error: z.ZodError): string {
	const issue = error.issues[0];
	if (!issue) return "Invalid request";
	return issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message;
}

export function createApp({ store, login, go2rtc, staticDir, allowedOrigins }: AppDeps) {
	const root = normalize(staticDir);
	let clips = 0;
	let stills = 0;
	let searches = 0;
	const sockets = new Set<ServerWebSocket<SocketData>>();

	const view = (config: Config): AppState => ({ ...toPublic(config), login: login.on });

	const refused = (why: "wrong" | "busy") =>
		why === "wrong"
			? problem("Wrong password", 403)
			: problem("Too many tries at once. Wait a moment.", 429);

	async function signIn(request: Request): Promise<Response> {
		const asked = LoginRequest.safeParse(await readJson(request));
		if (!asked.success) return problem("Enter the password", 400);
		if (!login.on) return json({ ok: true });
		const checked = await login.check(asked.data.password);
		if (checked !== "ok") {
			log.warn("login refused", { why: checked });
			return refused(checked);
		}
		return withCookies(json({ ok: true }), [login.signIn({ secure: overHttps(request) })]);
	}

	async function changeLogin(request: Request): Promise<Response> {
		const asked = LoginChange.safeParse(await readJson(request));
		if (!asked.success) return problem(asked.error.issues[0]?.message ?? "Invalid request", 400);
		const changed = await login.change(asked.data);
		if (changed !== "ok") return refused(changed);
		log.info("login changed", { on: login.on });
		// Pages already playing hold sockets from before. The wait lets this browser store its new
		// cookie first, so its own tiles come straight back.
		const before = [...sockets];
		setTimeout(() => {
			for (const ws of before) ws.close(SIGNED_OUT, "signed out");
		}, SIGN_OUT_MS);
		return withCookies(
			json(view(store.config)),
			login.on ? [login.signIn({ secure: overHttps(request) })] : signedOut(),
		);
	}

	async function clip(request: Request, server: Server<SocketData>): Promise<Response> {
		const asked = ClipRequest.safeParse(await readJson(request));
		if (!asked.success) return problem(firstIssue(asked.error), 400);
		const stretch = {
			day: asked.data.day,
			from: asked.data.from,
			to: asked.data.to,
			quality: asked.data.quality,
		};
		const ids = "cameras" in asked.data ? [...new Set(asked.data.cameras)] : [asked.data.camera];
		if (ids.length === 1) {
			const source = replaySource(store.config, ids[0]);
			if (!source) return problem("That camera has no recordings", 404);
			if (clips >= MAX_CLIPS)
				return problem("Other clips are being saved. Try again shortly.", 429);
			clips++;
			// Nothing is sent until the clip is whole, which the server would take for a dead request.
			server.timeout(request, 0);
			try {
				const { parts, ms } = await readClip({
					address: source.recorder,
					channel: source.channel,
					...stretch,
					signal: request.signal,
				});
				return new Response(new Blob(parts), {
					headers: {
						"Content-Type": "video/mp4",
						"Cache-Control": "no-store",
						[CLIP_LENGTH_HEADER]: String(ms),
						[CLIP_COUNT_HEADER]: "1",
						[CLIP_SKIPPED_HEADER]: "0",
					},
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "The recorder did not answer";
				return problem(message, error instanceof NothingRecorded ? 404 : 502);
			} finally {
				clips--;
			}
		}

		const targets = ids.map((id) => replaySource(store.config, id));
		if (targets.some((t) => t === null)) {
			return problem("Those cameras have no recordings", 404);
		}
		const resolved = targets.filter((t): t is NonNullable<typeof t> => t !== null);
		if (clips >= MAX_CLIPS) return problem("Other clips are being saved. Try again shortly.", 429);
		clips++;
		server.timeout(request, 0);
		try {
			const byRecorder = new Map<string, { address: Recorder; channels: Set<number> }>();
			for (const target of resolved) {
				const entry = byRecorder.get(target.recorder.id) ?? {
					address: target.recorder,
					channels: new Set<number>(),
				};
				entry.channels.add(target.channel);
				byRecorder.set(target.recorder.id, entry);
			}
			const jobs = [...byRecorder.entries()].map(([id, entry]) => ({
				id,
				address: entry.address,
				channels: [...entry.channels],
			}));
			const built = await readClips({
				recorders: jobs,
				...stretch,
				signal: request.signal,
			});
			const byId = new Map(jobs.map((job, index) => [job.id, built[index] ?? new Map()]));
			const entries: ZipEntry[] = [];
			let maxMs = 0;
			let skipped = 0;
			for (const target of resolved) {
				const found = byId.get(target.recorder.id)?.get(target.channel);
				if (!found) {
					skipped++;
					continue;
				}
				maxMs = Math.max(maxMs, found.ms);
				entries.push({
					name: clipEntryName(target.camera.name, stretch.day, stretch.from),
					parts: found.parts,
				});
			}
			if (entries.length === 0) throw new NothingRecorded();
			const archive = buildZip(entries, { day: stretch.day, ms: stretch.from });
			return new Response(new Blob(archive), {
				headers: {
					"Content-Type": "application/zip",
					"Cache-Control": "no-store",
					[CLIP_LENGTH_HEADER]: String(maxMs),
					[CLIP_COUNT_HEADER]: String(entries.length),
					[CLIP_SKIPPED_HEADER]: String(skipped),
				},
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : "The recorder did not answer";
			return problem(message, error instanceof NothingRecorded ? 404 : 502);
		} finally {
			clips--;
		}
	}

	/** One line of JSON per slot, sent as each picture is found, so a viewer sees them come in. */
	async function stillsOf(request: Request, server: Server<SocketData>): Promise<Response> {
		const asked = StillsRequest.safeParse(await readJson(request));
		if (!asked.success) return problem(firstIssue(asked.error), 400);
		const { camera, ...stretch } = asked.data;
		const source = replaySource(store.config, camera);
		if (!source) return problem("That camera has no recordings", 404);
		if (stills >= MAX_STILLS) return problem("Other stills are loading. Try again shortly.", 429);
		stills++;
		server.timeout(request, 0);
		const { recorder: address, channel } = source;
		return lineResponse(
			request,
			async function* (signal): AsyncGenerator<StillLine> {
				for await (const { slot, picture } of readStills({
					address,
					channel,
					...stretch,
					signal,
				})) {
					yield {
						slot,
						picture: picture && { ms: picture.ms, mp4: picture.mp4.toString("base64") },
					};
				}
			},
			() => stills--,
		);
	}

	/** Twice a second, how far the search has read and what moved since the last line. */
	async function motionOf(request: Request, server: Server<SocketData>): Promise<Response> {
		const asked = MotionRequest.safeParse(await readJson(request));
		if (!asked.success) return problem(firstIssue(asked.error), 400);
		const { camera, ...stretch } = asked.data;
		const source = replaySource(store.config, camera);
		if (!source) return problem("That camera has no recordings", 404);
		if (searches >= MAX_SEARCHES) {
			return problem("Other searches are running. Try again shortly.", 429);
		}
		searches++;
		server.timeout(request, 0);
		const { recorder: address, channel } = source;
		return lineResponse(
			request,
			async function* (signal): AsyncGenerator<MotionLine> {
				for await (const { upTo, movements } of readMotion({
					address,
					channel,
					...stretch,
					signal,
				})) {
					yield {
						upTo,
						moved: movements.map(({ ms, cells }) => [ms, Buffer.from(cells).toString("base64")]),
					};
				}
			},
			() => searches--,
		);
	}

	/** The checks run inside the update, so two writes at once cannot get past them together. */
	async function changeBookmarks(
		change: (bookmarks: readonly Bookmark[], config: Config) => Bookmark[],
	): Promise<Response> {
		try {
			const next = await store.update((config) => ({
				...config,
				bookmarks: change(config.bookmarks, config),
			}));
			return json({ bookmarks: listBookmarks(next) });
		} catch (error) {
			if (error instanceof Refused) return problem(error.message, error.status);
			throw error;
		}
	}

	async function addBookmark(request: Request): Promise<Response> {
		const body = NewBookmark.safeParse(await readJson(request));
		if (!body.success) return problem(firstIssue(body.error), 400);
		return changeBookmarks((bookmarks, { cameras }) => {
			if (!cameras.some((c) => c.id === body.data.camera)) throw new Refused("No such camera", 400);
			if (bookmarks.length >= MAX_BOOKMARKS) {
				throw new Refused(
					`There are ${MAX_BOOKMARKS} bookmarks already. Delete some to add more.`,
					400,
				);
			}
			return [...bookmarks, { ...body.data, id: newBookmarkId(), created: Date.now() }];
		});
	}

	async function noteBookmark(request: Request, id: BookmarkId): Promise<Response> {
		const body = BookmarkNote.safeParse(await readJson(request));
		if (!body.success) return problem(firstIssue(body.error), 400);
		return changeBookmarks((bookmarks) => {
			if (!bookmarks.some((m) => m.id === id)) throw new Refused("No such bookmark", 404);
			return bookmarks.map((m) => (m.id === id ? { ...m, note: body.data.note } : m));
		});
	}

	const removeBookmark = (id: BookmarkId): Promise<Response> =>
		changeBookmarks((bookmarks) => {
			if (!bookmarks.some((m) => m.id === id)) throw new Refused("No such bookmark", 404);
			return bookmarks.filter((m) => m.id !== id);
		});

	async function serveStatic(pathname: string): Promise<Response> {
		const path = normalize(join(root, pathname));
		const file = path.startsWith(root + sep) ? Bun.file(path) : null;
		const found = file !== null && pathname !== "/" && (await file.exists());
		const body = found ? file : Bun.file(join(root, "index.html"));
		if (!found && !(await body.exists())) {
			return new Response("Run bun run build first.", { status: 503 });
		}
		const cache = pathname.startsWith("/assets/")
			? "public, max-age=31536000, immutable"
			: "no-cache";
		return new Response(body, {
			headers: {
				"Cache-Control": cache,
				"Content-Security-Policy": CSP,
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
			},
		});
	}

	async function api(request: Request, server: Server<SocketData>, url: URL): Promise<Response> {
		const { pathname } = url;
		const route = `${request.method} ${pathname}`;

		// A POST, because a long clip takes most of a minute to read and proxies cut off a slow GET.
		if (route === "POST /api/replay/clip") return clip(request, server);

		if (route === "POST /api/replay/stills") return stillsOf(request, server);

		if (route === "POST /api/replay/motion") return motionOf(request, server);

		if (route === "POST /api/login") return signIn(request);
		if (route === "PUT /api/login") return changeLogin(request);
		if (route === "POST /api/logout") {
			return withCookies(json({ ok: true }), signedOut());
		}

		if (route === "GET /api/state") {
			const renewed = login.renew(request);
			return withCookies(json(view(store.config)), renewed ? [renewed] : []);
		}

		if (route === "PUT /api/state") {
			const patch = StatePatch.safeParse(await readJson(request));
			if (!patch.success) return problem(firstIssue(patch.error), 400);
			const next = await store.update((config) => applyPatch(config, patch.data));
			return json(view(next));
		}

		if (route === "POST /api/cameras") {
			const body = ImportRequest.safeParse(await readJson(request));
			if (!body.success) return problem(firstIssue(body.error), 400);
			const { cameras, user, password } = body.data;
			const next = await store.update((config) => {
				const taken = new Set<string>(config.cameras.map((c) => c.id));
				const added: Camera[] = cameras.map((camera) => {
					const slug = uniqueSlug(camera.name, taken);
					taken.add(slug);
					return {
						...camera,
						id: CameraId.parse(slug),
						main: withCredentials(camera.main, user, password),
						sub: camera.sub === null ? null : withCredentials(camera.sub, user, password),
						replay: null,
					};
				});
				const all = [...config.cameras, ...added];
				return {
					...config,
					cameras: config.recorders.reduce((list, r) => linkCameras(list, r), all),
				};
			});
			return json(view(next), 201);
		}

		const remove = /^\/api\/cameras\/([^/]+)$/.exec(pathname);
		if (request.method === "DELETE" && remove) {
			const next = await store.update((config) => ({
				...config,
				cameras: config.cameras.filter((c) => c.id !== remove[1]),
			}));
			return json(view(next));
		}

		if (route === "POST /api/discover") {
			const body = DiscoverRequest.safeParse(await readJson(request));
			if (!body.success) return problem(firstIssue(body.error), 400);
			try {
				return json({ cameras: await discover(body.data) });
			} catch (error) {
				const message = error instanceof Error ? error.message : "The device did not answer";
				return problem(message, 502);
			}
		}

		if (route === "POST /api/recorders") {
			const body = NewRecorder.safeParse(await readJson(request));
			if (!body.success) return problem(firstIssue(body.error), 400);
			try {
				await testRecorder(body.data);
			} catch (error) {
				const message = error instanceof Error ? error.message : "The recorder did not answer";
				return problem(message, 502);
			}
			const next = await store.update((config) => {
				const taken = new Set<string>(config.recorders.map((r) => r.id));
				const id = RecorderId.parse(uniqueSlug(body.data.name, taken));
				const recorder: Recorder = { ...body.data, id };
				return {
					...config,
					recorders: [...config.recorders, recorder],
					cameras: linkCameras(config.cameras, recorder),
				};
			});
			return json(view(next), 201);
		}

		const forget = /^\/api\/recorders\/([^/]+)$/.exec(pathname);
		if (request.method === "DELETE" && forget) {
			const next = await store.update((config) => ({
				...config,
				recorders: config.recorders.filter((r) => r.id !== forget[1]),
			}));
			return json(view(next));
		}

		if (route === "GET /api/bookmarks") return json({ bookmarks: listBookmarks(store.config) });
		if (route === "POST /api/bookmarks") return addBookmark(request);
		if (pathname.startsWith(BOOKMARK_PATH) && ["PUT", "DELETE"].includes(request.method)) {
			const id = BookmarkId.safeParse(pathname.slice(BOOKMARK_PATH.length));
			if (!id.success) return problem("No such bookmark", 404);
			return request.method === "PUT" ? noteBookmark(request, id.data) : removeBookmark(id.data);
		}

		if (route === "GET /api/replay/days" || route === "GET /api/replay/spans") {
			const sources = replaySources(store.config, url.searchParams.get("cameras"));
			if (!sources) return problem("Those cameras have no recordings", 404);
			try {
				if (route === "GET /api/replay/days") {
					const found = await Promise.all(sources.map(({ recorder }) => readDays(recorder)));
					return json({ days: [...new Set(found.flat())].sort() });
				}
				const day = Day.safeParse(url.searchParams.get("day"));
				if (!day.success) return problem("Use a date like 2026-01-31", 400);
				const found = await Promise.all(
					sources.map(({ recorder, channels }) =>
						readChannelSpans(
							recorder,
							day.data,
							channels.map((c) => c.channel),
						),
					),
				);
				return json({ spans: mergeSpans(found.flatMap((map) => [...map.values()].flat())) });
			} catch (error) {
				const message = error instanceof Error ? error.message : "The recorder did not answer";
				return problem(message, 502);
			}
		}

		return problem("Not found", 404);
	}

	/** `/ws/replay?cameras=a,b&quality=sub&day=2026-11-06&ms=0`: one socket for a whole wall. */
	function upgradeReplay(
		request: Request,
		server: Server<SocketData>,
		url: URL,
	): Response | undefined {
		const sources = replaySources(store.config, url.searchParams.get("cameras"));
		if (!sources) return problem("Those cameras have no recordings", 404);
		const quality = Quality.safeParse(url.searchParams.get("quality"));
		const day = Day.safeParse(url.searchParams.get("day"));
		const ms = Number(url.searchParams.get("ms"));
		if (!quality.success || !day.success || !Number.isInteger(ms) || ms < 0 || ms >= DAY_MS) {
			return problem("Not found", 404);
		}
		const data: SocketData = {
			kind: "replay",
			parts: toParts(sources),
			play: { quality: quality.data, day: day.data, ms },
			session: null,
			flight: null,
		};
		return server.upgrade(request, { data }) ? undefined : problem("Upgrade failed", 400);
	}

	function upgrade(request: Request, server: Server<SocketData>, url: URL): Response | undefined {
		if (url.pathname === "/ws/replay") return upgradeReplay(request, server, url);
		const match = /^\/ws\/([^/]+)\/([^/]+)$/.exec(url.pathname);
		const id = CameraId.safeParse(match?.[1]);
		const quality = Quality.safeParse(match?.[2]);
		if (!id.success || !quality.success) return problem("Not found", 404);
		if (!store.config.cameras.some((c) => c.id === id.data)) return problem("No such camera", 404);
		const target = go2rtc.wsUrl(streamName(id.data, quality.data));
		const data: SocketData = { kind: "live", target, upstream: null, hello: null };
		return server.upgrade(request, { data }) ? undefined : problem("Upgrade failed", 400);
	}

	function openReplaySocket(ws: ServerWebSocket<SocketData>, data: ReplaySocket): void {
		const flight = new InFlight();
		const session = new ReplayMux(data.parts, data.play, {
			event: (event) => {
				if (event.type === "seeked") flight.answered();
				ws.send(JSON.stringify(event));
			},
			bytes: (track, bytes) => {
				const tagged = new Uint8Array(bytes.length + 1);
				tagged[0] = track;
				tagged.set(bytes, 1);
				flight.sent(bytes.length);
				ws.sendBinary(tagged);
			},
			room: () => (ws.getBufferedAmount() > MAX_QUEUED_BYTES ? 0 : flight.room),
			close: () => ws.close(),
		});
		data.session = session;
		data.flight = flight;
		void session.start();
	}

	function replayMessage(data: ReplaySocket, message: string | Buffer): void {
		if (typeof message !== "string") return;
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(message);
		} catch {
			return;
		}
		const command = ReplayCommand.safeParse(parsed);
		if (!command.success) return;
		if (command.data.type === "got") {
			data.flight?.got(command.data.bytes, command.data.seeks);
			return;
		}
		if (command.data.type !== "tracks") {
			data.session?.handle(command.data);
			return;
		}
		// The viewer scrolled or paged: these cameras now, the same moment, one connection.
		const sources = replayParts(store.config, command.data.tracks);
		if (sources) data.session?.retarget(toParts(sources), command.data.ahead === true);
	}

	const websocket: WebSocketHandler<SocketData> = {
		open(ws: ServerWebSocket<SocketData>) {
			sockets.add(ws);
			const { data } = ws;
			if (data.kind === "replay") {
				openReplaySocket(ws, data);
				return;
			}
			const upstream = new WebSocket(data.target);
			upstream.binaryType = "arraybuffer";
			data.upstream = upstream;
			upstream.onopen = () => {
				if (data.hello !== null) upstream.send(data.hello);
			};
			upstream.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
				if (ws.getBufferedAmount() > MAX_BUFFERED) {
					ws.close(1013, "viewer too slow");
					return;
				}
				ws.send(event.data);
			};
			upstream.onclose = () => ws.close();
			upstream.onerror = () => ws.close();
		},
		message(ws: ServerWebSocket<SocketData>, message: string | Buffer) {
			const { data } = ws;
			if (data.kind === "replay") {
				replayMessage(data, message);
				return;
			}
			if (typeof message !== "string") return;
			let parsed: unknown = null;
			try {
				parsed = JSON.parse(message);
			} catch {
				return;
			}
			// The only thing a viewer may say to go2rtc: which codecs it can play.
			if (!MseHello.safeParse(parsed).success) return;
			const { upstream } = data;
			if (upstream?.readyState === WebSocket.OPEN) upstream.send(message);
			else data.hello = message;
		},
		close(ws: ServerWebSocket<SocketData>) {
			sockets.delete(ws);
			const { data } = ws;
			if (data.kind === "replay") data.session?.stop();
			else data.upstream?.close();
		},
	};

	async function fetchHandler(
		request: Request,
		server: Server<SocketData>,
	): Promise<Response | undefined> {
		const url = new URL(request.url);
		const { pathname } = url;
		if (pathname === "/healthz") return new Response("ok");
		const writes = !["GET", "HEAD"].includes(request.method);
		const isSocket = pathname.startsWith("/ws/");
		if ((writes || isSocket) && !originAllowed(request, allowedOrigins)) {
			log.warn("refused origin", { origin: request.headers.get("origin"), pathname });
			return problem("Origin not allowed", 403);
		}
		const isApi = pathname.startsWith("/api/");
		const open = OPEN_ROUTES.has(`${request.method} ${pathname}`);
		if ((isSocket || isApi) && !open && !login.allows(request)) {
			return json({ error: "Log in to Camwall first", login: true }, 401);
		}
		if (isSocket) return upgrade(request, server, url);
		if (isApi) {
			try {
				return await api(request, server, url);
			} catch (error) {
				log.error("request failed", { pathname, error: String(error) });
				return problem(error instanceof Error ? error.message : "Request failed", 400);
			}
		}
		return serveStatic(pathname);
	}

	return { fetch: fetchHandler, websocket };
}
