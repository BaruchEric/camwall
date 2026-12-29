import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { createApp, type SocketData } from "@/server/app";
import { Go2rtc } from "@/server/go2rtc";
import { Login } from "@/server/login";
import { Store } from "@/server/store";
import { SIGNED_OUT } from "@/shared/schema";

const FIRST = "first horse battery";
const SECOND = "second horse battery";
const DAY = 86_400_000;

let dir: string;
let login: Login;
let app: Server<SocketData>;
let upstream: Server<undefined>;
let base: string;

beforeAll(() => {
	upstream = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, server) => (server.upgrade(request) ? undefined : Response.json({})),
		websocket: { message() {} },
	});
});

afterAll(() => void upstream.stop(true));

beforeEach(async () => {
	app?.stop(true);
	if (dir) await rm(dir, { recursive: true, force: true });
	dir = await mkdtemp(join(tmpdir(), "camwall-login-"));
	const door = { id: "door", name: "Door", groupId: null, main: "rtsp://192.0.2.1/1", sub: null };
	await writeFile(
		join(dir, "config.json"),
		JSON.stringify({ version: 1, groups: [], views: [], cameras: [door] }),
	);
	await writeFile(join(dir, "index.html"), "<title>Camwall</title>");
	login = await Login.open({ dir, wrongMs: 1 });
	app = Bun.serve<SocketData>({
		port: 0,
		hostname: "127.0.0.1",
		...createApp({
			store: await Store.open({ dir, allowVirtual: false }),
			login,
			go2rtc: new Go2rtc(`http://127.0.0.1:${upstream.port}`),
			staticDir: dir,
			allowedOrigins: ["https://wall.example"],
		}),
	});
	base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
	app.stop(true);
	await rm(dir, { recursive: true, force: true });
});

type Extra = { cookie?: string; origin?: string };

