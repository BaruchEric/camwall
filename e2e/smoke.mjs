// Drives the demo stack in real Chrome and fails on anything a viewer would notice.
// Start it first: docker compose -f compose.yaml -f compose.demo.yaml up --build
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const base = process.env.CAMWALL_URL ?? "http://127.0.0.1:8090";
const out = process.env.CAMWALL_SHOTS ?? "test-results";
mkdirSync(out, { recursive: true });

const results = [];
function check(name, ok, detail = "") {
	results.push(ok);
	console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const liveTiles = (page) =>
	page.evaluate(
		() =>
			[...document.querySelectorAll(".tile video")].filter(
				(v) => v.readyState >= 2 && v.videoWidth > 0 && !v.paused,
			).length,
	);

async function waitLive(page, count, timeout = 45_000) {
	const end = Date.now() + timeout;
	let live = 0;
	while (Date.now() < end) {
		live = await liveTiles(page);
		if (live >= count) break;
		await page.waitForTimeout(500);
	}
	return live;
}

// The document can fit while an inner grid clips a video or its label after rotation.
async function checkRotation(page, view) {
	const original = page.viewportSize();
	for (const [width, height] of [
		[390, 844],
		[667, 375],
		[844, 390],
	]) {
		await page.setViewportSize({ width, height });
		await page.waitForTimeout(400);
		const fits = await page.evaluate(() => {
			const wall = document.querySelector(".wall");
			const grid = document.querySelector(".replay-grid") ?? wall;
			const frame = grid.getBoundingClientRect();
			const first = document.querySelector(".tile, .replay-picture").getBoundingClientRect();
			const videos = [...wall.querySelectorAll("video")];
			return (
				wall.scrollWidth <= wall.clientWidth + 1 &&
				grid.scrollWidth <= grid.clientWidth + 1 &&
				first.top >= frame.top - 1 &&
				first.bottom <= frame.bottom + 1 &&
				videos.length > 0 &&
				videos.every(
					(video) =>
						video.clientHeight > 0 &&
						video.clientHeight <= video.parentElement.clientHeight + 1 &&
						getComputedStyle(video).objectFit === "contain",
				) &&
				(!wall.querySelector(".replay") || wall.scrollHeight <= wall.clientHeight + 1)
			);
		});
		check(`${view} fits at ${width} × ${height}`, fits);
	}
	await page.setViewportSize(original);
}

/** The transform's scale on the one picture in full view. */
const zoomOf = (page, box) =>
	page.evaluate((selector) => {
		const { transform } = getComputedStyle(document.querySelector(`${selector} video`));
		return transform === "none" ? 1 : new DOMMatrix(transform).a;
	}, box);

/** Wheel in, drag around, and back out. None of it may count as a click or a double click. */
async function checkZoom(page, box, view) {
	const picture = await page.locator(box).boundingBox();
	const x = picture.x + picture.width / 2;
	const y = picture.y + picture.height / 2;
	const paused = () => page.evaluate((b) => document.querySelector(`${b} video`).paused, box);
	await page.mouse.move(x, y);
	await page.mouse.wheel(0, -400);
	await page.waitForTimeout(150);
	const scale = await zoomOf(page, box);
	check(`the wheel zooms ${view}`, scale > 1.5, `${scale.toFixed(2)}x`);
	const left = () =>
		page.evaluate((b) => document.querySelector(`${b} video`).getBoundingClientRect().left, box);
	const before = await left();
	const held = await paused();
	for (let i = 0; i < 2; i++) {
		await page.mouse.down();
		await page.mouse.move(x + 60, y + 20, { steps: 4 });
		await page.mouse.up();
		await page.mouse.move(x, y);
	}
	await page.waitForTimeout(150);
	check(
		`a drag moves around ${view}, and is not a click`,
		(await left()) > before + 50 &&
			(await paused()) === held &&
			(await page.locator(box).count()) === 1,
		`${Math.round((await left()) - before)} px`,
	);
	await page.screenshot({ path: join(out, `zoom-${view.replace(/ /g, "-")}.png`) });
	await page.keyboard.press("0");
	await page.waitForTimeout(150);
	check(`0 shows all of ${view} again`, (await zoomOf(page, box)) === 1);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({
	viewport: { width: 1600, height: 900 },
	colorScheme: "dark",
	acceptDownloads: true,
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => {
	if (message.type() === "error") errors.push(message.text());
});

await page.goto(base);
await page.waitForSelector(".tile");
const total = await page.locator(".tile").count();
const live = await waitLive(page, total);
check("every tile plays on All cameras", live === total, `${live} of ${total}`);
await page.waitForTimeout(2500);
await page.screenshot({ path: join(out, "wall.png") });

await page.locator(".rail-view", { hasText: "Warehouse" }).click();
await page.waitForTimeout(500);
const inGroup = await page.locator(".tile").count();
check("a group opens as its own wall", inGroup === 5, `${inGroup} tiles`);
await waitLive(page, inGroup);

await page.locator(".rail-view", { hasText: "Front of house" }).click();
await page.waitForSelector('.tile[data-tile="5"]');
const liveSaved = await waitLive(page, 6);
check("a saved view restores its layout", liveSaved === 6, `${liveSaved} live`);
await page.waitForTimeout(2000);
await page.screenshot({ path: join(out, "view.png") });
const big = await page.evaluate(() => {
	const video = document.querySelector('[data-tile="0"] video');
	return { w: video?.videoWidth ?? 0 };
});
check("the large tile gets the big stream", big.w >= 1000, `${big.w} px wide`);

await page.getByRole("button", { name: "Layout" }).click();
await page.waitForTimeout(200);
await page.screenshot({ path: join(out, "layouts.png") });
await page.getByRole("button", { name: "2 by 2" }).click();
await page.waitForTimeout(300);
check("a fixed layout pages through extra cameras", (await page.getByText("1 of 2").count()) === 1);
await page.keyboard.press("]");
await page.waitForTimeout(300);
check("the ] key turns the page", (await page.getByText("2 of 2").count()) === 1);
await page.keyboard.press("[");

const rail = page.locator(".rail-camera", { hasText: "Aisle 2" });
const target = page.locator('[data-tile="1"]');
await rail.hover();
await page.mouse.down();
const box = await target.boundingBox();
await page.mouse.move(box.x + 40, box.y + 40, { steps: 8 });
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
await page.mouse.up();
await page.waitForTimeout(400);
const dropped = await target.locator(".strip-name").textContent();
check("dragging a camera onto a tile places it", dropped === "Aisle 2", String(dropped));
check(
	"edits offer Save",
	(await page.getByRole("button", { name: "Save", exact: true }).count()) === 1,
);
await page.getByRole("button", { name: "Revert" }).click();

await page.locator(".rail-view", { hasText: "All cameras" }).click();
await page.waitForSelector('.tile[data-tile="11"]');
await waitLive(page, 12);
await page.locator('[data-tile="0"] .picture').dblclick();
await page.waitForTimeout(4000);
const full = await page.evaluate(() => {
	const video = document.querySelector(".tile video");
	return { tiles: document.querySelectorAll(".tile").length, w: video?.videoWidth ?? 0 };
});
check("full view shows one big stream", full.tiles === 1 && full.w >= 1000, JSON.stringify(full));
await page.screenshot({ path: join(out, "full.png") });
await checkRotation(page, "full live camera");
await checkZoom(page, ".tile .picture", "live");
await page.keyboard.press("Escape");
await page.waitForTimeout(300);

await page.keyboard.press("?");
await page.waitForTimeout(200);
check("? opens the shortcut list", await page.getByText("Keyboard shortcuts").first().isVisible());
await page.keyboard.press("Escape");
await page.waitForTimeout(200);

await page.getByRole("button", { name: "Settings" }).click();
await page.waitForTimeout(300);
await page.screenshot({ path: join(out, "settings.png") });
await page.getByRole("tab", { name: "Add cameras" }).click();
await page.waitForTimeout(200);
await page.screenshot({ path: join(out, "add.png") });
await page.keyboard.press("Escape");

// Right-click menus.
const panel = page.locator(".ctx-panel");
const item = (name) => page.locator(".ctx-item", { hasText: name });

const defaultKept = (selector) =>
	page.evaluate((target) => {
		const element = document.querySelector(target);
		const box = element.getBoundingClientRect();
		const event = new MouseEvent("contextmenu", {
			bubbles: true,
			cancelable: true,
			button: 2,
			clientX: box.left + 4,
			clientY: box.top + 4,
		});
		return element.dispatchEvent(event);
	}, selector);

await page.locator('[data-tile="5"] video').click({ button: "right" });
check("a right click on video opens the menu", await panel.first().isVisible());
await page.waitForTimeout(300);
await page.screenshot({ path: join(out, "menu-tile.png") });
check(
	"the menu is about that tile",
	(await page.locator(".ctx-head-name").textContent()) ===
		(await page.locator('[data-tile="5"] .strip-name').textContent()),
);
check(
	"the tile it is about is selected",
	await page.locator('[data-tile="5"].tile-selected').isVisible(),
);

await page.keyboard.press("Escape");
await page.locator('[data-tile="5"] .strip-name').click({ button: "right" });
await page.waitForTimeout(100);
check("a right click on a label opens the menu too", (await panel.count()) === 1);
check("it leaves no word selected", await page.evaluate(() => getSelection().isCollapsed));

await page.keyboard.press("ArrowDown");
await page.keyboard.press("ArrowDown");
check(
	"arrows move inside the menu and leave the wall alone",
	await page.locator('[data-tile="5"].tile-selected').isVisible(),
);
await page.keyboard.press("Escape");
await page.waitForTimeout(100);
check("Escape closes the menu", (await panel.count()) === 0);
check(
	"Escape leaves the tile selected",
	await page.locator('[data-tile="5"].tile-selected').isVisible(),
);

await page.keyboard.press("Shift+F10");
await page.waitForTimeout(100);
check("Shift+F10 opens the selected tile's menu", (await panel.count()) === 1);
const firstRow = await page.evaluate(() => document.activeElement?.textContent ?? "");
check("the keyboard lands on the first row", firstRow.includes("Open full view"), firstRow);
await page.keyboard.press("Enter");
await page.waitForTimeout(300);
check("Enter runs the row", (await page.locator(".tile").count()) === 1);
await page.locator(".tile video").click({ button: "right" });
check("full view has its own menu", await item("Back to the wall").isVisible());
await item("Back to the wall").click();
await page.waitForTimeout(300);

check("a text field keeps the browser's menu", await defaultKept(".rail-search input"));
await page.locator(".rail-search input").click({ button: "right" });
await page.waitForTimeout(100);
check("a text field opens no menu of ours", (await panel.count()) === 0);
await page.keyboard.press("Escape");
await page.locator('[data-tile="2"] video').click({ button: "right", modifiers: ["Shift"] });
await page.waitForTimeout(100);
check("Shift + right click stays with the browser", (await panel.count()) === 0);

await page.locator('[data-tile="3"] video').click({ button: "right" });
await item("Rename camera").click();
await page.locator(".ctx-field").fill("Renamed by smoke");
await page.keyboard.press("Enter");
await page.waitForTimeout(400);
check(
	"renaming in the menu renames the camera",
	(await page.locator('[data-tile="3"] .strip-name').textContent()) === "Renamed by smoke",
);
await page.locator('[data-tile="3"] video').click({ button: "right" });
await item("Rename camera").click();
await page.locator(".ctx-field").fill("Reception");
await page.keyboard.press("Enter");
await page.waitForTimeout(400);

await page.locator('[data-tile="1"] video').click({ button: "right" });
await item("Replace with").click();
await page.waitForTimeout(200);
await page.locator(".ctx-filter input").fill("fence");
await page.waitForTimeout(100);
await page.screenshot({ path: join(out, "menu-replace.png") });
check(
	"the camera list filters",
	(await page.locator(".ctx-panel").last().locator(".ctx-item").count()) === 1,
);
await page.keyboard.press("Escape");
await page.keyboard.press("Escape");
await page.keyboard.press("Escape");
await page.waitForTimeout(100);
check("Escape walks back out of a submenu", (await panel.count()) === 0);

await page.locator(".rail-camera", { hasText: "Gate" }).click({ button: "right" });
await page.waitForTimeout(300);
await page.locator(".ctx-cell").nth(0).hover();
await page.waitForTimeout(150);
check(
	"hovering the map lights the real tile",
	await page.locator('[data-tile="0"][data-routing]').isVisible(),
);
await page.screenshot({ path: join(out, "menu-rail.png") });
await page.locator(".ctx-cell").nth(0).click();
await page.waitForTimeout(400);
check(
	"pressing the map routes the camera",
	(await page.locator('[data-tile="0"] .strip-name').textContent()) === "Gate",
);
check("routing counts as an edit", await page.getByRole("button", { name: "Revert" }).isVisible());
await page.locator(".wall").click({ button: "right", position: { x: 4, y: 4 } });
await item("Revert changes").click();
await page.waitForTimeout(300);

await page.locator(".rail-view", { hasText: "Warehouse" }).click({ button: "right" });
await page.waitForTimeout(200);
await page.screenshot({ path: join(out, "menu-group.png") });
await page.keyboard.press("Escape");
await page.locator(".health").click({ button: "right" });
await page.waitForTimeout(200);
check("the health figures have a menu", await item("Reconnect everything").isVisible());
await page.keyboard.press("Escape");

await page.locator(".wall").click({ button: "right", position: { x: 4, y: 4 } });
await page.waitForTimeout(100);
await page.getByRole("menuitemradio", { name: "Seconds: 5" }).click();
await page.keyboard.press("Escape");
await page.keyboard.press("t");
await page.locator(".wall").click({ button: "right", position: { x: 4, y: 4 } });
await page.waitForTimeout(6000);
check(
	"the tour waits while a menu is open",
	(await page.locator(".title").textContent()) === "All cameras",
);
check(
	"a running tour leads the menu",
	(await panel.locator(".ctx-item").first().textContent())?.includes("Stop tour"),
);
await panel.locator(".ctx-item").first().click();
await page.waitForTimeout(100);

await page.getByRole("button", { name: "Settings" }).first().click();
await page.waitForTimeout(200);
await page
	.locator(".row-note")
	.first()
	.waitFor({ state: "attached" })
	.catch(() => undefined);
await page.getByRole("tab", { name: "Groups" }).click();
await page.waitForTimeout(100);
await page.locator(".row-note").first().click({ button: "right" });
await page.waitForTimeout(200);
await page.screenshot({ path: join(out, "menu-settings.png") });
check("a menu opens above a dialog", await item("Rename group").isVisible());
await page.keyboard.press("Escape");
await page.waitForTimeout(100);
check(
	"Escape there closes the menu and not the dialog",
	(await panel.count()) === 0 && (await page.locator("dialog[open]").count()) === 1,
);
await page.getByRole("tab", { name: "Add cameras" }).click();
await page.route("**/api/discover", (route) =>
	route.fulfill({
		json: {
			cameras: [1, 2, 3].map((n) => ({
				name: `Channel ${n}`,
				main: `rtsp://192.0.2.10/${n}`,
				sub: null,
				width: null,
				height: null,
			})),
		},
	}),
);
await page.locator(".form-grid input").first().fill("192.0.2.10");
await page.getByRole("button", { name: "Find cameras" }).click();
await page.locator(".found-list label", { hasText: "Channel 2" }).click({ button: "right" });
await page.locator(".ctx-item", { hasText: "Tick only this one" }).click();
await page.waitForTimeout(100);
check(
	"a found channel's menu sets the ticks",
	(await page.getByRole("button", { name: "Add 1 camera" }).count()) === 1,
);
await page.keyboard.press("Escape");
await page.waitForTimeout(100);

await page.locator(".wall").click({ button: "right", position: { x: 4, y: 4 } });
await item("Layout").hover();
await page.waitForTimeout(400);
await page.screenshot({ path: join(out, "menu-layout.png") });
await page.keyboard.press("Escape");
await page.keyboard.press("Escape");
await page.waitForTimeout(100);
await page.locator('[data-tile="4"] video').click({ button: "right" });
await item("Pop out picture").click();
await page.waitForFunction(() => document.pictureInPictureElement !== null);
await page.evaluate(() => {
	Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
	document.dispatchEvent(new Event("visibilitychange"));
});
await page.waitForTimeout(1500);
const hidden = await page.evaluate(() => ({
	popped: document.querySelector('[data-tile="4"]').dataset.state,
	others: document.querySelectorAll('.tile[data-state="live"]').length,
}));
check(
	"a popped out picture keeps playing in a hidden tab",
	hidden.popped === "live" && hidden.others === 1,
	JSON.stringify(hidden),
);
await page.evaluate(async () => {
	await document.exitPictureInPicture();
	delete document.hidden;
	document.dispatchEvent(new Event("visibilitychange"));
});
await page.waitForTimeout(300);

const lostContext = await browser.newContext({
	viewport: { width: 1280, height: 800 },
	colorScheme: "light",
	permissions: ["clipboard-read", "clipboard-write"],
});
await lostContext.routeWebSocket(/\/ws\/gate\//, (socket) => socket.close());
const flaky = await lostContext.newPage();
await flaky.goto(`${base}/?view=group:yard`);
await flaky.waitForSelector(".tile");
await waitLive(flaky, 2);
await flaky.waitForSelector('[data-state="retrying"]', { timeout: 15_000 });
await flaky.locator('[data-tile="0"] .picture').click({ button: "right" });
const lead = await flaky.locator(".ctx-item").first().textContent();
check("a lost camera's menu leads with reconnecting", lead?.includes("Reconnect now"), lead);
await flaky.waitForTimeout(200);
await flaky.screenshot({ path: join(out, "menu-lost.png") });
await flaky.keyboard.press("Escape");
await flaky.locator(".health").click({ button: "right" });
await flaky.waitForTimeout(200);
await flaky.screenshot({ path: join(out, "menu-health.png") });
check(
	"the health menu names what is lost",
	await flaky.locator(".ctx-item", { hasText: "Gate" }).isVisible(),
);
await flaky.keyboard.press("Escape");
await flaky.locator('[data-tile="1"] video').click({ button: "right" });
await flaky.locator(".ctx-item", { hasText: "Copy snapshot" }).click();
await flaky.locator(".toast", { hasText: "Snapshot copied" }).waitFor({ timeout: 3000 });
check("copying a snapshot says so", true);
await lostContext.close();

const phone = await browser.newContext({
	viewport: { width: 390, height: 844 },
	deviceScaleFactor: 3,
	hasTouch: true,
	isMobile: true,
	colorScheme: "dark",
});
const mobile = await phone.newPage();
await mobile.goto(base);
await mobile.waitForSelector(".tile");
await waitLive(mobile, 4);
await mobile.waitForTimeout(2500);
await mobile.screenshot({ path: join(out, "phone.png") });
await mobile.setViewportSize({ width: 390, height: 420 });
await mobile.waitForTimeout(1500);
const playing = await liveTiles(mobile);
const tiles = await mobile.locator(".tile").count();
check(
	"the phone plays only what is on screen",
	playing >= 2 && playing < tiles,
	`${playing} of ${tiles}`,
);
const held = await mobile.locator('[data-tile="0"] .picture').boundingBox();
const touch = await phone.newCDPSession(mobile);
const point = { x: held.x + held.width / 2, y: held.y + held.height / 2 };
await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
// A long hold. The lift lands on the sheet's backdrop as a click, and must not close it.
await mobile.waitForTimeout(1300);
await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await mobile.waitForTimeout(300);
check("holding a finger opens the sheet", (await mobile.locator(".ctx-sheet").count()) === 1);
await mobile.screenshot({ path: join(out, "menu-phone.png") });
await mobile.locator(".ctx-item", { hasText: "Move to group" }).tap();
await mobile.waitForTimeout(200);
check("a sheet drills in", await mobile.locator(".ctx-back").isVisible());
await mobile.screenshot({ path: join(out, "menu-phone-sub.png") });
await mobile.locator(".ctx-back").tap();
await mobile.waitForTimeout(200);
await mobile.mouse.click(195, 20);
await mobile.waitForTimeout(200);
check("tapping the scrim closes the sheet", (await mobile.locator(".ctx-sheet").count()) === 0);

const hold = async (selector, ms, moveTo) => {
	const box = await mobile.locator(selector).boundingBox();
	const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
	await mobile.waitForTimeout(ms);
	if (moveTo) {
		for (const part of [0.2, 0.4, 0.6, 0.8, 1]) {
			const x = start.x + (moveTo.x - start.x) * part;
			const y = start.y + (moveTo.y - start.y) * part;
			await touch.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x, y }],
			});
			await mobile.waitForTimeout(100);
		}
	}
	await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await mobile.waitForTimeout(300);
};
await hold('[data-tile="0"] .strip-name', 700);
check(
	"holding a tile's label and letting go opens the sheet",
	(await mobile.locator(".ctx-sheet").count()) === 1,
);
await mobile.waitForTimeout(300);
await mobile.mouse.click(195, 20);
await mobile.waitForTimeout(200);
const names = () => mobile.locator(".strip-name").allTextContents();
const before = await names();
const other = await mobile.locator('[data-tile="1"]').boundingBox();
await hold('[data-tile="0"] .strip-name', 400, {
	x: other.x + other.width / 2,
	y: other.y + other.height / 2,
});
const after = await names();
check(
	"a finger drag still moves a tile",
	after[0] === before[1] &&
		after[1] === before[0] &&
		(await mobile.locator(".ctx-sheet").count()) === 0,
	`${after[0]}, ${after[1]}`,
);

