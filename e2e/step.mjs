// Steps through footage one picture at a time and plays it in slow motion, on the demo stack.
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

const browser = safari ? await webkit.launch() : await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
// Keeps hold of each tile's video buffer, to time a seek against one.
await page.addInitScript(() => {
	window.camwallBuffers = [];
	const add = MediaSource.prototype.addSourceBuffer;
	MediaSource.prototype.addSourceBuffer = function (...args) {
		const buffer = add.apply(this, args);
		window.camwallBuffers.push(buffer);
		return buffer;
	};
});
/** When the server last said a seek was done, to time one, and where that seek went. */
let seekedAt = 0;
let seekedMs = 0;
page.on("websocket", (socket) => {
	if (!socket.url().includes("/ws/replay")) return;
	socket.on("framereceived", ({ payload }) => {
		if (typeof payload !== "string" || !payload.includes('"seeked"')) return;
		seekedAt = Date.now();
		seekedMs = JSON.parse(payload).ms;
	});
});

const pad = (n) => String(n).padStart(2, "0");
const yesterday = new Date(Date.now() - 86_400_000);
const day = `${yesterday.getFullYear()}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}`;

// The demo recorder plays 15 pictures a second, so one is 66 or 67 ms after the last.
const ONE = [0.06, 0.075];
const one = (delta) => delta > ONE[0] && delta < ONE[1];
const ms = (seconds) => `${(seconds * 1000).toFixed(0)} ms`;

const time = () => page.evaluate(() => document.querySelector(".replay-picture video").currentTime);
const paused = () => page.evaluate(() => document.querySelector(".replay-picture video").paused);
const rate = () =>
	page.evaluate(() => document.querySelector(".replay-picture video").playbackRate);
const note = () => page.locator(".replay-picture .picture-note").count();
const chip = () => page.locator(".replay-rate").textContent();
/** A number that differs between two pictures: what the middle of the frame looks like. */
const look = () =>
	page.evaluate(async () => {
		const video = document.querySelector(".replay-picture video");
		// A seek on a held picture has drawn once the video says it is done.
		for (let i = 0; i < 100 && (video.seeking || video.readyState < 2); i++) {
			await new Promise((done) => setTimeout(done, 20));
		}
		await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		const canvas = document.createElement("canvas");
		canvas.width = 160;
		canvas.height = 90;
		const pen = canvas.getContext("2d", { willReadFrequently: true });
		pen.drawImage(video, 0, 0, 160, 90);
		let sum = 0;
		const { data } = pen.getImageData(0, 0, 160, 90);
		for (let i = 0; i < data.length; i += 4) sum = (sum * 31 + data[i] + data[i + 1] * 3) % 1e9;
		return sum;
	});
/** Presses a key and waits for the playhead to settle somewhere else. */
const press = async (key, timeout = 8000) => {
	const before = await time();
	await page.keyboard.press(key);
	await page
		.waitForFunction(
			(was) => {
				const video = document.querySelector(".replay-picture video");
				const waiting = document.querySelector(".replay-picture .picture-note");
				return !waiting && !video.seeking && Math.abs(video.currentTime - was) > 0.001;
			},
			before,
			{ timeout },
		)
		.catch(() => undefined);
	return (await time()) - before;
};
const open = async (camera, at) => {
	await page.goto(`${base}/?view=all&replay=${camera}&at=${day}T${at}`);
	await page.waitForFunction(
		() => document.querySelector(".replay-picture video")?.currentTime > 1,
	);
};

await open("gate", "10:00:00");
await page.waitForFunction(
	() => document.querySelector(".replay-picture video").currentTime > 36_002,
);
check(
	"the controls stay on one row",
	(await page.locator(".replay-bar").evaluate((bar) => bar.clientHeight)) < 50,
);

