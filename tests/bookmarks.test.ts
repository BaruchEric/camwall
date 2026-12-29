import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { createApp, type SocketData } from "@/server/app";
import { Go2rtc } from "@/server/go2rtc";
import { Login } from "@/server/login";
import { Store } from "@/server/store";
import {
	AppState,
	Bookmark,
	BookmarkId,
	BookmarkList,
	CameraId,
	DAY_MS,
	MAX_BOOKMARKS,
} from "@/shared/schema";
import { bookmarkNear, bookmarksOn, newestFirst } from "@/web/lib/bookmarks";

const camera = (id: string) => ({
	id,
	name: id,
	groupId: null,
	main: `rtsp://192.0.2.1/${id}`,
	sub: null,
});

const seed = { version: 1, groups: [], views: [], cameras: [camera("door"), camera("yard")] };
const noon = { camera: "door", day: "2026-11-06", ms: DAY_MS / 2, note: "Parcel" };
const NOBODY = "aaaaaaaaaaaa";

let dir: string;
let login: Login;
let app: Server<SocketData>;
let base: string;

async function start(config: unknown): Promise<void> {
	dir = await mkdtemp(join(tmpdir(), "camwall-bookmarks-"));
	await writeFile(join(dir, "config.json"), JSON.stringify(config));
	login = await Login.open({ dir });
	app = Bun.serve<SocketData>({
		port: 0,
		hostname: "127.0.0.1",
		...createApp({
			store: await Store.open({ dir, allowVirtual: false }),
			login,
			go2rtc: new Go2rtc("http://127.0.0.1:1"),
			staticDir: dir,
			allowedOrigins: [],
		}),
	});
	base = `http://127.0.0.1:${app.port}`;
}

async function stop(): Promise<void> {
	app.stop(true);
	await rm(dir, { recursive: true, force: true });
}

beforeEach(() => start(seed));
afterEach(stop);

const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
	fetch(`${base}${path}`, {
		method,
		headers: { "Content-Type": "application/json", ...headers },
		body: body === undefined ? null : JSON.stringify(body),
	});

async function marksIn(response: Response) {
	expect(response.status).toBe(200);
	return BookmarkList.parse(await response.json()).bookmarks;
}

const list = async () => marksIn(await send("GET", "/api/bookmarks"));

async function add(bookmark: unknown = noon) {
	return marksIn(await send("POST", "/api/bookmarks", bookmark));
}

async function expectProblem(response: Response, status: number, message: string) {
	expect(response.status).toBe(status);
	expect(await response.json()).toEqual({ error: message });
}

describe("adding bookmarks", () => {
	test("a bookmark comes back, and every list then holds it", async () => {
		const before = Date.now();
		const bookmarks = await add({ ...noon, note: "  Parcel \n" });
		expect(bookmarks).toHaveLength(1);
		expect(bookmarks[0]).toMatchObject(noon);
		expect(BookmarkId.safeParse(bookmarks[0]?.id).success).toBe(true);
		expect(bookmarks[0]?.created).toBeGreaterThanOrEqual(before);

		expect(await list()).toEqual(bookmarks);
		const state = AppState.parse(await (await send("GET", "/api/state")).json());
		expect(state.bookmarks).toEqual(bookmarks);
		const saved = await Bun.file(join(dir, "config.json")).json();
		expect(saved.bookmarks).toEqual(bookmarks);
	});

	test("the note can be left out", async () => {
		const { note: _, ...bare } = noon;
		expect((await add(bare))[0]?.note).toBe("");
	});

	test("bookmarks come in order of day, then time", async () => {
		await add({ ...noon, day: "2026-11-07", ms: 5, note: "third" });
		await add({ ...noon, ms: 10_000, note: "second" });
		const bookmarks = await add({ ...noon, camera: "yard", ms: 9_000, note: "first" });
		expect(bookmarks.map((m) => m.note)).toEqual(["first", "second", "third"]);
		expect(await list()).toEqual(bookmarks);
	});
});

describe("changing bookmarks", () => {
	test("a note can be changed, and nothing else moves", async () => {
		const [bookmark] = await add();
		const other = (await add({ ...noon, ms: DAY_MS - 1, note: "Other" }))[1];
		const bookmarks = await marksIn(
			await send("PUT", `/api/bookmarks/${bookmark?.id}`, { note: " Courier " }),
		);
		expect(bookmarks).toMatchObject([{ ...bookmark, note: "Courier" }, other]);
		expect(await list()).toEqual(bookmarks);
	});

	test("a bookmark can be deleted", async () => {
		const [bookmark] = await add();
		await add({ ...noon, ms: DAY_MS - 1, note: "Other" });
		const bookmarks = await marksIn(await send("DELETE", `/api/bookmarks/${bookmark?.id}`));
		expect(bookmarks.map((m) => m.note)).toEqual(["Other"]);
		expect(await list()).toEqual(bookmarks);
	});

	test.each([NOBODY, "short", "AAAAAAAAAAAA", `${NOBODY}/x`, "%20", ""])(
		"there is no bookmark %p",
		async (id) => {
			await add();
			const path = `/api/bookmarks/${id}`;
			await expectProblem(await send("PUT", path, { note: "x" }), 404, "No such bookmark");
			await expectProblem(await send("DELETE", path), 404, "No such bookmark");
			expect(await list()).toMatchObject([noon]);
		},
	);

	test("a long note is refused", async () => {
		const [bookmark] = await add();
		const response = await send("PUT", `/api/bookmarks/${bookmark?.id}`, { note: "x".repeat(201) });
		expect(response.status).toBe(400);
		expect(await list()).toMatchObject([noon]);
	});
});

