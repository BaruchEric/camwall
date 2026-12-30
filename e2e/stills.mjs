// Looks for a moment through stills on the demo stack, down to playing it.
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

const title = () => page.locator(".stills-title").textContent();
const all = () => page.waitForSelector('.stills[aria-busy="false"]', { timeout: 20_000 });
const pictures = () => page.locator(".still img").count();
const stamp = async () => (await page.locator(".replay-stamp time").textContent()).slice(-8);
const playing = () => page.evaluate(() => !document.querySelector(".replay-picture video").paused);
/** How far apart the lightest and darkest parts of the dullest still are. A blank one has none. */
const contrast = () =>
	page.evaluate(async () => {
		const images = [...document.querySelectorAll(".still img")];
		await Promise.all(images.map((image) => image.decode()));
		const canvas = document.createElement("canvas");
		canvas.width = 32;
		canvas.height = 18;
		const context = canvas.getContext("2d");
		const spread = (image) => {
			context.clearRect(0, 0, 32, 18);
			context.drawImage(image, 0, 0, 32, 18);
			const { data } = context.getImageData(0, 0, 32, 18);
			const levels = [];
			for (let i = 0; i < data.length; i += 4) levels.push(data[i] + data[i + 1] + data[i + 2]);
			return Math.max(...levels) - Math.min(...levels);
		};
		return Math.min(...images.map(spread));
	});

await page.goto(`${base}/?view=all&replay=gate&at=${day}T10:05:00`);
await page.waitForFunction(() => document.querySelector(".replay-picture video")?.currentTime > 1);
await page.keyboard.press("t");
await all();
check("T shows a day of stills", (await pictures()) === 24, await title());
check("every still is a real picture", (await contrast()) > 100, String(await contrast()));
check("the picture behind them stops", !(await playing()));
check(
	"the still at the playhead is marked",
	(await page.locator(".still[data-here] time").textContent()).startsWith("10:00"),
);
await page.screenshot({ path: join(out, "stills.png") });

// A recording loses about its first second as each hour begins, so the still is from 14:00:01.
await page.locator('[aria-label^="Look closer from 14:00:0"]').click();
await all();
check("picking one looks closer", (await title()).includes("14:00 to 15:00"), await title());
await page.locator(".still button.still-picture").nth(3).click();
await all();
check("and closer again", (await title()).includes("14:07:30 to 14:10:00"), await title());
await page.locator(".stills-head .button", { hasText: "Wider" }).click();
await page.waitForTimeout(50);
check("Wider goes back at once", (await pictures()) === 24 && (await title()).includes("15:00,"));
await page.locator(".still button.still-picture").nth(3).click();
await all();
await page.locator(".still button.still-picture").nth(8).click();
await page.waitForSelector(".replay-picture:visible");
await page.waitForTimeout(1500);
const landed = await stamp();
check("picking the last one plays from there", /^14:08:(1|2)\d$/.test(landed), landed);
check("and it runs", await playing());

await page.keyboard.press("t");
await all();
await page.keyboard.press("Escape");
await page.waitForTimeout(400);
check("Esc closes the stills, not the camera", await page.locator(".replay-picture").isVisible());
check("and the picture goes on", await playing());

await page.keyboard.press("Space");
await page.waitForTimeout(300);
await page.keyboard.press("t");
await all();
await page.keyboard.press("]");
await page.waitForFunction(
	() => !document.querySelector(".stills-title").textContent.includes("Gate"),
);
await all();
check("another camera keeps the stretch", (await pictures()) > 0, await title());
await page.waitForTimeout(1000);
check("and stays still behind them", !(await playing()));
const request = page.waitForRequest((sent) => sent.url().endsWith("/api/replay/stills"));
await page.locator('.replay-bar [aria-label="Previous day"]').click();
const asked = (await request).postDataJSON();
await all();
await page.waitForTimeout(1000);
check(
	"another day keeps it too",
	asked.day < day && asked.from === 0 && (await pictures()) > 0 && !(await playing()),
	`${asked.day}, ${await title()}`,
);
await page.locator('.replay-bar [aria-label="Play"]').click();
await page.waitForTimeout(600);
check("Play goes back to the picture", (await page.locator(".stills").count()) === 0);
check("which plays", await playing());

await page.keyboard.press("Escape");
await page.waitForSelector(".replay-wall");
check(
	"a wall has no stills of its own",
	(await page.locator('[aria-label="Look through stills"]').count()) === 0,
);
await page.locator(".replay-tile .picture").nth(1).click();
await page.locator('[aria-label="Look through stills"]').click();
await all();
// The Yard camera, channel 2, records the first ten minutes of each hour.
check("the selected tile's camera opens on them", (await pictures()) === 24, await title());
await page.locator(".still button.still-picture").nth(5).click();
await all();
const gaps = await page.locator(".still-empty", { hasText: "Nothing recorded" }).count();
check("a stretch with gaps says where", gaps === 20 && (await pictures()) === 4, `${gaps} empty`);

for (const [width, height] of [
	[1280, 800],
	[390, 844],
	[844, 390],
]) {
	await page.setViewportSize({ width, height });
	await page.waitForTimeout(400);
	const fits = await page.evaluate(() => {
		const grid = document.querySelector(".stills-grid");
		const replay = document.querySelector(".replay");
		return (
			document.documentElement.scrollWidth <= window.innerWidth &&
			grid.scrollWidth <= grid.clientWidth &&
			grid.clientHeight >= 100 &&
			replay.scrollHeight <= replay.clientHeight + 1 &&
			[...grid.children].every((still) => {
				const bottom = still.lastElementChild.getBoundingClientRect().bottom;
				return bottom <= still.getBoundingClientRect().bottom + 1;
			})
		);
	});
	const height0 = await page.evaluate(() => document.querySelector(".stills-grid").clientHeight);
	check(`stills fit at ${width} × ${height}`, fits, `${height0} px of pictures`);
	await page.screenshot({ path: join(out, `stills-${width}.png`) });
}

check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