// Forward: the first press stops the picture, and each one after shows the next.
await page.keyboard.press(".");
await page.waitForTimeout(400);
check("a step stops the picture", await paused());
check(
	"and the bar offers Play",
	(await page.locator('.replay-bar [aria-label="Play"]').count()) === 1,
);
const start = await time();
const first = await look();
const forward = [await press("."), await press("."), await press(".")];
check("the full stop shows the next picture", forward.every(one), forward.map(ms).join(", "));
const third = await look();
check("which is another picture", third !== first);

const back = [await press(","), await press(","), await press(",")];
check(
	"the comma shows the one before",
	back.every((delta) => one(-delta)),
	back.map(ms).join(", "),
);
check("three back undo three forward", Math.abs((await time()) - start) < 0.0015);
check("down to the same picture", (await look()) === first);

await page.locator('.replay-bar [aria-label="Next picture"]').click();
await page.waitForTimeout(300);
const byButton = (await time()) - start;
check("the buttons do the same", one(byButton), ms(byButton));
await page.locator('.replay-bar [aria-label="Previous picture"]').click();
await page.waitForTimeout(300);
check("in both directions", Math.abs((await time()) - start) < 0.0015);

// Back past the oldest video held: the player asks for it again and lands one picture back.
await open("gate", "11:30:00");
await press(".");
const from = await time();
const far = [];
for (let i = 0; i < 40; i++) far.push(await press(","));
const wrong = far.filter((delta) => !one(-delta));
check(
	"stepping back runs past what was fetched, a picture at a time",
	wrong.length === 0,
	`${ms(from - (await time()))} back in 40 steps${wrong.length ? `, off: ${wrong.map(ms).join(" ")}` : ""}`,
);
check("it stays held there", (await paused()) && (await note()) === 0);
const again = [await press("."), await press(".")];
check("and forward again from there", again.every(one), again.map(ms).join(", "));

// The Side door camera, channel 2, records ten minutes an hour, so 10:10 to 11:00 is a gap.
await open("side-door", "10:09:58");
await press(".");
let across = 0;
for (let i = 0; i < 60 && (await time()) < 39_600; i++) across = await press(".", 1500);
const landed = await time();
check(
	"a step forward crosses a gap to the first picture after it",
	// The recording that starts at 11:00 has lost about its first second.
	landed >= 39_600 && landed < 39_602 && across > 2990,
	`${ms(across)} in the last step, to ${landed.toFixed(3)} s`,
);
const over = await press(",");
const lastBefore = await time();
check(
	"and a step back returns to the last picture before it",
	lastBefore > 36_599.9 && lastBefore < 36_600,
	`${ms(over)}, to ${lastBefore.toFixed(3)} s`,
);
await page.waitForTimeout(700);
check("where it stays", Math.abs((await time()) - lastBefore) < 0.0015 && (await note()) === 0);

// At the end of the footage a step back works from the notice that says so.
await page.goto(`${base}/?view=all&replay=gate`);
await page.waitForFunction(() => document.querySelector(".replay-picture video")?.currentTime > 1);
await page.locator('.replay-bar [aria-label^="Playback speed"]').click();
await page.locator(".replay-rates .chip", { hasText: "8x" }).click();
await page.waitForFunction(
	() =>
		document
			.querySelector(".replay-picture .picture-note")
			?.textContent.includes("No more footage"),
	undefined,
	{ timeout: 40_000 },
);
// The picture holds on the last one, or a little past it where the playhead ran on.
await page.waitForFunction(() => {
	const video = document.querySelector(".replay-picture video");
	const end = video.buffered.end(video.buffered.length - 1);
	return video.paused && !video.seeking && video.currentTime >= end - 0.07;
});
// So count from the video's end.
const end = await page.evaluate(() => {
	const { buffered } = document.querySelector(".replay-picture video");
	return buffered.end(buffered.length - 1);
});
await press(",");
const fromEnd = end - (await time());
check(
	"a step back from the end shows the picture before the last",
	fromEnd > 0.125 && fromEnd < 0.14 && (await note()) === 0 && (await paused()),
	`${ms(fromEnd)} before the end`,
);
await page.locator('.replay-bar [aria-label^="Playback speed"]').click();
await page.locator(".replay-rates .chip", { hasText: "1x" }).click();