const ask = (method: string, path: string, body?: unknown, extra: Extra = {}) =>
	fetch(`${base}${path}`, {
		method,
		headers: { "Content-Type": "application/json", ...extra },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

/** The `name=value` a browser would send back. */
const cookieOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.find((c) => !c.includes("Max-Age=0"))
		?.split(";")[0] ?? "";

async function setPassword(next: string | null, current: string | null, cookie = "") {
	const response = await ask("PUT", "/api/login", { current, next }, { cookie });
	expect(response.status).toBe(200);
	return cookieOf(response);
}

const stateWith = async (cookie: string) =>
	(await ask("GET", "/api/state", undefined, { cookie })).status;

/** The socket once it opens, or null when the server refuses it. */
function connect(path: string, cookie = ""): Promise<WebSocket | null> {
	return new Promise((resolve) => {
		// Bun's sockets take headers, which the browser's type for them doesn't know.
		const socket: WebSocket = Reflect.construct(WebSocket, [
			`${base.replace("http", "ws")}${path}`,
			{ headers: { cookie } },
		]);
		socket.onopen = () => resolve(socket);
		socket.onerror = () => resolve(null);
	});
}

describe("with no password", () => {
	test("everything is open and the state says so", async () => {
		const response = await ask("GET", "/api/state");
		expect(response.status).toBe(200);
		expect((await response.json()).login).toBe(false);
		expect(response.headers.getSetCookie()).toEqual([]);
		const socket = await connect("/ws/door/main");
		expect(socket).not.toBeNull();
		socket?.close();
	});

	test("a page on another site can't set one", async () => {
		const response = await ask(
			"PUT",
			"/api/login",
			{ current: null, next: FIRST },
			{ origin: "https://evil.example" },
		);
		expect(response.status).toBe(403);
		expect(login.on).toBe(false);
	});

	test("a short password is refused", async () => {
		const response = await ask("PUT", "/api/login", { current: null, next: "short" });
		expect(response.status).toBe(400);
		expect((await response.json()).error).toContain("at least 8");
		expect(login.on).toBe(false);
	});
});

describe("with a password", () => {
	test("the API and the sockets refuse without a session", async () => {
		await setPassword(FIRST, null);
		const routes = [
			["GET", "/api/state"],
			["HEAD", "/api/state"],
			["PUT", "/api/state"],
			["POST", "/api/cameras"],
			["DELETE", "/api/cameras/door"],
			["POST", "/api/discover"],
			["POST", "/api/recorders"],
			["DELETE", "/api/recorders/any"],
			["GET", "/api/replay/days?cameras=door"],
			["GET", "/api/replay/spans?cameras=door&day=2026-12-01"],
			["POST", "/api/replay/clip"],
			["PUT", "/api/login"],
			["GET", "/api/login"],
			["GET", "/api/anything-new"],
			["GET", "/ws/door/main"],
			["GET", "/ws/replay?cameras=door&day=2026-12-01&ms=0&quality=main"],
		] as const;
		for (const [method, path] of routes) {
			const response = await ask(method, path);
			expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 401`);
			if (method !== "HEAD") expect((await response.json()).login).toBe(true);
		}
		expect(await connect("/ws/door/main")).toBeNull();
	});

	test("the page and the health check stay open", async () => {
		await setPassword(FIRST, null);
		expect((await ask("GET", "/")).status).toBe(200);
		expect((await ask("GET", "/healthz")).status).toBe(200);
	});

	test("logging in opens both, and logging out clears the cookie", async () => {
		await setPassword(FIRST, null);
		const wrong = await ask("POST", "/api/login", { password: SECOND });
		expect(wrong.status).toBe(403);
		expect(wrong.headers.getSetCookie()).toEqual([]);

		const right = await ask("POST", "/api/login", { password: FIRST });
		expect(right.status).toBe(200);
		const cookie = cookieOf(right);
		const state = await ask("GET", "/api/state", undefined, { cookie });
		expect((await state.json()).login).toBe(true);
		const socket = await connect("/ws/door/main", cookie);
		expect(socket).not.toBeNull();
		socket?.close();

		const out = await ask("POST", "/api/logout", {}, { cookie });
		expect(out.headers.getSetCookie().every((c) => c.includes("Max-Age=0"))).toBe(true);
	});

	test("the cookie is out of reach of scripts, and https only behind https", async () => {
		await setPassword(FIRST, null);
		const plain = await ask("POST", "/api/login", { password: FIRST });
		const [http = ""] = plain.headers.getSetCookie();
		expect(http).toStartWith("camwall=");
		expect(http).toContain("HttpOnly");
		expect(http).toContain("SameSite=Lax");
		expect(http).not.toContain("Domain");
		const proxied = await ask(
			"POST",
			"/api/login",
			{ password: FIRST },
			{ origin: "https://wall.example" },
		);
		const [https = ""] = proxied.headers.getSetCookie();
		expect(https).toStartWith("__Host-camwall=");
		expect(https).toContain("Secure");
		expect(await stateWith(cookieOf(proxied))).toBe(200);
	});

	test("forged and expired sessions are refused", async () => {
		const cookie = await setPassword(FIRST, null);
		const [expires = "", signature = ""] = cookie.replace("camwall=", "").split(".");
		expect(await stateWith(`camwall=${Number(expires) + 1}.${signature}`)).toBe(401);
		expect(await stateWith(`camwall=${expires}.${"A".repeat(signature.length)}`)).toBe(401);
		expect(await stateWith(`camwall=${expires}`)).toBe(401);
		expect(await stateWith("camwall=")).toBe(401);
		const old = login.signIn({ secure: false, now: Date.now() - 91 * DAY }).split(";")[0] ?? "";
		expect(await stateWith(old)).toBe(401);
	});

	test("a session over a day old is renewed when the page loads", async () => {
		const fresh = await setPassword(FIRST, null);
		const first = await ask("GET", "/api/state", undefined, { cookie: fresh });
		expect(first.headers.getSetCookie()).toEqual([]);
		const old = login.signIn({ secure: true, now: Date.now() - 2 * DAY }).split(";")[0] ?? "";
		const second = await ask("GET", "/api/state", undefined, { cookie: old });
		expect(second.headers.getSetCookie()[0]).toStartWith("__Host-camwall=");
		expect(cookieOf(second)).not.toBe(old);
	});

	test("changing it takes the old one, and signs everyone else out", async () => {
		const mine = await setPassword(FIRST, null);
		const other = cookieOf(await ask("POST", "/api/login", { password: FIRST }));
		const socket = await connect("/ws/door/main", other);
		const closed = new Promise<number>((resolve) => {
			if (socket) socket.onclose = (event) => resolve(event.code);
		});

		for (const current of [null, "", SECOND]) {
			const refused = await ask("PUT", "/api/login", { current, next: SECOND }, { cookie: mine });
			expect(refused.status).toBe(403);
		}
		expect(await stateWith(other)).toBe(200);

		const next = await setPassword(SECOND, FIRST, mine);
		expect(await stateWith(next)).toBe(200);
		expect(await stateWith(mine)).toBe(401);
		expect(await stateWith(other)).toBe(401);
		expect(await closed).toBe(SIGNED_OUT);
		expect((await ask("POST", "/api/login", { password: FIRST })).status).toBe(403);
	});

	test("turning it off takes the password too", async () => {
		const cookie = await setPassword(FIRST, null);
		const refused = await ask("PUT", "/api/login", { current: SECOND, next: null }, { cookie });
		expect(refused.status).toBe(403);
		await setPassword(null, FIRST, cookie);
		expect(await stateWith("")).toBe(200);
		expect(await Bun.file(join(dir, "login.json")).exists()).toBe(false);
	});

	test("a pile of guesses is turned away", async () => {
		await setPassword(FIRST, null);
		const answers = await Promise.all(
			Array.from({ length: 12 }, () => ask("POST", "/api/login", { password: SECOND })),
		);
		const codes = answers.map((a) => a.status);
		expect(codes).toContain(429);
		expect(codes.every((code) => code === 403 || code === 429)).toBe(true);
		expect((await ask("POST", "/api/login", { password: FIRST })).status).toBe(200);
	});

	test("nothing sent to the browser holds the password, its hash or the key", async () => {
		const cookie = await setPassword(FIRST, null);
		const file = JSON.parse(await readFile(join(dir, "login.json"), "utf8"));
		const text = await (await ask("GET", "/api/state", undefined, { cookie })).text();
		for (const secret of [FIRST, file.hash, file.key]) expect(text).not.toContain(secret);
		expect(JSON.stringify(file)).not.toContain(FIRST);
	});
});

describe("the file", () => {
	test("survives a restart, sessions included, and only its owner can read it", async () => {
		const cookie = await setPassword(FIRST, null);
		expect((await stat(join(dir, "login.json"))).mode & 0o777).toBe(0o600);
		const again = await Login.open({ dir });
		expect(again.on).toBe(true);
		expect(again.allows(new Request(base, { headers: { cookie } }))).toBe(true);
		expect(again.allows(new Request(base))).toBe(false);
	});

	test.each(["", "{}", "not json", '{"version":1,"hash":"","key":""}'])(
		"a damaged one stops the start: %p",
		async (text) => {
			await writeFile(join(dir, "login.json"), text);
			expect(Login.open({ dir })).rejects.toThrow("damaged");
		},
	);
});
