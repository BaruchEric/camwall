import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/** `key` signs the session cookies, so a new one signs every device out. */
const LoginFile = z.object({
	version: z.literal(1),
	hash: z.string().min(1),
	key: z.string().min(43),
});
type LoginFile = z.infer<typeof LoginFile>;

const DAY = 86_400_000;
const SESSION_MS = 90 * DAY;
/** A session this old gets a fresh cookie when the page loads, so a wall in use stays signed in. */
const RENEW_MS = DAY;

/** The wait after a wrong password, which holds up every guess behind it. */
const WRONG_MS = 1000;
const MAX_WAITING = 5;

export type Checked = "ok" | "wrong" | "busy";

/** Browsers take a `__Host-` cookie only over https and only from this exact host. */
const SECURE_COOKIE = "__Host-camwall";
const PLAIN_COOKIE = "camwall";

/**
 * The one password in front of Camwall, off until somebody sets it. It has a file of its own, so
 * the config never holds it. Deleting the file and restarting turns the login off.
 */
export class Login {
	#file: LoginFile | null;
	#path: string;
	#wrongMs: number;
	#waiting = 0;
	#queue: Promise<unknown> = Promise.resolve();

	private constructor(file: LoginFile | null, path: string, wrongMs: number) {
		this.#file = file;
		this.#path = path;
		this.#wrongMs = wrongMs;
	}

	/** Throws on a file it can't read. Starting without the login would open the cameras. */
	static async open({
		dir,
		wrongMs = WRONG_MS,
	}: {
		dir: string;
		wrongMs?: number;
	}): Promise<Login> {
		const path = join(dir, "login.json");
		let text: string;
		try {
			text = await Bun.file(path).text();
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") {
				return new Login(null, path, wrongMs);
			}
			throw error;
		}
		try {
			return new Login(LoginFile.parse(JSON.parse(text)), path, wrongMs);
		} catch {
			throw new Error(`${path} is damaged. Delete it to turn the login off.`);
		}
	}

	get on(): boolean {
		return this.#file !== null;
	}

	/** One guess at a time, with a wait after a wrong one. */
	check(password: string): Promise<Checked> {
		return this.#next(() => this.#matches(password));
	}

	/** Sets the password, or turns the login off with null. Once one is set, that takes knowing it. */
	change({ current, next }: { current: string | null; next: string | null }): Promise<Checked> {
		return this.#next(async () => {
			if (this.#file !== null && (current === null || !(await this.#matches(current))))
				return false;
			if (next === null) {
				await rm(this.#path, { force: true });
				this.#file = null;
				return true;
			}
			const file: LoginFile = {
				version: 1,
				hash: await Bun.password.hash(next),
				key: randomBytes(32).toString("base64url"),
			};
			await mkdir(join(this.#path, ".."), { recursive: true });
			const temp = `${this.#path}.tmp`;
			await writeFile(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
			await rename(temp, this.#path);
			this.#file = file;
			return true;
		});
	}

	/** True when the login is off, or the request carries a session it signed. */
	allows(request: Request, now = Date.now()): boolean {
		return this.#file === null || this.#expiry(request, now) !== null;
	}

	/** The cookie that signs this browser in. */
	signIn({ secure, now = Date.now() }: { secure: boolean; now?: number }): string {
		const expires = String(now + SESSION_MS);
		return cookie(secure, `${expires}.${this.#sign(expires)}`, SESSION_MS / 1000);
	}

	/** A fresh cookie for a session that is due one. */
	renew(request: Request, now = Date.now()): string | null {
		if (this.#file === null) return null;
		const expires = this.#expiry(request, now);
		if (expires === null || expires - now > SESSION_MS - RENEW_MS) return null;
		return this.signIn({ secure: cookies(request).has(SECURE_COOKIE), now });
	}

	#expiry(request: Request, now: number): number | null {
		const sent = cookies(request);
		const [expires, signature] = (sent.get(SECURE_COOKIE) ?? sent.get(PLAIN_COOKIE) ?? "").split(
			".",
		);
		if (!expires || !signature) return null;
		const given = Buffer.from(signature);
		const right = Buffer.from(this.#sign(expires));
		if (given.length !== right.length || !timingSafeEqual(given, right)) return null;
		return Number(expires) > now ? Number(expires) : null;
	}

	#sign(expires: string): string {
		if (this.#file === null) throw new Error("The login is off");
		return createHmac("sha256", this.#file.key).update(expires).digest("base64url");
	}

	async #matches(password: string): Promise<boolean> {
		return this.#file !== null && (await Bun.password.verify(password, this.#file.hash));
	}

	#next(attempt: () => Promise<boolean>): Promise<Checked> {
		if (this.#waiting >= MAX_WAITING) return Promise.resolve("busy");
		this.#waiting++;
		const run = async (): Promise<Checked> => {
			try {
				if (await attempt()) return "ok";
				await Bun.sleep(this.#wrongMs);
				return "wrong";
			} finally {
				this.#waiting--;
			}
		};
		const result = this.#queue.then(run);
		this.#queue = result.catch(() => undefined);
		return result;
	}
}

function cookie(secure: boolean, value: string, seconds: number): string {
	const name = secure ? SECURE_COOKIE : PLAIN_COOKIE;
	return `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Both cookies, emptied. */
export const signedOut = (): string[] => [cookie(true, "", 0), cookie(false, "", 0)];

function cookies(request: Request): Map<string, string> {
	const found = new Map<string, string>();
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const at = part.indexOf("=");
		if (at > 0) found.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
	}
	return found;
}
