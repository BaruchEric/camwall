// Plays a wall through a link that carries less than half of it, on the demo stack. Some tiles
// wait so the rest play smoothly, the selected one always plays, and they all come back once
// the link carries them.
//   CAMWALL_BROWSER=webkit runs it in Safari's engine instead of Chrome.
import { mkdirSync } from "node:fs";
import { connect, createServer } from "node:net";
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

/** A link in front of the demo that lets `kb` KB a second through each connection. */
async function linkOf(kb) {
	const link = { perTick: kb * 10, through: 0, server: null, url: "" };
	link.server = createServer((viewer) => {
		const target = new URL(base);
		const server = connect(Number(target.port), target.hostname);
		viewer.pipe(server);
		const waiting = [];
		server.on("data", (chunk) => waiting.push(chunk));
		const timer = setInterval(() => {
			let room = link.perTick;
			while (room > 0 && waiting.length > 0) {
				const chunk = waiting[0];
				const part = chunk.subarray(0, room);
				viewer.write(part);
				link.through += part.length;
				if (chunk.length > room) waiting[0] = chunk.subarray(room);
				else waiting.shift();
				room -= chunk.length;
			}
		}, 10);
		const close = () => {
			clearInterval(timer);
			viewer.destroy();
			server.destroy();
		};
		for (const socket of [viewer, server]) socket.on("close", close).on("error", close);
	});
	await new Promise((resolve) => link.server.listen(0, "127.0.0.1", resolve));
	link.url = `http://127.0.0.1:${link.server.address().port}`;
	return link;
}

const pad = (n) => String(n).padStart(2, "0");
const yesterday = new Date(Date.now() - 86_400_000);
const day = `${yesterday.getFullYear()}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}`;

const NOTE = "Waiting on a slow connection";
const NOTHING = "Nothing recorded at this moment";
const tilesOf = (page) =>
	page.evaluate(() =>
		[...document.querySelectorAll(".replay-tile")].map((tile) => {
			const video = tile.querySelector("video");
			return {
				index: Number(tile.dataset.tile),
				held: tile.hasAttribute("data-held"),
				note: tile.querySelector(".picture-note")?.textContent ?? "",
				time: video?.currentTime ?? 0,
				playing: !!video && video.readyState >= 3 && !video.paused,
				dim: video ? Number(getComputedStyle(video).opacity) : 1,
			};
		}),
	);
const held = (tiles) => tiles.filter((tile) => tile.held);
const playing = (tiles) => tiles.filter((tile) => tile.playing);
const tileAt = (tiles, index) => tiles.find((tile) => tile.index === index);
/** Waits until the wall's tiles pass `test`, and says how long that took, or null if never. */
async function until(page, test, seconds) {
	const from = Date.now();
	while (Date.now() - from < seconds * 1000) {
		if (test(await tilesOf(page))) return (Date.now() - from) / 1000;
		await page.waitForTimeout(500);
	}
	return null;
}
/** Samples every tile four times a second in the page, until the function it returns is called. */
async function watch(page) {
	await page.evaluate(() => {
		const samples = [];
		const take = () =>
			samples.push({
				at: performance.now(),
				tiles: [...document.querySelectorAll(".replay-tile")].map((tile) => ({
					index: Number(tile.dataset.tile),
					held: tile.hasAttribute("data-held"),
					note: tile.querySelector(".picture-note")?.textContent ?? "",
					time: tile.querySelector("video")?.currentTime ?? 0,
				})),
			});
		take();
		window.watched = { samples, timer: setInterval(take, 250) };
	});
	return () =>
		page.evaluate(() => {
			clearInterval(window.watched.timer);
			return window.watched.samples;
		});
}
/** The longest a tile's video stood still, in seconds, from one sample that moved to the next. */
function longestStill(samples, index) {
	let longest = 0;
	let moved = samples[0].at;
	for (let i = 1; i < samples.length; i++) {
		longest = Math.max(longest, samples[i].at - moved);
		if (tileAt(samples[i].tiles, index).time > tileAt(samples[i - 1].tiles, index).time)
			moved = samples[i].at;
	}
	return longest / 1000;
}
const chip = (page) => page.locator('[title="Picture quality"]').textContent();

const browser = safari ? await webkit.launch() : await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));

// The demo's twelve cameras in the small stream need about 430 KB a second.
const link = await linkOf(Number.POSITIVE_INFINITY);
await page.goto(`${link.url}/?view=all&replay=&at=${day}T12:04:20`);
await page.waitForSelector(".replay-wall");
await until(page, (tiles) => playing(tiles).length >= 11, 60);
await page.waitForTimeout(8000);
const fast = await tilesOf(page);
check(
	"a wall on a link that keeps up plays every tile",
	held(fast).length === 0 && playing(fast).length >= 11,
	`${playing(fast).length} of ${fast.length} play`,
);