// Before the first picture of a recording, with nothing fetched, a step back has nowhere to go.
await open("side-door", "11:00:00");
await press(".");
let stuck = 1;
for (let i = 0; i < 60 && Math.abs(stuck) > 0.0015; i++) stuck = await press(",", 3000);
const top = await time();
check(
	"a step back stops at the first picture of a recording",
	top >= 39_600 && top < 39_602 && (await paused()) && (await note()) === 0,
	`at ${top.toFixed(3)} s`,
);
await page.evaluate(() => {
	window.__waits = 0;
	const picture = document.querySelector(".replay-picture");
	new MutationObserver(() => {
		if (picture.querySelector(".picture-note")) window.__waits++;
	}).observe(picture, { childList: true, subtree: true });
});
await page.keyboard.press(",");
await page.keyboard.press(",");
await page.waitForTimeout(700);
check(
	"and does not ask the recorder a second time",
	(await page.evaluate(() => window.__waits)) === 0 && Math.abs((await time()) - top) < 0.0015,
);
const off = await press(".");
check("a step forward still leaves it", one(off), ms(off));

// Playing through an hour's first second, which no camera has, costs no wait.
await open("gate", "09:59:57");
const hourFrom = Date.now();
await page
	.waitForFunction(
		() => document.querySelector(".replay-picture video").currentTime > 36_003,
		undefined,
		{ timeout: 12_000 },
	)
	.catch(() => undefined);
const hourTook = (Date.now() - hourFrom) / 1000;
check(
	"playback runs on across the second missing at each hour",
	(await time()) > 36_003 && hourTook < 7.5 && (await note()) === 0,
	`to ${(await time()).toFixed(2)} s in ${hourTook.toFixed(1)} s`,
);

// Slow motion, from the chip and from the keys.
await open("gate", "10:01:00");
await press(".");
await page.locator('.replay-bar [aria-label^="Playback speed"]').click();
await page.locator(".replay-rates .chip", { hasText: "½x" }).click();
check("the chip sets half speed", (await rate()) === 0.5 && (await chip()) === "½x");
check("and its list closes", (await page.locator(".replay-rates").count()) === 0);
await page.keyboard.press(" ");
await page.waitForFunction(() => !document.querySelector(".replay-picture video").paused);
await page.waitForTimeout(500);
const slowFrom = await time();
await page.waitForTimeout(3000);
const slow = (await time()) - slowFrom;
check("footage runs at half speed", slow > 1.2 && slow < 1.8, `${slow.toFixed(2)} s in 3 s`);
await page.keyboard.press("<");
check("< goes down to a quarter", (await rate()) === 0.25 && (await chip()) === "¼x");
await page.keyboard.press("<");
check("and stops there", (await rate()) === 0.25);
const quarterFrom = await time();
await page.waitForTimeout(4000);
const quarter = (await time()) - quarterFrom;
check(
	"a quarter keeps playing without a wait",
	quarter > 0.8 && quarter < 1.2 && (await note()) === 0,
	`${quarter.toFixed(2)} s in 4 s`,
);
await page.screenshot({ path: join(out, "step-slow.png") });
await page.keyboard.press(">");
await page.keyboard.press(">");
check("> comes back up to normal", (await rate()) === 1 && (await chip()) === "1x");

// A seek that lands between two key frames gets one picture in four from the recorder, up to
// the next key frame. A step there still moves one picture, because the player asks for all.
await page.keyboard.press(" ");
await page.waitForTimeout(300);
const thinFrom = await time();
await page.keyboard.press("ArrowRight");
await page.waitForFunction((was) => {
	const video = document.querySelector(".replay-picture video");
	return !video.seeking && video.readyState >= 2 && video.currentTime > was + 9;
}, thinFrom);
const thinLook = await look();
const thinFirst = await press(".");
check(
	"the first step after a seek shows another picture",
	Math.abs(thinFirst) < 0.27 && (await look()) !== thinLook,
	ms(thinFirst),
);
const thinOn = [await press("."), await press("."), await press(".")];
check("and each one after it is one picture on", thinOn.every(one), thinOn.map(ms).join(", "));
const thinBack = [await press(","), await press(","), await press(",")];
check(
	"and one picture back",
	thinBack.every((delta) => one(-delta)),
	thinBack.map(ms).join(", "),
);

