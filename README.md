# Camwall

A browser video wall for RTSP cameras and recorders. Point it at a DVR, and every channel plays live in one page, arranged however you want.

![The wall showing twelve test patterns in three groups](docs/wall.jpg)

Most recorders ship a Windows client or a plugin that stopped working years ago. Camwall needs a browser. It runs next to the recorder in two containers, and anything that can reach the page can watch: a desktop, a TV stick, a phone.

## What it does

- **Layouts.** Eleven of them, from one tile to 25, including large-plus-small arrangements. Auto picks the column count that makes tiles largest in the current window. Cameras that don't fit a layout go on further pages.
- **Groups.** File cameras under names like Parking or Warehouse. Each group opens as its own wall. Drag a camera onto a group to refile it.
- **Saved views.** Drag cameras onto tiles, swap tiles, then save the arrangement under a name. Links keep the view, so `?view=group:yard` makes a good kiosk bookmark.
- **Tour.** Steps through pages and views every 5 to 60 seconds.
- **Two streams per camera.** Tiles use the recorder's small stream. The largest tiles and full view switch to the big one, four at most, and you can force either per tile.
- **Find cameras over ONVIF.** Enter a recorder's address and tick the channels you want. Pasting an RTSP address works too.
- **Bandwidth care.** Only tiles on screen pull video, a hidden tab pulls nothing, and streams open four at a time so a slow recorder isn't hit with every channel at once.
- **Playback.** Plays a recorder's own archive at full quality, with a calendar, a timeline of what was recorded, speeds from a quarter to 8x, steps of one picture, and a keystroke to follow the same moment onto the next camera. See [Playback](#playback) for the recorders it knows.
- **Stills.** See one camera's whole day as 24 pictures, pick the one before something changed, and get 24 more from that hour. Three picks take you from a day to within seconds of the moment.
- **Movement.** Drag a box around a door or a machine, and get every time something moved there, as a list and as marks on the timeline.
- **Clips.** Mark a start and an end in playback and save that stretch as an MP4, up to five minutes.
- **Bookmarks.** Keep a camera and a moment with a note. Every device sees it, as a flag on the timeline and a row in a list that plays it.
- **Zoom.** In full view, live or playback, the wheel or a pinch zooms up to 8x and a drag moves around.
- **Login.** One password in front of the whole thing, if you set one. See [Security](#security).
- **Phones.** The camera list becomes a drawer and the wall scrolls in two columns.
- **Right-click menus.** Every tile, camera, group, view and bar has one, and it changes with what you clicked: a lost camera leads with reconnecting, an empty tile lists what the wall is missing, and a camera's menu holds a small copy of the wall with live frames, so you can press the tile it should go on. Hold a finger down on a phone. Shift + right click gets the browser's own menu.

![A saved view with one large tile and five small ones](docs/view.jpg)

Press `?` in the app for the keyboard shortcuts.

Camwall doesn't record anything itself, it doesn't watch live video for motion or send alerts, and it has no audio.

## Try it with test patterns

You need Docker. This starts twelve fake cameras, with no hardware involved:

```sh
docker compose -f compose.yaml -f compose.demo.yaml up --build
```

Open http://127.0.0.1:8090.

## Run it with your cameras

```sh
docker compose up -d --build
```

Open http://127.0.0.1:8090 and choose Add cameras. Set `CAMWALL_PORT` to use another port.

To write the config by hand instead, start from `config.example.json` and place it at `/data/config.json` in the `camwall` container. A camera's `sub` is its low resolution stream. Leave it `null` if the camera has only one.

The host running Camwall must be able to reach the cameras' RTSP port. Streams must be H.264, because that is what browsers play through Media Source Extensions.

| Variable                  | Default              | Meaning                                                                                               |
| ------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------- |
| `CAMWALL_PORT`            | `8090`               | Port on the host, in `compose.yaml`                                                                   |
| `CAMWALL_ALLOWED_ORIGINS` | empty                | Comma-separated origins allowed besides the page's own host, for a reverse proxy that rewrites `Host` |
| `CAMWALL_DATA`            | `/data`              | Where `config.json` and `login.json` live                                                             |
| `GO2RTC_URL`              | `http://go2rtc:1984` | The go2rtc API                                                                                        |

## Playback

Camwall plays footage that already sits on a recorder. It speaks the private protocol of Unix CCTV and Eyemax Magic recorders, the ones the CMS desktop client talks to on port 8780. Other brands have live view only.

Open Settings, then Recorders, and add the recorder's address. Camwall logs in to check it, then links every camera whose stream comes from that address, reading the channel from paths like `mainStream6`.

Once a camera is linked, a Live and Playback switch appears in the top bar. Playback works on the wall you have open, the way live does: same layout, same pages, and every tile with a recorder plays the same moment under one timeline. The recorder plays all of them on one clock, the way its own client does, so they stay in step. A recorder plays one quality at a time, so four or fewer big tiles get HD and anything more gets SD. The quality chip can force either. A tile with nothing recorded at that moment dims and says so. On a phone only the tiles on screen play, and a scroll or a page change brings new ones in at the same moment while the rest keep playing.

On a link too slow for the whole wall, fewer tiles play, so the ones that do play smoothly. Auto gives up HD first. If SD is still too much, some tiles wait on their last picture, dimmed, and say Waiting on a slow connection. Camwall decides this while it still holds a few seconds of video, so the tiles that stay play on when the others go. To begin with, the tiles further down the page wait. From then on Camwall watches the tiles that play, and the ones where something moved most recently keep their place. After the video has kept up for 10 seconds a few waiting tiles come back, the ones that waited longest first, and tiles where nothing has moved for a minute give some of them their place. A tile that comes back takes up to ten seconds to show its picture, and says it is waiting until then. So every waiting tile gets looked in on, and a camera where something starts moving stays. The selected tile always plays. When the link carries the whole wall again, each try that holds brings back twice the share of the one before, and every tile is back within a minute or so. Choosing HD or SD yourself starts the count again with every tile.

Double click a tile, or select it and press `Enter`, to watch that camera alone at the same moment. `[` and `]` then step through the wall's cameras, and `Esc` goes back to the wall. Picking a camera in the list opens it the same way, and picking a view keeps playback on and shows that view. From live, `P` plays back the wall, or the camera in full view, and a tile's clock button plays back that one camera. Cameras with no recorder are dimmed in the list, and a right click on the footage holds the controls.

To land on one exact picture, press `.` for the next and `,` for the one before, or use the two buttons beside Play. Playback stops and holds that picture, so a snapshot or a clip mark gets what you see. On a wall every tile goes to the same instant. A step past the video the browser holds asks the recorder for the few seconds around it, which takes a moment, and then carries on a picture at a time. That happens about every fifty pictures on the way back, and on the first step after a seek. The speed chip in the bar lists ¼x to 8x, and `<` and `>` move through them. Slow motion shows each picture the recorder kept for longer. It adds none in between.

To find a moment without watching for it, press `T` in one camera's playback, or on a wall with its tile selected. The picture gives way to 24 stills across the stretch the timeline shows, a whole day to begin with. Pick a still to see 24 more between it and the next one. Once they are less than a minute apart, picking one plays from there, and the small play button under any still does that at once. `Esc` steps back out. Changing the camera or the day keeps the stretch, so you can check the same hour elsewhere.

To find when something moved, press `M`, or on a wall press it with a tile selected. Camwall reads the stretch the timeline shows, starting at the playhead, and lists each moment as it turns up. Drag a box on the picture to count only what moves inside it. You can redraw the box as often as you like, because the footage is read once. `N` and `Shift+N` step through the moments, and each plays from a few seconds before. The 1 h timeline looks at the picture about once a second. The longer ones look about every five seconds, so something quick can slip between two looks. If the list is one long moment, something in the picture never rests, like a tree or a dryer, and a box that leaves it out fixes that.

To keep footage, press `I` where a clip should start and `O` where it should end, or use Start and End in the bar, then choose Save clip. On a wall it defaults to the selected tile's camera, or the wall when none is selected. Use the picker in the clip bar — or right-click a group or saved view — to save the same stretch from the selected tile, the current page or wall, a group, a saved view, or any cameras you tick. One camera downloads as an ordinary MP4 at the recorder's own quality, HD unless you picked SD, with no transcoding; several cameras download together in one ZIP of MP4s. Each clip starts on the key frame at or just before your mark, because a picture can't be decoded from anywhere else. Gaps in the recording close up, so a clip across one runs shorter than the stretch you marked. The marks stay when you step to another camera, which makes it quick to save the same stretch from several.

To come back to a moment, press `K` or the bookmark button in the bar. The panel names the camera and the time on screen. Type a note if you want one and press `Enter`. On a wall the bookmark goes to the selected tile's camera. Each bookmark is a small flag on the timeline of its day, and pointing at the flag shows the note. A click on the flag plays from there. Its row in the panel does the same from anywhere, opening the camera and the day first if they aren't on screen. The pencil changes the note, and the bin deletes the bookmark on a second click. Bookmarks are kept in `config.json` on the server, 500 at most with notes up to 200 characters, so every device has the same ones. A page that is already open picks up new ones when its window next gets the focus. Removing a camera removes its bookmarks.

Snapshots and clips are named after the camera and the time of the footage.

Copy link to this moment gives an address that opens there: `?view=group:yard&replay=&at=2026-11-06T10:05:00` for a wall, or `?replay=gate&at=2026-11-06T10:05:00` for one camera.

| Key                   | Does                                                         |
| --------------------- | ------------------------------------------------------------ |
| `Space`               | Play or pause                                                |
| `Left`, `Right`       | Back or forward 10 seconds                                   |
| `,`, `.`              | One picture back or forward, held                            |
| `<`, `>`              | Slower or faster, from ¼x to 8x                              |
| `Enter`, double click | Open the selected tile alone, same moment                    |
| `[`, `]`              | Previous or next page, or for one camera the next camera     |
| `S`                   | Save a snapshot of the selected tile                         |
| `T`                   | Look through stills of the camera, or the selected tile's    |
| `M`                   | Find when something moved there                              |
| `N`, `Shift+N`        | Next and previous movement found                             |
| `I`, `O`              | Start and end a clip at this moment                          |
| `K`                   | Bookmark this moment with a note, or go to one you kept      |
| `+`, `-`, `0`         | Zoom in and out in full view, and back to the whole picture  |
| `Esc`                 | From stills back to the picture, one stretch at a time       |
|                       | From a search for movement back to the picture alone         |
|                       | From one camera back to the wall, from the wall back to live |
| `P`                   | Back to live                                                 |

In `config.json` a recorder goes in `recorders`, and a camera points at it with `"replay": { "recorder": "<id>", "channel": 6 }`. Set `replay` by hand when a camera's stream doesn't name its channel.

What to expect:

- It is tested on one model, the Magic-U 4M 32. Password login follows the vendor client's scheme but hasn't been tried, so open an issue if it fails.
- A wall plays up to 32 cameras from one recorder connection. Cameras on different recorders each get their own, and those clocks are only as close as the recorders' own. It doesn't play in reverse.
- Stills open their own connection too, and use the small stream. The browser turns them into pictures. On a recorder reached over a VPN, a set of 24 took about 8 seconds, with the first after 2.
- A search for movement also opens its own connection and uses the small stream, two searches at a time at most. It asks for the recorder's fast playback, which sends key frames only, and compares them with ffmpeg. On the tested recorder's own network an hour takes about 40 seconds and a day about five or six minutes. A camera that changes between day and night mode, or a light switched on, counts as movement.
- A clip opens its own connection to the recorder and is built in the server's memory, two at a time at most. Closing the page stops it.
- Steps show every picture the recorder kept, up to the last one before a gap. Just after a seek the tested recorder sends only every fourth picture of the first second, so a step there fetches the stretch again in full.
- A step forward crosses a gap in the recording to the first picture after it. A step back returns across it only while the browser still holds the video from before, at least the last 30 seconds played. Otherwise it stops at the first picture of that recording, and the timeline or `Left` gets you further back.
- Gaps in a motion-recorded channel are skipped, not played. Footage from the last few seconds isn't readable yet, so a replay that catches up with the present stops there until you press play again.
- Speed depends on the link. 8x on the big stream needs about 22 Mbit/s from the recorder to the viewer. Switch to SD if one camera's picture keeps waiting. A wall on Auto does that itself, and then plays fewer tiles.
- A wall decides that a link is too slow from the video it holds ahead of the playhead. It can't tell a slow link from a slow recorder, and plays fewer tiles for either.

## Security

**The login is off until you set a password.** Until then, anyone who reaches the page can watch every camera, browse every recording the recorder still holds, and change the setup. Set one in Settings, Login. Everyone shares the one password, and it opens everything: there are no accounts and no view-only access.

A device stays logged in for 90 days, counted again from each visit. Changing the password logs every other device out and cuts the video they are playing. If you forget it, delete `login.json` from the data volume and restart Camwall, which turns the login off.

The compose file binds to `127.0.0.1`. To share Camwall, put it behind something that adds https, such as Tailscale or a reverse proxy, because plain http sends the password and the video in the clear. I wouldn't put it straight on the internet even with a password.

What it does protect:

- With a password set, the server refuses the whole API and every video socket without a session. Only the page itself, its health check, and logging in and out stay open.
- The password is stored as an Argon2 hash in `login.json`, mode 600. Scripts can't read the session cookie. Guesses are checked one at a time, with a second's wait after a wrong one.
- go2rtc has no published port, because its API can run commands. Only the Camwall server talks to it.
- Browsers name a camera and a quality, never a stream source. The server maps that to a go2rtc stream, and it forwards nothing from the browser except the codec list.
- New cameras must be `rtsp://` or `rtsps://` addresses. `exec:`, `ffmpeg:` and `#` options are refused, in the API and in `config.json`.
- Stream addresses, which can hold passwords, never reach the browser. They sit in `config.json` with mode 600, and go2rtc keeps its own copy in its config volume.
- Writes and video sockets from another site's page are refused by an Origin check.
- Recorder addresses and passwords stay in `config.json` too. The browser only sees a recorder's name. The recorder's protocol has no encryption and hides its password behind a fixed XOR key, so keep Camwall and the recorder on the same trusted network.
- Camwall only reads from a recorder. It sends no command that changes or deletes footage.

## How it works

```
browser ── /ws/:camera/:quality ──> camwall (Bun) ──> go2rtc ── RTSP ──> recorder
        <── fragmented MP4 ───────
```

Playback skips go2rtc:

```
browser ── /ws/replay/:camera/:quality ──> camwall (Bun) ── port 8780 ──> recorder
        <── fragmented MP4 ──────────────
```

go2rtc pulls each stream once, however many people watch, and repackages H.264 as fragmented MP4 with no transcoding. The browser feeds that into Media Source Extensions and keeps playback within about 2.5 seconds of live. The server syncs go2rtc's stream list from `config.json` on start, on every change, and every 15 seconds.

For playback, the server opens one recorder connection per viewer. The recorder only moves forward when asked, so the server asks until it holds six seconds of video ahead of the viewer, then waits. The recorder answers in the order it was asked, so the server keeps at most 48 requests waiting on it. A seek then gets through without sitting behind a pile of them, which on a wall of cameras used to take seconds. The way back is paced too. The answer to a seek comes down the same socket as the video, after whatever is already on its way, and a proxy in between takes megabytes in before it pushes back. So the page reports how much video has arrived, at most every 50 ms, and the server works out from the reports how much the link carries and how long its round trip is. It sends no more than the link carries over that round trip and 300 ms more, and asks the recorder only for what fits. Reports that come back promptly say only how much the server sent, so the figure goes down only when reports come late, which is video waiting on the link. A fast link carries all it can, and on a slow one a seek waits about a third of a second. The server wraps each H.264 frame in MP4 without transcoding and stamps it with the time of day, so the browser's clock and the timeline agree.

A wall on a slow link is mostly the page's business. Five times a second the page looks at how much video it holds ahead of the playhead. A wall that has held four seconds or more for five seconds keeps up. When its lead then falls, the page measures for two and a half seconds how fast the video arrives against how fast it plays, and acts once the lead would run out within three seconds at that speed. A wall that starts out short, after a seek, gets six seconds to fill its lead before it is judged. Auto in HD goes to SD. Otherwise the wall keeps that share of its tiles less a tenth. One reading can be wrong, so it never counts the link as slower than a quarter of what the wall needs. Once the lead has stayed full for 10 seconds, a quarter as many tiles again come back, and each try that holds doubles the share of the next. A try whose lead sank by a quarter to half a second in those 10 seconds gets 10 more before it counts. If the lead sinks under three seconds they go again before the wall stops, and the next try waits twice as long, up to 40 seconds. The server's part is to leave the recorder where it is. Tiles that go are no longer sent. Tiles that come back start on their next key frame from where the recorder has read to, about six seconds ahead of the viewer, so the tiles that stay are never read again. A camera you add yourself still starts at the playhead, and for that the recorder goes back and reads the others again. To choose who waits, the page compares each playing tile's picture with the one a second before, on the same 32 by 18 squares the search for movement uses, and remembers when four or more of them last changed. Squares that change all the time, like a clock in the corner or a fan, don't count.

One line of the video's header changes on the way. The tested recorder doesn't say that its pictures arrive in the order they are shown, and a browser that isn't told holds the newest few back in case an earlier one is still to come. The server adds the line, so the last pictures before a gap, and at the end of the footage, show.

## Development

Uses [Bun](https://bun.sh). Start go2rtc somewhere, then:

```sh
bun install
GO2RTC_URL=http://127.0.0.1:1984 bun run dev   # app on :5173, API on :8090
bun run typecheck && bun run lint && bun run test && bun run build
```

`bun run e2e` drives the demo stack in Chrome and needs Node and a local Chrome. Its last part sets a throwaway password on the demo and takes it off again. `CAMWALL_BROWSER=webkit node e2e/stills.mjs` checks stills in Safari's engine, once `bunx playwright-core install webkit` has fetched it.

The server needs `ffmpeg` on its path to find movement, and so do the tests. The Docker image has it. Everything else works without it. `e2e/motion.mjs`, `e2e/step.mjs`, `e2e/bookmarks.mjs` and `e2e/slow.mjs` take `CAMWALL_BROWSER=webkit` too.

The demo's recorder is a stand-in, `src/server/dvr/fake.ts`. It copies the habits of the tested recorder that have broken playback before. After a seek between two key frames it sends one picture in four up to the next key frame. Its video headers leave out the line about picture order. And it takes requests one at a time, each costing `CAMWALL_FAKE_PULL_MS` milliseconds for every camera playing: 0.25 by default, so a wall of twelve gets about 330 answers a second. It puts each camera's key frames at moments of their own, so after a seek each camera starts on a different picture. It stamps the same picture a millisecond later on every other fetch. And it loses about a second of every camera as each hour begins. The tests can turn each habit off. `e2e/step.mjs` plays a wall through a link of its own that lets 450 KB a second through, because a seek that is quick on this machine can still wait seconds behind a proxy. `e2e/slow.mjs` plays one through a link that carries less than half of it, to see tiles wait and come back.

If Docker already uses port 8090, put `PORT=8091` in `.env.local` before running
`bun run start` or `bun run dev`. Bun loads this local file automatically; the
development proxy follows `PORT` too. Native runs use `PORT`, while
`CAMWALL_PORT` controls Docker's published port. The native app uses its own
`./data` directory and needs a separate, reachable `GO2RTC_URL` for live video.

## License

MIT
