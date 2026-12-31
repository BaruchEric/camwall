import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { createApp, originAllowed, type SocketData } from "@/server/app";
import { startFakeRecorder } from "@/server/dvr/fake";
import { Go2rtc } from "@/server/go2rtc";
import { Login } from "@/server/login";
import { MIN_FLIGHT_BYTES } from "@/server/replay";
import { Store } from "@/server/store";
import { CameraId, MotionLine } from "@/shared/schema";

type Upstream = { url: string };

let dir: string;
let store: Store;
let app: Server<SocketData>;
let fake: Server<Upstream>;
let base: string;
const opened: string[] = [];
const said: string[] = [];

const seed = {
	version: 1,
	groups: [],
	views: [],
	cameras: [
		{ id: "door", name: "Door", groupId: null, main: "rtsp://u:secret@192.0.2.1/1", sub: null },
	],
};

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "camwall-"));
	await writeFile(join(dir, "config.json"), JSON.stringify(seed));
	await mkdir(join(dir, "www"));
	await writeFile(join(dir, "www", "index.html"), "<title>Camwall</title>");
	store = await Store.open({ dir, allowVirtual: false });

	fake = Bun.serve<Upstream>({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request, server) {
			const url = request.url;
			if (server.upgrade(request, { data: { url } })) return undefined;
			return Response.json({});
		},
		websocket: {
			open(ws) {
				opened.push(ws.data.url);
			},
			message(ws, message) {
				said.push(String(message));
				ws.send('{"type":"mse","value":"video/mp4"}');
				ws.send(new Uint8Array([1, 2, 3]));
			},
		},
	});

	const go2rtc = new Go2rtc(`http://127.0.0.1:${fake.port}`);
	app = Bun.serve<SocketData>({
		port: 0,
		hostname: "127.0.0.1",
		...createApp({
			store,
			login: await Login.open({ dir }),
			go2rtc,
			staticDir: join(dir, "www"),
			allowedOrigins: ["https://wall.example"],
		}),
	});
	base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
	app.stop(true);
	fake.stop(true);
	await rm(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
	fetch(`${base}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});

function connect(path: string): Promise<{ code: number | "open"; socket: WebSocket }> {
	return new Promise((resolve) => {
		const socket = new WebSocket(`${base.replace("http", "ws")}${path}`);
		socket.onopen = () => resolve({ code: "open", socket });
		socket.onerror = () => resolve({ code: 0, socket });
	});
}

describe("state", () => {
	test("hides stream addresses from the browser", async () => {
		const text = await (await fetch(`${base}/api/state`)).text();
		expect(text).toContain("Door");
		expect(text).not.toContain("secret");
		expect(text).not.toContain("rtsp");
	});

	test("a saved edit lands on disk", async () => {
		const response = await fetch(`${base}/api/state`, {
			method: "PUT",
			body: JSON.stringify({
				cameras: [{ id: "door", name: "Front door", groupId: null }],
				groups: [],
				views: [],
			}),
		});
		expect(response.status).toBe(200);
		const saved = await Bun.file(join(dir, "config.json")).json();
		expect(saved.cameras[0].name).toBe("Front door");
		expect(saved.cameras[0].main).toBe("rtsp://u:secret@192.0.2.1/1");
	});

	test("a bad edit changes nothing", async () => {
		const response = await fetch(`${base}/api/state`, { method: "PUT", body: "{}" });
		expect(response.status).toBe(400);
	});
});

describe("adding cameras", () => {
	test.each(["exec:id", "ffmpeg:rtsp://h/1", "rtsp://h/1#raw=x", "echo:hello"])(
		"refuses %s",
		async (main) => {
			const response = await post("/api/cameras", { cameras: [{ name: "Bad", main }] });
			expect(response.status).toBe(400);
			expect(store.config.cameras.some((c) => c.name === "Bad")).toBe(false);
		},
	);

	test("adds an RTSP camera and folds in the password", async () => {
		const response = await post("/api/cameras", {
			cameras: [{ name: "Yard", main: "rtsp://192.0.2.2/1" }],
			user: "admin",
			password: "p#1",
		});
		expect(response.status).toBe(201);
		expect(store.config.cameras.find((c) => c.id === "yard")?.main).toBe(
			"rtsp://admin:p%231@192.0.2.2/1",
		);
	});

	test("removes a camera", async () => {
		await fetch(`${base}/api/cameras/yard`, { method: "DELETE" });
		expect(store.config.cameras.some((c) => c.id === "yard")).toBe(false);
	});
});

describe("origin", () => {
	const request = (origin: string | null, host = "wall.local:8090") =>
		new Request("http://x/", {
			headers: origin ? { origin, host } : { host },
		});

	test("same host passes", () => {
		expect(originAllowed(request("https://wall.local:8090"), [])).toBe(true);
	});

	test("a listed origin passes", () => {
		expect(originAllowed(request("https://wall.example"), ["https://wall.example"])).toBe(true);
	});

	test("a foreign page fails", () => {
		expect(originAllowed(request("https://evil.example"), [])).toBe(false);
	});

	test("a foreign page cannot write", async () => {
		const response = await post(
			"/api/cameras",
			{ cameras: [{ name: "Evil", main: "rtsp://h/1" }] },
			{ Origin: "https://evil.example" },
		);
		expect(response.status).toBe(403);
	});

	test("a foreign page cannot open a stream", async () => {
		const response = await fetch(`${base}/ws/door/sub`, {
			headers: {
				Origin: "https://evil.example",
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Version": "13",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
			},
		});
		expect(response.status).toBe(403);
	});
});

describe("stream proxy", () => {
	test("maps a camera to its go2rtc stream", async () => {
		const { socket } = await connect("/ws/door/sub");
		const chunks: unknown[] = [];
		const done = new Promise<void>((resolve) => {
			socket.binaryType = "arraybuffer";
			socket.onmessage = (event) => {
				chunks.push(event.data);
				if (chunks.length === 2) resolve();
			};
		});
		socket.send('{"type":"mse","value":"avc1.640029"}');
		await done;
		expect(opened.at(-1)).toContain("src=door_sub");
		expect(chunks[0]).toBe('{"type":"mse","value":"video/mp4"}');
		expect(chunks[1]).toBeInstanceOf(ArrayBuffer);
		socket.close();
	});

	test("forwards nothing but the codec list", async () => {
		const { socket } = await connect("/ws/door/main");
		const before = said.length;
		socket.send('{"type":"webrtc/offer","value":"x"}');
		socket.send("not json");
		await Bun.sleep(100);
		expect(said.length).toBe(before);
		socket.close();
	});

	test.each([
		"/ws/nobody/sub",
		"/ws/door/hd",
		"/ws/exec:id/sub",
		"/ws/door/sub/extra",
		"/ws/rtsp%3A%2F%2Fh%2F1/sub",
	])("refuses %s", async (path) => {
		const response = await fetch(`${base}${path}`);
		expect(response.status).toBe(404);
	});

	test("go2rtc's own API is not reachable through the app", async () => {
		const response = await fetch(`${base}/api/streams?src=exec:id`);
		expect(response.status).toBe(404);
		const socket = await fetch(`${base}/api/ws?src=exec:id`);
		expect(socket.status).toBe(404);
	});
});

describe("recorders", () => {
	let recorder: TcpServer;
	let port: number;

	beforeAll(async () => {
		recorder = await startFakeRecorder(join(import.meta.dir, "../demo"), 0);
		const address = recorder.address();
		port = typeof address === "object" && address ? address.port : 0;
		await store.update((config) => ({
			...config,
			cameras: [
				...config.cameras,
				{
					id: CameraId.parse("yard"),
					name: "Yard",
					groupId: null,
					main: "rtsp://127.0.0.1/mainStream2",
					sub: null,
					replay: null,
				},
			],
		}));
	});

	afterAll(() => {
		recorder.close();
	});

	const post = (body: unknown) =>
		fetch(`${base}/api/recorders`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});

	test("one that refuses the connection is not saved", async () => {
		const response = await post({ name: "Gone", host: "127.0.0.1", port: 1, password: "" });
		expect(response.status).toBe(502);
		expect(store.config.recorders).toHaveLength(0);
	});

	test("adding one links cameras on its address and keeps its password from the browser", async () => {
		const response = await post({
			name: "Back room",
			host: "127.0.0.1",
			port,
			password: "hunter2",
		});
		expect(response.status).toBe(201);
		const text = await response.text();
		expect(text).not.toContain("hunter2");
		expect(text).not.toContain("127.0.0.1");
		const state = JSON.parse(text);
		expect(state.recorders).toEqual([{ id: "back-room", name: "Back room", cameras: 1 }]);
		const yard = state.cameras.find((camera: { id: string }) => camera.id === "yard");
		expect(yard.hasReplay).toBe(true);
		expect(yard.replay).toBeUndefined();
	});

	test("a linked camera lists its days and a day's recordings", async () => {
		const days = await (await fetch(`${base}/api/replay/days?cameras=yard`)).json();
		expect(days.days.length).toBeGreaterThan(0);
		const day = days.days.at(-1);
		const spans = await (await fetch(`${base}/api/replay/spans?cameras=yard&day=${day}`)).json();
		expect(spans.spans.length).toBeGreaterThan(0);
	});

	test("a camera with no recorder has nothing to list, even among others", async () => {
		expect((await fetch(`${base}/api/replay/days?cameras=door`)).status).toBe(404);
		expect((await fetch(`${base}/api/replay/days?cameras=yard,door`)).status).toBe(404);
		expect((await fetch(`${base}/api/replay/days`)).status).toBe(404);
	});

	test("a date that is not a date is refused", async () => {
		expect((await fetch(`${base}/api/replay/spans?cameras=yard&day=yesterday`)).status).toBe(400);
	});

	const replayStatus = (query: string, headers?: Record<string, string>) =>
		fetch(`${base}/ws/replay?${query}`, {
			headers: {
				connection: "Upgrade",
				upgrade: "websocket",
				"sec-websocket-version": "13",
				"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
				...headers,
			},
		}).then((response) => response.status);

	test("a replay socket refuses a foreign page", async () => {
		const status = await replayStatus("cameras=yard&quality=sub&day=2026-11-06&ms=0", {
			origin: "https://evil.example",
		});
		expect(status).toBe(403);
	});

	test("a replay socket refuses a bad day, a bad time and an unlinked camera", async () => {
		expect(await replayStatus("cameras=yard&quality=sub&day=soon&ms=0")).toBe(404);
		expect(await replayStatus("cameras=yard&quality=sub&day=2026-11-06&ms=90000000")).toBe(404);
		expect(await replayStatus("cameras=yard&quality=best&day=2026-11-06&ms=0")).toBe(404);
		expect(await replayStatus("cameras=door&quality=sub&day=2026-11-06&ms=0")).toBe(404);
		expect(await replayStatus("cameras=yard,door&quality=sub&day=2026-11-06&ms=0")).toBe(404);
		expect(await replayStatus("quality=sub&day=2026-11-06&ms=0")).toBe(404);
		const many = Array.from({ length: 33 }, () => "yard").join(",");
		expect(await replayStatus(`cameras=${many}&quality=sub&day=2026-11-06&ms=0`)).toBe(404);
	});

	test("one socket carries a wall, each picture tagged with its place", async () => {
		const days = await (await fetch(`${base}/api/replay/days?cameras=yard`)).json();
		const query = `cameras=yard,yard&quality=sub&day=${days.days.at(-1)}&ms=3600000`;
		const socket = new WebSocket(`${base.replace("http", "ws")}/ws/replay?${query}`);
		socket.binaryType = "arraybuffer";
		const opened = new Set<number>();
		const tagged = new Set<number>();
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("No video came")), 5000);
			socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
				if (typeof event.data === "string") {
					const parsed = JSON.parse(event.data);
					if (parsed.type === "mse") opened.add(parsed.track);
				} else {
					tagged.add(new Uint8Array(event.data)[0] ?? -1);
				}
				if (opened.size === 2 && tagged.size === 2) {
					clearTimeout(timer);
					resolve();
				}
			};
		});
		socket.close();
		expect([...tagged].toSorted()).toEqual([0, 1]);
	});

	/** A viewer of eight pictures in HD, 700 KB a second of footage and 4 MB for the six ahead. */
	async function watchWall(onOpen: (socket: WebSocket) => void) {
		const days = await (await fetch(`${base}/api/replay/days?cameras=yard`)).json();
		const cameras = Array.from({ length: 8 }, () => "yard").join(",");
		const query = `cameras=${cameras}&quality=main&day=${days.days.at(-1)}&ms=3660000`;
		const socket = new WebSocket(`${base.replace("http", "ws")}/ws/replay?${query}`);
		socket.binaryType = "arraybuffer";
		const viewer = { socket, bytes: 0 };
		socket.onopen = () => onOpen(socket);
		socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
			if (typeof event.data !== "string") viewer.bytes += event.data.byteLength - 1;
		};
		return viewer;
	}

	test("a viewer is sent only a little more video than it says has arrived", async () => {
		const viewer = await watchWall((socket) => socket.send('{"type":"got","bytes":0,"seeks":0}'));
		try {
			await Bun.sleep(1500);
			// The least a viewer is allowed, and the pulls that went before one was answered.
			const first = viewer.bytes;
			expect(first).toBeGreaterThan(MIN_FLIGHT_BYTES / 2);
			expect(first).toBeLessThan(2_000_000);
			await Bun.sleep(300);
			expect(viewer.bytes).toBe(first);
			viewer.socket.send(JSON.stringify({ type: "got", bytes: first, seeks: 0 }));
			await Bun.sleep(1000);
			// From here a pull has a size, so the most over is one pull of eight key frames.
			const second = viewer.bytes - first;
			expect(second).toBeGreaterThan(MIN_FLIGHT_BYTES / 2);
			expect(second).toBeLessThan(MIN_FLIGHT_BYTES + 600_000);
		} finally {
			viewer.socket.close();
		}
	});

	test("a page from before the reports still gets its six seconds ahead", async () => {
		const viewer = await watchWall(() => undefined);
		try {
			for (let i = 0; i < 300 && viewer.bytes < 3_500_000; i++) await Bun.sleep(10);
			expect(viewer.bytes).toBeGreaterThan(3_500_000);
		} finally {
			viewer.socket.close();
		}
	});

	const clipOf = (query: string) => {
		const { from, to, ...rest } = Object.fromEntries(new URLSearchParams(query));
		return fetch(`${base}/api/replay/clip`, {
			method: "POST",
			body: JSON.stringify({ ...rest, from: Number(from), to: Number(to) }),
		});
	};
	const today = async () =>
		(await (await fetch(`${base}/api/replay/days?cameras=yard`)).json()).days.at(-1);

	test("a clip comes back as one MP4 of the length asked for", async () => {
		// Channel 2 records the first ten minutes of each hour.
		const response = await clipOf(
			`camera=yard&day=${await today()}&from=3660500&to=3664500&quality=sub`,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("video/mp4");
		// It starts on the key frame before the mark, which the demo clips have every second or two.
		const ms = Number(response.headers.get("x-clip-ms"));
		expect(ms).toBeGreaterThanOrEqual(3900);
		expect(ms).toBeLessThan(7000);
		const file = Buffer.from(await response.arrayBuffer());
		expect(file.toString("latin1", 4, 8)).toBe("ftyp");
	});

	test("a clip across a gap holds what was recorded, and a clip inside one says so", async () => {
		const day = await today();
		// 01:09:57 to 01:12:00, where the recording stops at 01:10:00.
		const across = await clipOf(`camera=yard&day=${day}&from=4197000&to=4320000&quality=sub`);
		expect(across.status).toBe(200);
		expect(Number(across.headers.get("x-clip-ms"))).toBeLessThan(6000);
		const inside = await clipOf(`camera=yard&day=${day}&from=4300000&to=4320000&quality=sub`);
		expect(inside.status).toBe(404);
		expect((await inside.json()).error).toContain("Nothing was recorded");
	});

	test("a clip that starts in a gap begins with the next recording", async () => {
		// 01:59:00 to 02:00:03, where recording starts again at 02:00:00.
		const response = await clipOf(
			`camera=yard&day=${await today()}&from=7140000&to=7203000&quality=sub`,
		);
		expect(response.status).toBe(200);
		const ms = Number(response.headers.get("x-clip-ms"));
		expect(ms).toBeGreaterThan(1000);
		expect(ms).toBeLessThan(4000);
	});

	test("multiple cameras come back as one ZIP of MP4s, skipping silent channels", async () => {
		const day = await today();
		const recorderId = store.config.recorders[0]?.id;
		if (!recorderId) throw new Error("Expected a recorder");
		await store.update((config) => ({
			...config,
			cameras: [
				...config.cameras,
				{
					id: CameraId.parse("gate"),
					name: "Gate",
					groupId: null,
					main: "rtsp://127.0.0.1/mainStream1",
					sub: null,
					replay: { recorder: recorderId, channel: 1 },
				},
			],
		}));
		try {
			// Single camera via `cameras` stays a plain MP4.
			const single = await fetch(`${base}/api/replay/clip`, {
				method: "POST",
				body: JSON.stringify({
					cameras: ["yard"],
					day,
					from: 3660500,
					to: 3664500,
					quality: "sub",
				}),
			});
			expect(single.status).toBe(200);
			expect(single.headers.get("content-type")).toBe("video/mp4");

			// Two cameras both recording at 01:01:00 -> ZIP with 2 MP4s.
			const both = await fetch(`${base}/api/replay/clip`, {
				method: "POST",
				body: JSON.stringify({
					cameras: ["gate", "yard"],
					day,
					from: 3660500,
					to: 3664500,
					quality: "sub",
				}),
			});
			expect(both.status).toBe(200);
			expect(both.headers.get("content-type")).toBe("application/zip");
			expect(both.headers.get("x-clip-count")).toBe("2");
			expect(both.headers.get("x-clip-skipped")).toBe("0");
			const zip = Buffer.from(await both.arrayBuffer());
			expect(zip.readUInt32LE(0)).toBe(0x04034b50);
			expect(zip.includes(`Gate_${day}_01-01-00.mp4`)).toBe(true);
			expect(zip.includes(`Yard_${day}_01-01-00.mp4`)).toBe(true);
			expect(zip.includes("ftyp")).toBe(true);

			// At 01:11:40 yard (channel 2) is silent while gate (channel 1) records -> 1 saved, 1 skipped.
			const partial = await fetch(`${base}/api/replay/clip`, {
				method: "POST",
				body: JSON.stringify({
					cameras: ["gate", "yard"],
					day,
					from: 4300000,
					to: 4304000,
					quality: "sub",
				}),
			});
			expect(partial.status).toBe(200);
			expect(partial.headers.get("content-type")).toBe("application/zip");
			expect(partial.headers.get("x-clip-count")).toBe("1");
			expect(partial.headers.get("x-clip-skipped")).toBe("1");

			// Including an unrecorded camera is refused.
			const missing = await fetch(`${base}/api/replay/clip`, {
				method: "POST",
				body: JSON.stringify({
					cameras: ["gate", "door"],
					day,
					from: 3660500,
					to: 3664500,
					quality: "sub",
				}),
			});
			expect(missing.status).toBe(404);
		} finally {
			await store.update((config) => ({
				...config,
				cameras: config.cameras.filter((c) => c.id !== "gate"),
			}));
		}
	});

	const stillsOf = (body: object) =>
		fetch(`${base}/api/replay/stills`, { method: "POST", body: JSON.stringify(body) });

	test("stills come one line to a slot, and say which had nothing recorded", async () => {
		// 01:00 to 01:24, a minute each, on a camera that records the first ten of an hour.
		const response = await stillsOf({
			camera: "yard",
			day: await today(),
			from: 3_600_000,
			to: 5_040_000,
		});
		expect(response.status).toBe(200);
		const lines = (await response.text())
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines.map((line) => line.slot)).toEqual(Array.from({ length: 24 }, (_, i) => i));
		expect(lines.map((line) => line.picture !== null)).toEqual(
			Array.from({ length: 24 }, (_, i) => i < 10),
		);
		const file = Buffer.from(lines[3].picture.mp4, "base64");
		expect(file.toString("latin1", 4, 8)).toBe("ftyp");
	});

	test("stills refuse a bad stretch and a camera with no recorder", async () => {
		const ask = async (body: object) =>
			(await stillsOf({ camera: "yard", day: "2026-11-06", from: 0, to: 86_400_000, ...body }))
				.status;
		expect(await ask({ to: 59_999 })).toBe(400);
		expect(await ask({ to: 86_400_001 })).toBe(400);
		expect(await ask({ day: "yesterday" })).toBe(400);
		expect(await ask({ camera: "door" })).toBe(404);
	});

	test("viewers who leave give their place back", async () => {
		const day = await today();
		for (let i = 0; i < 6; i++) {
			const leaving = new AbortController();
			const response = await fetch(`${base}/api/replay/stills`, {
				method: "POST",
				body: JSON.stringify({ camera: "yard", day, from: 0, to: 86_400_000 }),
				signal: leaving.signal,
			});
			expect(response.status).toBe(200);
			leaving.abort();
			await Bun.sleep(50);
		}
	});

	test("a viewer who leaves between pictures doesn't keep the recorder's connection", async () => {
		const connections = () =>
			new Promise<number>((resolve) => recorder.getConnections((_, count) => resolve(count)));
		const settles = async (count: number) => {
			for (let i = 0; i < 40 && (await connections()) !== count; i++) await Bun.sleep(25);
			return connections();
		};
		const before = await settles(0);
		// Straight to the handler, because a socket would buffer every line and never hold it up.
		const { fetch: handle } = createApp({
			store,
			login: await Login.open({ dir: await mkdtemp(join(dir, "login-")) }),
			go2rtc: new Go2rtc(`http://127.0.0.1:${fake.port}`),
			staticDir: dir,
			allowedOrigins: [],
		});
		const response = await handle(
			new Request(`${base}/api/replay/stills`, {
				method: "POST",
				body: JSON.stringify({ camera: "yard", day: await today(), from: 0, to: 86_400_000 }),
			}),
			app,
		);
		const reader = response?.body?.getReader();
		await reader?.read();
		await Bun.sleep(200);
		expect(await connections()).toBe(before + 1);
		await reader?.cancel();
		expect(await settles(before)).toBe(before);
	});

	const motionOf = (body: object, signal?: AbortSignal) =>
		fetch(`${base}/api/replay/motion`, {
			method: "POST",
			body: JSON.stringify(body),
			...(signal && { signal }),
		});

	test("a search for movement reports as it goes and ends where it was told to", async () => {
		const response = await motionOf({
			camera: "yard",
			day: await today(),
			from: 3_600_000,
			to: 3_900_000,
		});
		expect(response.status).toBe(200);
		const lines = (await response.text())
			.trim()
			.split("\n")
			.map((line) => MotionLine.parse(JSON.parse(line)));
		expect(lines.at(-1)).toMatchObject({ upTo: 3_900_000 });
		const moved = lines.flatMap((line) => ("moved" in line ? line.moved : []));
		expect(moved.length).toBeGreaterThan(100);
		// 576 squares of the picture, a bit each.
		expect(moved.every(([, cells]) => Buffer.from(cells, "base64").length === 72)).toBe(true);
	});

	test("a search refuses a bad stretch and a camera with no recorder", async () => {
		const ask = async (body: object) =>
			(await motionOf({ camera: "yard", day: "2026-11-06", from: 0, to: 1000, ...body })).status;
		expect(await ask({ to: 0 })).toBe(400);
		expect(await ask({ to: 86_400_001 })).toBe(400);
		expect(await ask({ day: "yesterday" })).toBe(400);
		expect(await ask({ camera: "door" })).toBe(404);
	});

	test("two searches run at once, and leaving one makes room", async () => {
		const whole = { camera: "yard", day: await today(), from: 0, to: 86_400_000 };
		const leaving = new AbortController();
		const running = await Promise.all([
			motionOf(whole, leaving.signal),
			motionOf(whole, leaving.signal),
		]);
		expect(running.map(({ status }) => status)).toEqual([200, 200]);
		expect((await motionOf(whole)).status).toBe(429);
		leaving.abort();
		await Bun.sleep(100);
		const next = await motionOf(whole);
		expect(next.status).toBe(200);
		await next.body?.cancel();
	});

	test("a clip refuses a bad stretch and a camera with no recorder", async () => {
		const ask = async (query: string) => (await clipOf(query)).status;
		const rest = "day=2026-11-06&quality=sub";
		expect(await ask(`camera=yard&from=2000&to=1000&${rest}`)).toBe(400);
		expect(await ask(`camera=yard&from=0&to=300001&${rest}`)).toBe(400);
		expect(await ask(`camera=yard&from=0&to=90000000&${rest}`)).toBe(400);
		expect(await ask(`camera=yard&from=soon&to=1000&${rest}`)).toBe(400);
		expect(await ask(`camera=yard&to=1000&${rest}`)).toBe(400);
		expect(await ask(`camera=door&from=0&to=1000&${rest}`)).toBe(404);
	});

	test("removing one takes the links with it", async () => {
		const response = await fetch(`${base}/api/recorders/back-room`, { method: "DELETE" });
		const state = await response.json();
		expect(state.recorders).toEqual([]);
		expect(state.cameras.every((c: { hasReplay: boolean }) => !c.hasReplay)).toBe(true);
	});
});

describe("static files", () => {
	test("serves the page with a CSP", async () => {
		const response = await fetch(`${base}/`);
		expect(await response.text()).toContain("Camwall");
		expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
	});

	test("does not walk out of the folder", async () => {
		const response = await fetch(`${base}/..%2fconfig.json`);
		expect(await response.text()).not.toContain("secret");
		const dots = await fetch(`${base}/%2e%2e/config.json`);
		expect(await dots.text()).not.toContain("secret");
	});
});
