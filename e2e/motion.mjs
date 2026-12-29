// Finds when something moved on the demo stack, in the whole picture and in a box drawn on it.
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

const text = () => page.locator(".movement-text").textContent();
const searched = () =>
	page.waitForSelector('.movement-bar[aria-busy="false"]', { timeout: 30_000 });
const times = () => page.locator(".movement-list button").allTextContents();
const stamp = async () => (await page.locator(".replay-stamp time").textContent()).slice(-8);
const playing = () => page.evaluate(() => !document.querySelector(".replay-picture video").paused);
/** Drags a box between two points, given as fractions of the picture. */
const drag = async (from, to) => {
	const box = await page.locator(".movement-layer").boundingBox();
	const at = ([x, y]) => [box.x + box.width * x, box.y + box.height * y];
	await page.mouse.move(...at(from));
	await page.mouse.down();
	await page.mouse.move(...at(to), { steps: 5 });
	await page.mouse.up();
};
const open = async (camera, at) => {
	await page.goto(`${base}/?view=all&replay=${camera}&at=${day}T${at}`);
	await page.waitForFunction(
		() => document.querySelector(".replay-picture video")?.currentTime > 1,
	);
};

// The Fence line camera, channel 12, is still but for a white box in its lower right, which
// jumps about for 20 seconds from minute 5, 15, 25 and so on.
await open("fence-line", "10:20:00");
await page.locator(".replay-bar .chip", { hasText: "1 h" }).click();
await page.keyboard.press("m");
await searched();
check(
	"M searches the hour on the timeline",
	(await text()).includes("09:50 to 10:50"),
	await text(),
);
const all = await times();
check(
	"and lists each time something moved",
	all.length === 6 &&
		all.every((time, i) => time.startsWith(`${i < 1 ? "09" : "10"}:${pad((55 + i * 10) % 60)}:00`)),
	all.join(", "),
);
check(
	"the controls stay on one row",
	(await page.locator(".replay-bar").evaluate((bar) => bar.clientHeight)) < 50,
);
check("the timeline marks them", (await page.locator(".replay-move").count()) === 6);
check("the picture goes on under the search", await playing());

await page.keyboard.press("n");
await page.waitForTimeout(1500);
const landed = await stamp();
check("N plays from just before the next one", /^10:2(4:5[6-9]|5:0[0-2])$/.test(landed), landed);
await page.waitForFunction(
	() => document.querySelector(".replay-stamp time").textContent.slice(-8) >= "10:25:03",
	null,
	{ timeout: 12_000 },
);
check("what moved is marked on the picture", (await page.locator(".movement-cell").count()) > 2);
await page.screenshot({ path: join(out, "movement.png") });
await page.keyboard.press("Shift+N");
await page.waitForTimeout(1200);
check("Shift+N goes back one", (await stamp()).startsWith("10:1"), await stamp());

let requests = 0;
page.on("request", (sent) => {
	if (sent.url().endsWith("/api/replay/motion")) requests++;
});
await drag([0.05, 0.05], [0.4, 0.4]);
check(
	"a box where nothing moves finds nothing",
	(await text()).includes("nothing moved"),
	await text(),
);
check("and leaves the timeline clear", (await page.locator(".replay-move").count()) === 0);
await drag([0.95, 0.9], [0.6, 0.6]);
check("a box around it finds them again", (await times()).length === 6, await text());
check("without reading the footage again", requests === 0);
await page.screenshot({ path: join(out, "movement-box.png") });

await page.locator(".movement-list button").nth(4).click();
await page.waitForTimeout(1500);
check("picking a time plays it", (await stamp()).startsWith("10:3"), await stamp());
check("and it runs", await playing());
await page.keyboard.press("Space");
await page.waitForTimeout(300);
check("Space then pauses", !(await playing()));
await page.keyboard.press("Space");
await page.waitForTimeout(300);
await page.locator(".movement-layer").click();
await page.waitForTimeout(300);
check("a click on the picture still pauses", !(await playing()));
await page.keyboard.press("n");
await page.waitForTimeout(1500);
check(
	"the next one plays again",
	(await playing()) && (await stamp()).startsWith("10:4"),
	await stamp(),
);

await page.locator(".replay-bar .chip", { hasText: "24 h" }).click();
await page.waitForTimeout(100);
check("a longer timeline searches again", (await text()).includes("00:00 to 24:00"), await text());
await searched();
check("a whole day has them all", (await times()).length === 144, await text());

await page.keyboard.press("t");
await page.waitForSelector(".stills");
check("stills take over from the search", (await page.locator(".movement-bar").count()) === 0);
await page.keyboard.press("m");
await page.waitForSelector(".movement-bar");
check(
	"and the search from the stills",
	(await page.locator(".stills").count()) === 0 &&
		(await page.locator(".replay-picture").isVisible()),
);
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
check(
	"Esc closes the search, not the camera",
	(await page.locator(".movement-bar").count()) === 0 &&
		(await page.locator(".replay-picture").isVisible()),
);

await open("gate", "10:20:00");
await page.locator(".replay-bar .chip", { hasText: "1 h" }).click();
await page.locator('.replay-bar [aria-label="Find movement"]').click();
await searched();
check(
	"a picture that never rests says to draw a box",
	(await page.locator(".movement-hint").textContent()).includes("hardly ever stops"),
);

await page.keyboard.press("Escape");
await page.keyboard.press("Escape");
await page.waitForSelector(".replay-wall");
check(
	"a wall has no search of its own",
	(await page.locator('[aria-label="Find movement"]').count()) === 0,
);
await page.locator(".replay-tile .picture").nth(11).click();
await page.keyboard.press("m");
await page.waitForSelector(".movement-bar");
await searched();
check("the selected tile's camera opens on one", (await times()).length === 144, await text());

for (const [width, height] of [
	[1280, 800],
	[820, 1180],
	[390, 844],
	[844, 390],
]) {
	await page.setViewportSize({ width, height });
	await page.waitForTimeout(500);
	const { fits, picture } = await page.evaluate(() => {
		const replay = document.querySelector(".replay");
		const layer = document.querySelector(".movement-layer").getBoundingClientRect();
		const box = document.querySelector(".replay-picture").getBoundingClientRect();
		const inside =
			layer.left >= box.left - 1 && layer.right <= box.right + 1 && layer.bottom <= box.bottom + 1;
		return {
			picture: Math.round(layer.height),
			fits:
				document.documentElement.scrollWidth <= window.innerWidth &&
				replay.scrollHeight <= replay.clientHeight + 1 &&
				inside,
		};
	});
	check(
		`the search fits at ${width} × ${height}`,
		fits && picture >= 100,
		`${picture} px of picture`,
	);
	await page.screenshot({ path: join(out, `movement-${width}.png`) });
}

check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
