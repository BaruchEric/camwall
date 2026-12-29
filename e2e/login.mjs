// The login, end to end: set it, meet it, use it, change it under another device, turn it off.
// It runs after smoke.mjs, because it changes the demo server, and it puts it back.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const base = process.env.CAMWALL_URL ?? "http://127.0.0.1:8090";
const out = process.env.CAMWALL_SHOTS ?? "test-results";
mkdirSync(out, { recursive: true });
// A wall in use must never get its password from a test.
if (!["127.0.0.1", "localhost"].includes(new URL(base).hostname)) {
	throw new Error("The login checks only run against a server on this machine");
}

const results = [];
function check(name, ok, detail = "") {
	results.push(ok);
	console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const first = randomUUID();
const second = randomUUID();
const errors = [];
const browser = await chromium.launch({ channel: "chrome", headless: true });

async function device(options) {
	const context = await browser.newContext(options);
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	page.on("pageerror", (error) => errors.push(error.message));
	return page;
}

const playing = (page) =>
	page.waitForFunction(() =>
		[...document.querySelectorAll(".tile video")].some((v) => v.readyState >= 2 && !v.paused),
	);
const openTab = async (page) => {
	await page.locator('[aria-label="Settings"]').click();
	await page.locator(".tab", { hasText: "Login" }).click();
};
const fill = (page, label, value) => page.getByLabel(label, { exact: true }).fill(value);
const logIn = async (page, password) => {
	await fill(page, "Password", password);
	await page.locator(".login button").click();
};
const fresh = "New password, at least 8 characters";

const desk = await device({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
const phone = await device({
	viewport: { width: 390, height: 844 },
	deviceScaleFactor: 2,
	isMobile: true,
	hasTouch: true,
	colorScheme: "light",
});
let password = null;
try {
	await Promise.all([
		desk.goto(`${base}/?view=group:yard`),
		phone.goto(`${base}/?view=group:yard`),
	]);
	await Promise.all([playing(desk), playing(phone)]);

	await openTab(desk);
	await desk.screenshot({ path: join(out, "login-off.png") });
	await fill(desk, fresh, first);
	await fill(desk, "New password again", second);
	await desk.locator(".login-form button").click();
	check(
		"two different new passwords are caught",
		(await desk.locator(".dialog .error").textContent()).includes("differ"),
	);
	await fill(desk, "New password again", first);
	await desk.locator(".login-form button").click();
	await desk.locator('.dialog [role="status"]', { hasText: "Password saved" }).waitFor();
	password = first;
	await phone.locator(".login").waitFor();
	check("a page that was already open meets the login by itself", true);
	await desk.waitForTimeout(3500);
	check("whoever set it stays in", (await desk.locator(".login").count()) === 0);
	await desk.screenshot({ path: join(out, "login-on.png") });
	await desk.keyboard.press("Escape");
	await playing(desk);
	check("and their tiles come back", true);

	await logIn(phone, second);
	await phone.locator(".login .error", { hasText: "Wrong password" }).waitFor();
	await phone.screenshot({ path: join(out, "login-page.png") });
	check("a wrong password says so", true);
	await logIn(phone, first);
	await phone.waitForSelector(".tile");
	await playing(phone);
	check(
		"the right one brings the wall back where it was",
		new URL(phone.url()).searchParams.get("view") === "group:yard",
	);

	const cookies = await phone.context().cookies();
	check(
		"scripts can't read the cookie",
		cookies.length === 1 && cookies[0].httpOnly && !(await phone.evaluate(() => document.cookie)),
	);

	const pad = (n) => String(n).padStart(2, "0");
	const day = new Date(Date.now() - 86_400_000);
	const at = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}T10:05:00`;
	const link = await device({ viewport: { width: 1280, height: 800 } });
	await link.goto(`${base}/?view=all&replay=gate&at=${at}`);
	await logIn(link, first);
	await link.locator(".replay-stamp", { hasText: "10:05" }).waitFor();
	check("a link to a moment still opens there after the login", true);

	await openTab(desk);
	await fill(desk, "Current password", first);
	await fill(desk, fresh, second);
	await fill(desk, "New password again", second);
	await desk.locator(".login-form button").click();
	await desk.locator('.dialog [role="status"]', { hasText: "Password saved" }).waitFor();
	password = second;
	await Promise.all([phone.locator(".login").waitFor(), link.locator(".login").waitFor()]);
	check("a new password logs out the wall and the playback elsewhere", true);

	await desk.locator("button", { hasText: "Log out here" }).click();
	await desk.locator(".login").waitFor();
	check("logging out leads to the login", true);
	await logIn(desk, second);
	await desk.waitForSelector(".tile");

	await openTab(desk);
	await fill(desk, "Current password", second);
	await desk.locator("button", { hasText: "Turn off the login" }).click();
	await desk.locator('.dialog [role="status"]', { hasText: "The login is off" }).waitFor();
	password = null;
	await phone.reload();
	await phone.waitForSelector(".tile");
	check("turning it off opens the wall again", true);
} finally {
	// Leave the demo open, however far this got.
	if (password !== null) {
		const left = await desk.evaluate(async (current) => {
			const put = (path, method, body) =>
				fetch(path, { method, body: JSON.stringify(body) }).then((r) => r.status);
			await put("/api/login", "POST", { password: current });
			return put("/api/login", "PUT", { current, next: null });
		}, password);
		console.log(`The run stopped early. Turning the login off answered ${left}.`);
	}
	check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
	await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} login checks passed`);
process.exit(failed === 0 ? 0 : 1);