const stopDropWatch = await watch(page);
link.perTick = 2000;
const shedAfter = await until(page, (tiles) => held(tiles).length > 0, 60);
await page.waitForTimeout(1000);
const slow = await tilesOf(page);
check(
	"on a link that carries less than half of it, some tiles wait",
	shedAfter !== null && held(slow).length >= 2 && held(slow).length < slow.length,
	`${held(slow).length} of ${slow.length} wait after ${shedAfter?.toFixed(0)} s`,
);
check(
	"each on its last picture, dimmed, and says why",
	held(slow).length > 0 && held(slow).every((tile) => tile.note === NOTE && tile.dim < 0.5),
	[...new Set(held(slow).map((tile) => `${tile.note} at ${tile.dim}`))].join(" | "),
);
check(
	"the tiles further down the page wait first",
	held(slow).every((tile) => tile.index >= slow.length - held(slow).length),
	`tiles ${held(slow)
		.map((tile) => tile.index + 1)
		.join(", ")}`,
);
await page.screenshot({ path: join(out, "slow-wall.png") });

// They go before the wall runs out of video, and the recorder does not read the rest again.
await page.waitForTimeout(3000);
const drop = await stopDropWatch();
const stayed = drop
	.at(-1)
	.tiles.filter((tile) => !tile.held && tileAt(fast, tile.index).playing)
	.map((tile) => ({ index: tile.index, still: longestStill(drop, tile.index) }));
const stillest = stayed.toSorted((a, b) => b.still - a.still)[0];
check(
	"the tiles that stay never stand still while the others drop",
	shedAfter !== null && stayed.length >= 2 && stillest.still < 1.5,
	`${stayed.length} tiles, longest ${stillest?.still.toFixed(2)} s, tile ${(stillest?.index ?? -1) + 1}`,
);

// The ones left get the whole link. Their lead fills, and they play at full speed.
await page.waitForTimeout(8000);
const before = await tilesOf(page);
await page.waitForTimeout(6000);
const after = await tilesOf(page);
const played = after
	.filter((tile) => !tile.held && tileAt(before, tile.index)?.held === false)
	.map((tile) => tile.time - tileAt(before, tile.index).time);
check(
	"and the rest play on at full speed",
	played.length >= 2 && Math.min(...played) > 5 && Math.max(...played) < 7,
	`${played.length} tiles, ${Math.min(...played).toFixed(1)} to ${Math.max(...played).toFixed(1)} s in 6`,
);

// The selected tile always plays, so another gives it its place.
const pick = held(after)[0];
const waitedBefore = held(after).length;
await page.locator(`.replay-tile[data-tile="${pick.index}"] .picture`).click();
const pickedAfter = await until(
	page,
	(tiles) => !tileAt(tiles, pick.index).held && tileAt(tiles, pick.index).playing,
	15,
);
const picked = await tilesOf(page);
check(
	"a waiting tile that is selected plays, and another waits in its place",
	pickedAfter !== null && held(picked).length === waitedBefore,
	`tile ${pick.index + 1} after ${pickedAfter?.toFixed(1)} s, ${held(picked).length} wait`,
);
await page.locator(`.replay-tile[data-tile="${pick.index}"] .picture`).click();

// With the link back, they return a few at a time, each lot once the last has shown it fits.
const backFrom = held(await tilesOf(page)).length;
const stopBackWatch = await watch(page);
const linkBack = Date.now();
link.perTick = Number.POSITIVE_INFINITY;
const someAfter = await until(page, (tiles) => held(tiles).length < backFrom, 120);
check(
	"tiles come back once the link carries more",
	someAfter !== null,
	`after ${someAfter?.toFixed(0)} s`,
);
const allAfter = await until(
	page,
	(tiles) => held(tiles).length === 0 && playing(tiles).length >= 11,
	150,
);
const backSeconds = (Date.now() - linkBack) / 1000;
const returning = await stopBackWatch();
await page.waitForTimeout(3000);
const back = await tilesOf(page);
check(
	"and in the end every tile plays again",
	allAfter !== null && playing(back).length >= 11,
	`${playing(back).length} of ${back.length} play`,
);
check(
	"every tile plays again within 60 s of the link coming back",
	allAfter !== null && backSeconds <= 60,
	`${allAfter === null ? "not after" : "after"} ${backSeconds.toFixed(1)} s`,
);
// A tile let back in starts a few seconds late, and until then it looks like one that waits.
const emptyBefore = new Set(fast.filter((tile) => tile.note === NOTHING).map((tile) => tile.index));
const saidNothing = new Set(
	returning.flatMap(({ tiles }) =>
		tiles
			.filter((tile) => tile.note === NOTHING && !emptyBefore.has(tile.index))
			.map((tile) => tile.index + 1),
	),
);
const notesSeen = new Set(
	returning.flatMap(({ tiles }) => tiles.map((tile) => tile.note).filter((note) => note !== "")),
);
check(
	"a tile that comes back says it is waiting until it plays",
	notesSeen.has(NOTE) && saidNothing.size === 0,
	`${returning.length} samples, notes seen: ${[...notesSeen].join(" | ")}${
		saidNothing.size > 0 ? `, on tiles ${[...saidNothing].join(", ")}` : ""
	}`,
);
link.server.close();