// A wall steps every tile to the same instant.
await page.goto(`${base}/?view=all&replay=&at=${day}T12:05:00`);
await page.waitForSelector(".replay-wall");
const tiles = () =>
	page.evaluate(() =>
		[...document.querySelectorAll(".replay-tile video")]
			.filter((video) => video.readyState >= 2)
			.map((video) => ({ time: video.currentTime, paused: video.paused })),
	);
await page.waitForFunction(
	() =>
		[...document.querySelectorAll(".replay-tile video")].filter(
			(video) => video.readyState >= 2 && !video.paused && video.currentTime > 43_501,
		).length >= 4,
	undefined,
	{ timeout: 30_000 },
);
// A recorder playing a wall is slow, and takes a seek only after every pull sent before it.
// The second seek comes while the server is still filling up after the first.
await page.keyboard.press("ArrowRight");
await page.waitForTimeout(700);
const asked = Date.now();
await page.keyboard.press("ArrowRight");
for (let i = 0; i < 100 && seekedAt < asked; i++) await page.waitForTimeout(20);
check(
	"a wall that is still filling takes a seek at once",
	seekedAt >= asked && seekedAt - asked < 600,
	`${seekedAt - asked} ms`,
);
await page.waitForFunction(
	() =>
		[...document.querySelectorAll(".replay-tile video")].filter(
			(video) => video.readyState >= 2 && !video.paused && !video.seeking,
		).length >= 4,
	undefined,
	{ timeout: 30_000 },
);
const lead = () =>
	page.evaluate(
		() =>
			[...document.querySelectorAll(".replay-tile video")].find((v) => v.readyState >= 2)
				?.currentTime ?? 0,
	);
/** Presses a key and waits for every tile to show its picture at one new instant. */
const wallPress = async (key) => {
	const before = await lead();
	await page.keyboard.press(key);
	await page
		.waitForFunction(
			(was) => {
				const videos = [...document.querySelectorAll(".replay-tile video")];
				const ready = videos.filter((video) => video.readyState >= 2 && !video.seeking);
				return (
					!document.querySelector(".replay-tile .picture-note") &&
					ready.length >= 4 &&
					ready.every((video) => Math.abs(video.currentTime - ready[0].currentTime) < 0.0015) &&
					Math.abs(ready[0].currentTime - was) > 0.001
				);
			},
			before,
			{ timeout: 10_000 },
		)
		.catch(() => undefined);
};
// A buffer says it has taken video in a moment after it is free again. A seek that comes in
// between starts throwing the old video away, and the tile must not take what is left of it
// for the first of the new. The tile that did led the wall from a spot with no video.
const every = () =>
	page.evaluate(() =>
		[...document.querySelectorAll(".replay-tile video")].map((video) => ({
			time: video.currentTime,
			paused: video.paused,
		})),
	);