describe("refusals", () => {
	test("an unknown camera", async () => {
		const response = await send("POST", "/api/bookmarks", { ...noon, camera: "nobody" });
		await expectProblem(response, 400, "No such camera");
		expect(await list()).toEqual([]);
	});

	test.each([
		["a day that is not a date", { day: "yesterday" }],
		["a time before midnight", { ms: -1 }],
		["a time past the end of the day", { ms: DAY_MS + 1 }],
		["part of a millisecond", { ms: 1.5 }],
		["a note of 201 characters", { note: "x".repeat(201) }],
	])("%s", async (_, wrong) => {
		const response = await send("POST", "/api/bookmarks", { ...noon, ...wrong });
		expect(response.status).toBe(400);
		expect(await list()).toEqual([]);
	});

	test("one more than the limit, even when several come at once", async () => {
		await stop();
		const bookmarks = Array.from({ length: MAX_BOOKMARKS - 1 }, (_, i) => ({
			...noon,
			id: String(i).padStart(12, "0"),
			created: 0,
		}));
		await start({ ...seed, bookmarks });
		const answers = await Promise.all([1, 2, 3].map(() => send("POST", "/api/bookmarks", noon)));
		expect(answers.map((r) => r.status).sort()).toEqual([200, 400, 400]);
		expect(await list()).toHaveLength(MAX_BOOKMARKS);
		await expectProblem(
			await send("POST", "/api/bookmarks", noon),
			400,
			"There are 500 bookmarks already. Delete some to add more.",
		);
	});

	test("a write from a foreign page", async () => {
		const [bookmark] = await add();
		const foreign = { Origin: "https://evil.example" };
		const path = `/api/bookmarks/${bookmark?.id}`;
		expect((await send("POST", "/api/bookmarks", noon, foreign)).status).toBe(403);
		expect((await send("PUT", path, { note: "Evil" }, foreign)).status).toBe(403);
		expect((await send("DELETE", path, undefined, foreign)).status).toBe(403);
		expect(await list()).toMatchObject([noon]);
	});

	test("anybody signed out, once there is a password", async () => {
		const [bookmark] = await add();
		expect(await login.change({ current: null, next: "first horse battery" })).toBe("ok");
		const path = `/api/bookmarks/${bookmark?.id}`;
		expect((await send("GET", "/api/bookmarks")).status).toBe(401);
		expect((await send("POST", "/api/bookmarks", noon)).status).toBe(401);
		expect((await send("PUT", path, { note: "x" })).status).toBe(401);
		expect((await send("DELETE", path)).status).toBe(401);
	});
});

describe("bookmarks and their cameras", () => {
	test("removing a camera removes its bookmarks, for good", async () => {
		await add();
		await add({ ...noon, camera: "yard", note: "Fox" });
		const response = await send("DELETE", "/api/cameras/door");
		expect(AppState.parse(await response.json()).bookmarks).toMatchObject([{ note: "Fox" }]);
		expect(await list()).toMatchObject([{ note: "Fox" }]);
		const saved = await Bun.file(join(dir, "config.json")).json();
		expect(saved.bookmarks).toHaveLength(1);
	});

	test("saving names and groups keeps every bookmark, even with a camera left out", async () => {
		const bookmarks = await add();
		const patch = { cameras: [], groups: [], views: [] };
		const response = await send("PUT", "/api/state", patch);
		expect(AppState.parse(await response.json()).bookmarks).toEqual(bookmarks);
	});

	test("a config from before bookmarks loads with none", async () => {
		expect(await list()).toEqual([]);
	});
});

describe("a list of bookmarks in the page", () => {
	const at = (id: string, camera: string, day: string, ms: number): Bookmark =>
		Bookmark.parse({ id, camera, day, ms, note: "", created: 0 });
	const list = [
		at("aaaaaaaaaaaa", "gate", "2026-11-06", 36_000_000),
		at("bbbbbbbbbbbb", "gate", "2026-11-07", 1_000),
		at("cccccccccccc", "door", "2026-11-06", 40_000_000),
	];
	const ids = (found: readonly Bookmark[]) => found.map((item) => item.id[0]);

	test("shows the footage shot last first", () => {
		expect(ids(newestFirst(list))).toEqual(["b", "c", "a"]);
	});

	test("puts on a timeline only its day and its cameras", () => {
		const gate = CameraId.parse("gate");
		const door = CameraId.parse("door");
		expect(ids(bookmarksOn(list, "2026-11-06", [gate]))).toEqual(["a"]);
		expect(ids(bookmarksOn(list, "2026-11-06", [gate, door]))).toEqual(["a", "c"]);
		expect(bookmarksOn(list, null, [gate])).toEqual([]);
	});

	test("finds the one nearest the pointer, within reach", () => {
		const day = bookmarksOn(list, "2026-11-06", [CameraId.parse("gate"), CameraId.parse("door")]);
		expect(bookmarkNear(day, 36_030_000, 60_000)?.id[0]).toBe("a");
		expect(bookmarkNear(day, 39_000_000, 1_500_000)?.id[0]).toBe("c");
		expect(bookmarkNear(day, 38_000_000, 60_000)).toBeNull();
	});
});