// Four big tiles play in HD by Auto's choice. On a link that carries SD and not HD, Auto gives
// up HD and every tile goes on playing.
const sharp = await browser.newContext({
	viewport: { width: 1280, height: 800 },
	deviceScaleFactor: 2,
});
const wide = await sharp.newPage();
wide.on("pageerror", (error) => errors.push(error.message));
const middling = await linkOf(Number.POSITIVE_INFINITY);
await wide.goto(`${middling.url}/?view=all&replay=&at=${day}T12:04:20`);
await wide.waitForSelector(".replay-wall");
await wide.getByRole("button", { name: "Layout" }).click();
await wide.getByRole("button", { name: "2 by 2" }).click();
await until(wide, (tiles) => tiles.length === 4 && playing(tiles).length === 4, 60);
await wide.waitForTimeout(4000);
const sharpQuality = await chip(wide);
const sharpFrom = middling.through;
await wide.waitForTimeout(5000);
const sharpKb = (middling.through - sharpFrom) / 5000;
// Six tenths of what HD takes. The demo's SD takes four tenths.
middling.perTick = Math.round(sharpKb * 10 * 0.6);
const sharpSince = Date.now();
let smallAfter = null;
let waitedInHd = false;
while (Date.now() - sharpSince < 60_000 && smallAfter === null) {
	const quality = await chip(wide);
	if (held(await tilesOf(wide)).length > 0) waitedInHd = true;
	if (quality === "Auto SD") smallAfter = (Date.now() - sharpSince) / 1000;
	else await wide.waitForTimeout(500);
}
check(
	"four big tiles on a link too slow for HD go to SD by themselves",
	sharpQuality === "Auto HD" && smallAfter !== null && !waitedInHd,
	`${sharpQuality} at ${sharpKb.toFixed(0)} KB/s, SD after ${smallAfter?.toFixed(0)} s on six tenths of that`,
);
await until(wide, (tiles) => playing(tiles).length === 4, 30);
await wide.waitForTimeout(8000);
const smallBefore = await tilesOf(wide);
await wide.waitForTimeout(6000);
const smallNow = await tilesOf(wide);
const smallPlayed = smallNow.map((tile) => tile.time - tileAt(smallBefore, tile.index).time);
check(
	"and all four play on, none waiting",
	held(smallNow).length === 0 && Math.min(...smallPlayed) > 5 && Math.max(...smallPlayed) < 7,
	`${held(smallNow).length} wait, ${Math.min(...smallPlayed).toFixed(1)} to ${Math.max(...smallPlayed).toFixed(1)} s in 6`,
);
middling.server.close();
await sharp.close();

// A phone plays only the tiles on screen, and fewer of those on a slow link.
const phone = await browser.newContext({
	viewport: { width: 390, height: 844 },
	deviceScaleFactor: 3,
	hasTouch: true,
	isMobile: true,
});
const mobile = await phone.newPage();
mobile.on("pageerror", (error) => errors.push(error.message));
const thin = await linkOf(Number.POSITIVE_INFINITY);
await mobile.goto(`${thin.url}/?view=all&replay=&at=${day}T12:04:20`);
await mobile.waitForSelector(".replay-wall");
await until(mobile, (tiles) => playing(tiles).length >= 2, 60);
await mobile.waitForTimeout(3000);
const phonePlayed = playing(await tilesOf(mobile)).length;
const phoneFrom = thin.through;
await mobile.waitForTimeout(4000);
thin.perTick = Math.round(((thin.through - phoneFrom) / 4000) * 10 * 0.4);
const phoneAfter = await until(mobile, (tiles) => held(tiles).length > 0, 60);
const phoneNow = await tilesOf(mobile);
check(
	"a phone on a slow link plays fewer of the tiles on screen",
	phoneAfter !== null && held(phoneNow).length < phonePlayed,
	`${held(phoneNow).length} of ${phonePlayed} wait after ${phoneAfter?.toFixed(0)} s`,
);
for (const [width, height] of [
	[390, 844],
	[844, 390],
]) {
	await mobile.setViewportSize({ width, height });
	await mobile.waitForTimeout(1500);
	const fits = await mobile.evaluate((text) => {
		const notes = [...document.querySelectorAll(".replay-tile[data-held] .picture-note")];
		const inside = notes.every((note) => {
			const box = note.getBoundingClientRect();
			const tile = note.closest(".replay-tile").getBoundingClientRect();
			return (
				note.textContent === text &&
				box.left >= tile.left &&
				box.right <= tile.right &&
				box.top >= tile.top &&
				box.bottom <= tile.bottom
			);
		});
		return {
			notes: notes.length,
			inside,
			wide: document.documentElement.scrollWidth <= window.innerWidth,
		};
	}, NOTE);
	check(
		`the note fits its tile at ${width} × ${height}`,
		fits.inside && fits.wide,
		`${fits.notes} waiting`,
	);
	await mobile.screenshot({ path: join(out, `slow-${width}.png`) });
}
thin.server.close();

check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