await page.waitForTimeout(1500);
const raceFrom = await lead();
const raced = await page.evaluate(
	() =>
		new Promise((done) => {
			setTimeout(() => done(false), 10_000);
			// The last tile, so the one caught out is not the first in line to lead.
			const listen = { once: true };
			window.camwallBuffers.at(-1)?.addEventListener(
				"update",
				() => {
					window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
					done(true);
				},
				listen,
			);
		}),
);
await page.waitForTimeout(2500);
const settled = await every();
await page.waitForTimeout(2000);
const carried = await every();
check(
	"a seek that comes as a tile takes in video lands every tile on the new spot",
	raced &&
		carried.length >= 4 &&
		carried.every(
			(tile, i) =>
				!tile.paused && tile.time > raceFrom + 9 && tile.time - (settled[i]?.time ?? 0) > 1.5,
		),
	`${carried.filter((tile) => tile.paused).length} of ${carried.length} tiles held, ${ms((carried[0]?.time ?? 0) - raceFrom)} on`,
);
// The first step after a seek fetches the pictures the recorder left out, which takes a moment.
await wallPress(".");
const held = await tiles();
await wallPress(".");
const stepped = await tiles();
const moved = stepped.map((tile, i) => tile.time - (held[i]?.time ?? 0));
check(
	"a step holds every tile",
	stepped.length >= 4 && stepped.every((tile) => tile.paused),
	`${stepped.length} tiles`,
);
check(
	"and moves them all to the same instant, one picture on",
	stepped.every((tile) => Math.abs(tile.time - stepped[0].time) < 0.0015) && one(moved[0]),
	ms(moved[0] ?? 0),
);
// Held, the tiles are put on the same picture, and then they are left alone.
const nudged = await page.evaluate(
	() =>
		new Promise((done) => {
			let count = 0;
			const videos = [...document.querySelectorAll(".replay-tile video")];
			const seen = () => count++;
			for (const video of videos) video.addEventListener("seeking", seen);
			setTimeout(() => {
				for (const video of videos) video.removeEventListener("seeking", seen);
				done(count);
			}, 1500);
		}),
);
check("a held wall leaves its tiles where they are", nudged === 0, `${nudged} moves`);
await wallPress(",");
const returned = await tiles();
check(
	"and back together",
	returned.every((tile) => Math.abs(tile.time - returned[0].time) < 0.0015) &&
		one(stepped[0].time - returned[0].time),
);
// Far enough back to run out of what the wall fetched, which begins where the last seek went.
const fetchedFrom = await page.evaluate(() =>
	Math.min(
		...[...document.querySelectorAll(".replay-tile video")]
			.filter((video) => video.readyState >= 2 && video.buffered.length > 0)
			.map((video) => video.buffered.start(0)),
	),
);
const wallFrom = await lead();
const wallSteps = Math.ceil((wallFrom - fetchedFrom) * 15) + 12;
for (let i = 0; i < wallSteps; i++) await wallPress(",");
const wallBack = await tiles();
const wallMoved = wallFrom - (wallBack[0]?.time ?? 0);
check(
	"a wall steps back past what it fetched, every tile together",
	wallBack.length >= 4 &&
		wallBack.every((tile) => tile.paused && Math.abs(tile.time - wallBack[0].time) < 0.0015) &&
		wallBack[0].time < fetchedFrom &&
		Math.abs(wallMoved - wallSteps / 15) < 0.01,
	`${wallSteps} steps, ${ms(wallMoved)} back, ${wallBack.length} tiles`,
);

// Each camera of a wall comes back at a moment of its own after an hour begins.
await page.goto(`${base}/?view=all&replay=&at=${day}T12:59:57`);
await page.waitForSelector(".replay-wall");
const wallHourFrom = Date.now();
await page
	.waitForFunction(
		() =>
			[...document.querySelectorAll(".replay-tile video")].filter(
				(video) => video.readyState >= 3 && !video.paused && video.currentTime > 46_803,
			).length >= 11,
		undefined,
		{ timeout: 20_000 },
	)
	.catch(() => undefined);
const wallHourTook = (Date.now() - wallHourFrom) / 1000;
const wallHour = (await tiles()).filter((tile) => !tile.paused && tile.time > 46_803);
check(
	"a wall plays on across an hour, every tile of it",
	wallHour.length >= 11 && wallHourTook < 12,
	`${wallHour.length} tiles past 13:00:03 in ${wallHourTook.toFixed(1)} s`,
);