const overflow = await mobile.evaluate(
	() => document.documentElement.scrollWidth > window.innerWidth,
);
check("the phone layout has no sideways scroll", !overflow);

// Playback, from the demo stack's stand-in recorder. Side door records ten minutes an hour.
{
	const replay = await context.newPage();
	replay.on("pageerror", (error) => errors.push(error.message));
	const playhead = () =>
		replay.evaluate(() => document.querySelector(".replay-picture video").currentTime);
	const replayNote = () =>
		replay.locator(".replay-picture .picture-note").textContent({ timeout: 500 });
	const speed = async (text) => {
		await replay.locator('.replay-bar [aria-label^="Playback speed"]').click();
		await replay.locator(".replay-rates .chip", { hasText: text }).click();
	};
	async function waitPlayhead(test, timeout) {
		const end = Date.now() + timeout;
		while (Date.now() < end) {
			if (test(await playhead())) return true;
			await replay.waitForTimeout(250);
		}
		return false;
	}
	const seconds = (text) => {
		const [h, m, s] = (text.match(/(\d\d):(\d\d):(\d\d)/)?.slice(1) ?? []).map(Number);
		return h * 3600 + m * 60 + s;
	};
	const wallTimes = () =>
		replay.evaluate(() =>
			[...document.querySelectorAll(".replay-wall video")]
				.filter((v) => v.readyState >= 2 && !v.paused)
				.map((v) => v.currentTime),
		);

	// A group plays back as a wall, every tile on the recorder's one clock.
	await replay.goto(`${base}/?view=group:entrances`);
	await replay.waitForSelector(".tile");
	await replay.keyboard.press("p");
	await replay.waitForSelector(".replay-wall");
	let times = [];
	for (const end = Date.now() + 20_000; Date.now() < end; ) {
		times = await wallTimes();
		if (times.length >= 3) break;
		await replay.waitForTimeout(250);
	}
	check("P plays back the whole group", times.length >= 3, `${times.length} of 4 playing`);
	await replay.waitForTimeout(2000);
	times = await wallTimes();
	const spread = Math.max(...times) - Math.min(...times);
	check(
		"its tiles play in step",
		times.length >= 3 && spread < 0.5,
		`${spread.toFixed(2)} s apart`,
	);
	check("the address says the wall", new URL(replay.url()).searchParams.get("replay") === "");
	check(
		"the view's tools stay and the tour goes",
		(await replay.locator('.topbar [aria-label="Layout"]').count()) === 1 &&
			(await replay.locator('.topbar [aria-label="Tour"]').count()) === 0,
	);
	await replay.screenshot({ path: join(out, "replay-wall.png") });

	const lobby = replay.locator(".replay-tile", { hasText: "Lobby" });
	const lobbyBox = await lobby.boundingBox();
	await replay.mouse.click(lobbyBox.x + 80, lobbyBox.y + 60, { button: "right" });
	await replay.waitForSelector(".ctx-panel");
	const tileMenu = await replay.locator(".ctx").textContent();
	check(
		"a tile's menu is about its camera",
		tileMenu.startsWith("Lobby") && tileMenu.includes("Open full view"),
		tileMenu.slice(0, 40),
	);
	await replay.keyboard.press("Escape");
	await replay.waitForTimeout(200);

	const wallClock = await replay.locator(".replay-clock").textContent();
	await lobby.locator(".picture").dblclick();
	await replay.waitForSelector(".replay-picture video");
	await waitPlayhead((time) => time > 0, 15_000);
	const opened = await replay.locator(".replay-stamp").textContent();
	check(
		"a double click opens one camera at the same moment",
		opened.startsWith("Lobby") && Math.abs(seconds(opened) - seconds(wallClock)) < 8,
		`${wallClock} / ${opened}`,
	);
	await replay.keyboard.press("Escape");
	await replay.waitForSelector(".replay-wall");
	check(
		"Esc goes back to the playback wall",
		(await replay.locator(".replay-picture").count()) === 0,
	);
	await replay.keyboard.press("Escape");
	await replay.waitForTimeout(300);
	check("Esc again goes back to live", (await replay.locator(".replay").count()) === 0);

	// On a phone only the tiles on screen play. A scroll brings new ones in at the same moment, on
	// the same connection, and the tiles still on screen keep playing without a restart.
	{
		const phone = await browser.newContext({
			viewport: { width: 390, height: 780 },
			isMobile: true,
			hasTouch: true,
		});
		const page = await phone.newPage();
		page.on("pageerror", (error) => errors.push(error.message));
		const playingNow = () =>
			page.evaluate(() => {
				window.__sources ??= new Map();
				const found = {};
				for (const tile of document.querySelectorAll(".replay-tile")) {
					const video = tile.querySelector("video");
					if (!video || video.readyState < 2 || video.paused) continue;
					const name = tile.querySelector(".strip-name").textContent;
					const source = video.srcObject ?? video.src;
					const same = window.__sources.get(name) === source;
					window.__sources.set(name, source);
					found[name] = { time: video.currentTime, same };
				}
				return found;
			});
		await page.goto(`${base}/?view=all&replay=`);
		await page.waitForSelector(".replay-wall");
		let before = {};
		for (const end = Date.now() + 20_000; Date.now() < end; ) {
			before = await playingNow();
			if (Object.keys(before).length >= 4) break;
			await page.waitForTimeout(300);
		}
		await page.locator(".replay-grid").evaluate((grid) => grid.scrollBy(0, 200));
		let after = {};
		for (const end = Date.now() + 15_000; Date.now() < end; ) {
			await page.waitForTimeout(500);
			after = await playingNow();
			if (Object.keys(after).some((name) => !(name in before))) break;
		}
		const added = Object.keys(after).filter((name) => !(name in before));
		const kept = Object.keys(after).filter((name) => name in before);
		check("a phone scroll brings new tiles in", added.length > 0, added.join(", "));
		check(
			"and the tiles still on screen keep playing, unrestarted",
			kept.length > 0 &&
				kept.every((name) => after[name].same && after[name].time > before[name].time),
			kept.map((name) => `${name} ${after[name].same ? "same" : "new"}`).join(", "),
		);
		await phone.close();
	}

	// One camera, from a link with no moment: it opens just before its newest footage.
	await replay.goto(`${base}/?view=all&replay=side-door`);
	await replay.waitForSelector(".replay-picture video");
	const started = await waitPlayhead((time) => time > 0, 15_000);
	const first = await playhead();
	check("a link opens one camera's recordings", started, `at ${first.toFixed(1)} s`);
	check("playback moves", await waitPlayhead((time) => time > first + 1, 6_000));
	await replay.keyboard.press(" ");
	await replay.waitForTimeout(600);
	const held = await playhead();
	await replay.waitForTimeout(1200);
	check("Space pauses", (await playhead()) === held);
	await replay.keyboard.press(" ");

	await speed("8x");
	const noted = await waitPlayhead(() => false, 12_000).then(() => replayNote().catch(() => ""));
	check("the replay stops at the end of the footage", noted.includes("No more footage"), noted);
	await replay.waitForTimeout(1500);
	const stayed = await replayNote().catch(() => "");
	check("the end message stays up", stayed.includes("No more footage"), stayed);

	const bar = await replay.locator(".replay-timeline").boundingBox();
	await replay.mouse.click(bar.x + bar.width * 0.0063, bar.y + 12);
	check(
		"playback crosses a gap in the footage",
		await waitPlayhead((time) => time >= 3600 && time < 7200, 25_000),
	);
	await speed("1x");

	await checkZoom(replay, ".replay-picture", "playback");

	await replay.keyboard.press("]");
	await replay.waitForTimeout(2500);
	const stamp = await replay.locator(".replay-stamp").textContent();
	check(
		"the next camera keeps the moment",
		stamp.startsWith("Lobby") && stamp.includes("01:0"),
		stamp,
	);
	check(
		"and keeps the speed",
		(await replay.evaluate(() => document.querySelector(".replay-picture video").playbackRate)) ===
			1,
	);
	await replay.screenshot({ path: join(out, "replay.png") });

	await checkRotation(replay, "single-camera playback");
	await replay.keyboard.press("p");
	await replay.waitForTimeout(300);
	check("P goes back to live", (await replay.locator(".replay").count()) === 0);

	// The top bar switch, the camera list and links all lead into playback.
	await replay.locator('.mode[data-mode="replay"]').click();
	await replay.waitForSelector(".replay-wall");
	await replay.waitForSelector(".replay-tile");
	await checkRotation(replay, "playback wall");
	check(
		"the Playback switch opens the wall's playback",
		new URL(replay.url()).searchParams.has("replay"),
	);
	await replay.locator(".rail-camera", { hasText: "Gate" }).click();
	await replay.waitForSelector(".replay-picture");
	check(
		"the camera list picks what plays",
		(await replay.locator(".title").textContent()) === "Gate",
	);
	const picture = await replay.locator(".replay-picture").boundingBox();
	await replay.mouse.click(picture.x + 200, picture.y + 200, { button: "right" });
	await replay.waitForSelector(".ctx-panel");
	const menuText = await replay.locator(".ctx").textContent();
	check(
		"right click on footage gives the playback menu",
		menuText.includes("Leave playback") && !menuText.includes("Layout"),
	);
	await replay.keyboard.press("Escape");
	await replay.locator(".rail-view", { hasText: "Yard" }).click();
	await replay.waitForSelector(".replay-wall");
	check(
		"another view keeps playing back, as a wall",
		(await replay.locator(".title").textContent()) === "Yard",
	);
	await replay.locator('.mode[data-mode="live"]').click();
	await replay.waitForSelector(".tile");

	// The stand-in recorder holds the last few days, so yesterday is always there.
	const yesterday = new Date(Date.now() - 86_400_000);
	const pad = (n) => String(n).padStart(2, "0");
	const stampDay = `${yesterday.getFullYear()}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}`;
	await replay.goto(`${base}/?view=all&replay=gate&at=${stampDay}T10:05:00`);
	await replay.waitForSelector(".replay-picture");
	// A recorder starts on the key frame before the moment asked for, up to a second early.
	await replay
		.waitForFunction(
			() => document.querySelector(".replay-stamp")?.textContent.includes("10:05"),
			undefined,
			{ timeout: 5000 },
		)
		.catch(() => undefined);
	const linkedStamp = await replay.locator(".replay-stamp").textContent();
	check(
		"a link opens one camera at its moment",
		linkedStamp.includes("Gate") && linkedStamp.includes("10:05"),
		linkedStamp,
	);

	// A clip: both ends marked, saved as a file that is named and timed after the footage.
	await waitPlayhead((time) => time > 10 * 3600 + 5 * 60, 15_000);
	await replay.keyboard.press("i");
	await replay.waitForSelector(".clip-bar");
	const half = await replay.locator(".clip-bar").textContent();
	check("one mark asks for the other", half.includes("Mark the end"), half);
	await replay.keyboard.press("ArrowRight");
	await replay.waitForTimeout(1500);
	await replay.keyboard.press("o");
	await replay.waitForTimeout(200);
	await replay.screenshot({ path: join(out, "clip.png") });
	const asked = await replay.locator(".clip-text").textContent();
	const wanted = Number(asked.match(/, (\d+) s/)?.[1]);
	const [download] = await Promise.all([
		replay.waitForEvent("download", { timeout: 30_000 }),
		replay.locator(".clip-bar .button-primary").click(),
	]);
	const clipPath = join(out, "clip.mp4");
	await download.saveAs(clipPath);
	check(
		"a clip is named after the camera and the moment",
		download.suggestedFilename().startsWith(`Gate_${stampDay}_10-05-`),
		download.suggestedFilename(),
	);
	const clipInfo = await replay.evaluate(async (data) => {
		const video = document.createElement("video");
		const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
		video.src = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
		await new Promise((resolve, reject) => {
			video.onloadeddata = resolve;
			video.onerror = () => reject(new Error(video.error?.message));
		});
		return { seconds: video.duration, width: video.videoWidth };
	}, readFileSync(clipPath).toString("base64"));
	check(
		"it plays, in HD, for as long as was marked",
		clipInfo.width === 1280 && clipInfo.seconds >= wanted - 1 && clipInfo.seconds < wanted + 4,
		`${clipInfo.seconds.toFixed(1)} s for ${wanted} s`,
	);
	const [still] = await Promise.all([replay.waitForEvent("download"), replay.keyboard.press("s")]);
	check(
		"a snapshot of footage carries the footage's time",
		still.suggestedFilename().startsWith(`Gate_${stampDay}_10-05-`),
		still.suggestedFilename(),
	);
	await replay.locator(".clip-bar .button-quiet").click();
	check("Clear puts the clip bar away", (await replay.locator(".clip-bar").count()) === 0);

	// The clock on screen trails the picture, by over a second of footage at 8x. A mark must not.
	await speed("8x");
	await replay.waitForTimeout(1000);
	const marks = await replay.evaluate(async () => {
		const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		const two = (n) => String(Math.floor(n)).padStart(2, "0");
		const found = [];
		for (let i = 0; i < 8; i++) {
			const at = document.querySelector(".replay-picture video").currentTime;
			document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
			await wait(130);
			const shown = document.querySelector(".clip-text").textContent.match(/\d\d:\d\d:\d\d/)?.[0];
			found.push([`${two(at / 3600)}:${two((at / 60) % 60)}:${two(at % 60)}`, shown]);
		}
		return found;
	});
	check(
		"a mark at 8x is the moment on the picture",
		marks.every(([picture, mark]) => picture === mark),
		marks.map((pair) => pair.join(" marked ")).join(", "),
	);
	await replay.locator(".clip-bar .button-quiet").click();

	await replay.goto(`${base}/?view=group:yard&replay=&at=${stampDay}T10:05:00`);
	await replay.waitForSelector(".replay-wall");
	await replay.waitForTimeout(1500);
	const linkedClock = await replay.locator(".replay-clock").textContent();
	check("a link opens a wall at its moment", linkedClock.includes("10:05"), linkedClock);
	await replay.locator('.mode[data-mode="live"]').click();
	await replay.waitForSelector(".tile");

	await replay.locator('[aria-label="Settings"]').click();
	await replay.locator(".dialog button", { hasText: "Recorders" }).click();
	const linked = await replay.locator(".recorder-row").textContent();
	check("Settings lists the recorder", linked.includes("12 cameras linked"), linked);
	await replay.close();
}

const light = await browser.newContext({
	viewport: { width: 1280, height: 800 },
	colorScheme: "light",
});
const day = await light.newPage();
await day.goto(`${base}/?view=group:yard`);
await day.waitForSelector(".tile");
await waitLive(day, 3);
await day.waitForTimeout(1500);
await day.screenshot({ path: join(out, "light.png") });

check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
