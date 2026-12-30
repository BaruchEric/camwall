// Bookmarks a moment with a note, finds it again from another browser, changes it and deletes
// it, on the demo stack.
//   CAMWALL_BROWSER=webkit runs it in Safari's engine instead of Chrome.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit } from "playwright-core";

const base = process.env.CAMWALL_URL ?? "http://127.0.0.1:8090";
const out = process.env.CAMWALL_SHOTS ?? "test-results";
const safari = process.env.CAMWALL_BROWSER === "webkit";
mkdirSync(out, { recursive: true });

const results = [];
function check(name, ok, detail = "") {
	results.push(ok);
	console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const browser = safari ? await webkit.launch() : await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));

const pad = (n) => String(n).padStart(2, "0");
const yesterday = new Date(Date.now() - 86_400_000);
const day = `${yesterday.getFullYear()}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}`;

const kept = async () => (await (await fetch(`${base}/api/bookmarks`)).json()).bookmarks;
const send = (method, path, body) =>
	fetch(`${base}${path}`, {
		method,
		headers: { "Content-Type": "application/json", Origin: base },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
// The demo keeps its data between runs, so each one starts with no bookmarks.
for (const item of await kept()) await send("DELETE", `/api/bookmarks/${item.id}`);

const video = ".replay-picture video";
const time = () => page.evaluate((v) => document.querySelector(v).currentTime, video);
const open = async (camera, at) => {
	await page.goto(`${base}/?view=all&replay=${camera}&at=${day}T${at}`);
	await page.waitForFunction((v) => document.querySelector(v)?.currentTime > 1, video);
};
const button = page.locator('.replay-bar [aria-label^="Bookmarks"]');
const panel = page.locator(".bookmarks");
const rows = page.locator(".bookmarks-list .bookmark");
const flags = page.locator(".replay-bookmark");
const toast = page.locator(".toast");

// One camera, held still so the moment is known.
await open("gate", "10:00:30");
await page.keyboard.press(" ");
const held = await time();
check("no bookmark shows on a day without one", (await flags.count()) === 0);

await page.keyboard.press("k");
await panel.waitFor();
check(
	"K opens the panel on the note",
	(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) ===
		"Note for this moment",
);
check(
	"which names the camera and the moment",
	(await page.locator(".bookmarks-here").textContent()).startsWith("Gate at 10:00:"),
	await page.locator(".bookmarks-here").textContent(),
);
check("and says there are none yet", (await panel.textContent()).includes("No bookmarks yet"));
await page.keyboard.type("White van at the gate");
check("typing a note leaves the picture alone", Math.abs((await time()) - held) < 0.001);
await page.keyboard.press("Enter");
await toast.filter({ hasText: "Bookmarked" }).waitFor();
check("Enter keeps it, and says so", (await toast.textContent()).includes("on Gate"));
check("the panel closes", (await panel.count()) === 0);
await flags.first().waitFor();
check("the timeline gets a flag", (await flags.count()) === 1);
const [saved] = await kept();
check(
	"the server holds the camera, the day, the moment and the note",
	saved?.camera === "gate" &&
		saved.day === day &&
		Math.abs(saved.ms - held * 1000) < 2 &&
		saved.note === "White van at the gate",
	JSON.stringify(saved),
);

// Away, and back by the list.
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowRight");
await page.waitForFunction(
	([v, was]) => document.querySelector(v).currentTime > was + 15,
	[video, held],
);
await button.click();
await rows.first().waitFor();
check(
	"the list shows it with its camera and note",
	(await rows.count()) === 1 &&
		(await rows.first().textContent()).includes("Gate") &&
		(await rows.first().textContent()).includes("White van at the gate"),
);
await page.screenshot({ path: join(out, "bookmarks-panel.png") });
await rows.first().locator(".bookmark-go").click();
await page.waitForFunction(
	([v, was]) => Math.abs(document.querySelector(v).currentTime - was) < 0.5,
	[video, held],
);
check("choosing it plays that moment", true);

// The flag takes a click that lands a few pixels off.
await page.keyboard.press("ArrowRight");
await page.waitForFunction(
	([v, was]) => document.querySelector(v).currentTime > was + 8,
	[video, held],
);
await page.keyboard.press(" ");
const flag = await flags.first().boundingBox();
const track = await page.locator(".replay-timeline").boundingBox();
await page.mouse.move(flag.x + 4, track.y + 10);
await page.locator(".replay-hover").waitFor();
check(
	"pointing at the flag shows the note",
	(await page.locator(".replay-hover").textContent()).includes("White van at the gate"),
	await page.locator(".replay-hover").textContent(),
);
await page.mouse.down();
await page.mouse.up();
await page.waitForFunction(
	([v, was]) => Math.abs(document.querySelector(v).currentTime - was) < 0.5,
	[video, held],
);
check("and a click on it lands on the moment", true);

// The note changes in place.
await button.click();
await rows.first().locator('[aria-label^="Change the note"]').click();
await page.keyboard.press(safari ? "Meta+a" : "ControlOrMeta+a");
await page.keyboard.type("Delivery, white van");
await page.keyboard.press("Enter");
await rows.first().locator(".bookmark-note", { hasText: "Delivery, white van" }).waitFor();
check("a note can be changed", (await kept())[0]?.note === "Delivery, white van");
await page.keyboard.press("Escape");
check("Esc closes the panel", (await panel.count()) === 0);
check("and stays on the camera", (await page.locator(".replay-picture").count()) === 1);

// Another browser made one on another camera. It turns up when this window gets the focus.
await send("POST", "/api/bookmarks", {
	camera: "side-door",
	day,
	ms: 3_605_000,
	note: "Door left open",
});
await page.evaluate(() => window.dispatchEvent(new Event("focus")));
await button.click();
await page.waitForFunction(
	() => document.querySelectorAll(".bookmarks-list .bookmark").length === 2,
);
check(
	"a bookmark from another device shows up, newest footage first",
	(await rows.first().textContent()).includes("Gate") &&
		(await rows.nth(1).textContent()).includes("Side door"),
);
await rows.nth(1).locator(".bookmark-go").click();
await page.waitForFunction(
	(v) => Math.abs(document.querySelector(v)?.currentTime - 3605) < 3,
	video,
	{ timeout: 20_000 },
);
check(
	"choosing it opens the other camera at its moment",
	(await page.locator(".replay-stamp").textContent()).startsWith("Side door"),
	await page.locator(".replay-stamp").textContent(),
);
check("with its own flag on the timeline", (await flags.count()) === 1);

// On the wall a bookmark needs a camera, which is the selected tile's.
await page.keyboard.press("Escape");
await page.locator(".replay-wall").waitFor();
await page.waitForFunction(() => document.querySelector(".replay-wall video")?.currentTime > 1);
check("the wall shows the flags of every camera on it", (await flags.count()) === 2);
await page.keyboard.press("k");
await panel.waitFor();
check(
	"with no tile selected the panel asks for one",
	(await panel.textContent()).includes("Select a tile"),
);
check("and still lists them", (await rows.count()) === 2);
await page.keyboard.press("Escape");
await page.locator(".replay-wall .picture").first().click();
await page.keyboard.press("k");
await panel.waitFor();
check(
	"a selected tile gives it a camera",
	(await page.locator(".bookmarks-here").textContent()).startsWith("Front door at"),
	await page.locator(".bookmarks-here").textContent(),
);
await page.keyboard.press("Enter");
await toast.filter({ hasText: "Bookmarked" }).waitFor();
// The toast of the bookmark before can still be up, so the save itself is waited for.
let bare = false;
for (let i = 0; i < 25 && !bare; i++) {
	bare = (await kept()).some((item) => item.note === "");
	if (!bare) await page.waitForTimeout(200);
}
check("and a bookmark needs no note", bare);
await button.click();
await rows.filter({ hasText: "Gate" }).locator(".bookmark-go").click();
await page.locator(".replay-picture").waitFor();
await page.waitForFunction(
	([v, was]) => Math.abs(document.querySelector(v)?.currentTime - was) < 3,
	[video, held],
	{ timeout: 20_000 },
);
check(
	"from the wall a bookmark opens its camera",
	(await page.locator(".replay-stamp").textContent()).startsWith("Gate"),
);

// Deleting takes two clicks on the same button.
await button.click();
const before = await rows.count();
const gate = rows.filter({ hasText: "Gate" });
await gate.locator('[aria-label^="Delete the bookmark"]').click();
check("one click only asks", (await rows.count()) === before);
await gate.locator('[aria-label^="Click again to delete"]').click();
await page.waitForFunction(
	(count) => document.querySelectorAll(".bookmarks-list .bookmark").length === count - 1,
	before,
);
check("the second deletes it", !(await kept()).some((item) => item.camera === "gate"));
await page.waitForFunction(() => document.querySelectorAll(".replay-bookmark").length === 0);
check("and its flag goes", true);
await page.keyboard.press("Escape");

// The panel has to fit a phone, where the bar wraps.
for (const [width, height] of [
	[390, 844],
	[844, 390],
]) {
	await page.setViewportSize({ width, height });
	await button.click();
	await panel.waitFor();
	const box = await panel.boundingBox();
	check(
		`the panel fits at ${width} × ${height}`,
		box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height,
		`${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)} × ${Math.round(box.height)}`,
	);
	await page.screenshot({ path: join(out, `bookmarks-${width}.png`) });
	await page.keyboard.press("Escape");
}

for (const item of await kept()) await send("DELETE", `/api/bookmarks/${item.id}`);
check("no browser errors", errors.length === 0, errors.join("; "));
await browser.close();

const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