// A real install sits behind a proxy and a link that carry less than the server can send. The
// proxy takes megabytes in at once, so the server's own socket never looks full, and the answer
// to a seek comes after all of them. This one lets 450 KB a second through, a little more than
// the wall plays at.
const slowLink = createServer((viewer) => {
	const target = new URL(base);
	const server = connect(Number(target.port), target.hostname);
	viewer.pipe(server);
	const waiting = [];
	server.on("data", (chunk) => waiting.push(chunk));
	const timer = setInterval(() => {
		let room = 4500;
		while (room > 0 && waiting.length > 0) {
			const chunk = waiting[0];
			viewer.write(chunk.subarray(0, room));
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
await new Promise((resolve) => slowLink.listen(0, "127.0.0.1", resolve));
await page.goto(`http://127.0.0.1:${slowLink.address().port}/?view=all&replay=&at=${day}T12:05:00`);
await page.waitForFunction(
	() =>
		[...document.querySelectorAll(".replay-tile video")].filter(
			(video) => video.readyState >= 3 && !video.paused && !video.seeking,
		).length >= 4,
	undefined,
	{ timeout: 60_000 },
);
await page.waitForTimeout(3000);
await page.keyboard.press("ArrowRight");
// Long enough for the server to have sent the six seconds it keeps ahead.
await page.waitForTimeout(1500);
const askedSlow = Date.now();
await page.keyboard.press("ArrowRight");
for (let i = 0; i < 400 && seekedAt < askedSlow; i++) await page.waitForTimeout(20);
check(
	"a seek through a slow link waits behind a third of a second of video, not all that was sent",
	seekedAt >= askedSlow && seekedAt - askedSlow < 1200,
	`${seekedAt - askedSlow} ms`,
);
// Playing video from the new spot. A tile still says it is ready for a moment after its old
// video has gone.
await page.waitForFunction(
	(from) =>
		[...document.querySelectorAll(".replay-tile video")].filter(
			(video) =>
				video.readyState >= 3 &&
				!video.paused &&
				!video.seeking &&
				video.buffered.length > 0 &&
				video.currentTime >= from,
		).length >= 4,
	seekedMs / 1000 - 2,
	{ timeout: 60_000 },
);
const linkFrom = await lead();
await page.waitForTimeout(3000);
const linkPlayed = (await lead()) - linkFrom;
check(
	"and the wall plays on at full speed",
	linkPlayed > 2.7 && linkPlayed < 3.3,
	`${linkPlayed.toFixed(2)} s in 3`,
);
slowLink.close();

// On a phone the list of speeds opens inside the screen.
await open("gate", "10:00:00");
for (const [width, height] of [
	[1280, 800],
	[820, 1180],
	[390, 844],
	[844, 390],
]) {
	await page.setViewportSize({ width, height });
	await page.waitForTimeout(400);
	await page.locator('.replay-bar [aria-label^="Playback speed"]').click();
	const inside = await page.evaluate(() => {
		const panel = document.querySelector(".replay-rates").closest(".menu-panel");
		const box = panel.getBoundingClientRect();
		const steps = document.querySelectorAll(
			'.replay-bar [aria-label="Next picture"], .replay-bar [aria-label="Previous picture"]',
		);
		const shown = [...steps].every((step) => {
			const at = step.getBoundingClientRect();
			return at.width >= 28 && at.left >= 0 && at.right <= window.innerWidth;
		});
		return (
			shown &&
			steps.length === 2 &&
			box.left >= 0 &&
			box.right <= window.innerWidth &&
			box.top >= 0 &&
			document.documentElement.scrollWidth <= window.innerWidth
		);
	});
	check(`the speeds and the steps fit at ${width} × ${height}`, inside);
	await page.screenshot({ path: join(out, `step-${width}.png`) });
	await page.keyboard.press("Escape");
	await page.waitForTimeout(200);
}
check(
	"Esc closes the list of speeds and stays on the camera",
	(await page.locator(".replay-rates").count()) === 0 &&
		(await page.locator(".replay-picture").count()) === 1,
);

check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
