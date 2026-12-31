import { Camera as CameraIcon, Maximize2 } from "lucide-react";
import {
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { MAIN_CAP, MAIN_MIN_WIDTH, type QualityChoice } from "@/shared/quality";
import {
	type Bookmark,
	type CameraId,
	type Group,
	MAX_REPLAY_TRACKS,
	type PublicCamera,
	type Quality,
	type View,
} from "@/shared/schema";
import { BookmarksMenu } from "@/web/components/Bookmarks";
import type { ReplayControls } from "@/web/components/Replay";
import {
	ClipBar,
	PlaybackNote,
	ReplayBar,
	Timeline,
	usePlaybackKeys,
} from "@/web/components/ReplayParts";
import { type Fit, gridStyle, useWallLayout } from "@/web/components/Wall";
import { type BookmarkTool, bookmarksOn } from "@/web/lib/bookmarks";
import { type ClipContext, type ClipTool, recordedFromSlots } from "@/web/lib/clip";
import { useMedia, useSize } from "@/web/lib/hooks";
import type { FindWay } from "@/web/lib/menus";
import { Moving, watchMoving } from "@/web/lib/moving";
import { usePlayback } from "@/web/lib/playback";
import { type Pace, Shedder, tilesToPlay } from "@/web/lib/shed";
import { saveSnapshot } from "@/web/lib/snapshot";
import type { Moment, ZoomHours } from "@/web/lib/timeline";
import { menuId, type WallState } from "@/web/lib/wall";

const CHOICE_TEXT: Record<QualityChoice, string> = { auto: "Auto", main: "HD", sub: "SD" };
const NEXT_CHOICE: Record<QualityChoice, QualityChoice> = {
	auto: "main",
	main: "sub",
	sub: "auto",
};
/** Scrolling on a phone changes what is on screen. This long still, and playback follows. */
const SETTLE_MS = 300;
/** A tile let back in on a slow link shows its picture within this long, if it has one there. */
const LATE_MS = 15_000;

/** The tiles that play, and what they were chosen from. */
type Cast = {
	key: string;
	/** The tiles that would play and the one selected. The rest of the key is the link's doing. */
	page: string;
	playing: readonly number[];
	/** Only the link changed who plays, so the tiles that join may start a few seconds late. */
	ahead: boolean;
	/** Tiles that joined so and have not shown a picture yet. */
	late: readonly number[];
};

type TileNote = string | null;

function ReplayTile({
	index,
	camera,
	note,
	dim,
	held,
	selected,
	register,
	onScreen,
	onSelect,
	onOpen,
	onSnapshot,
}: {
	index: number;
	camera: PublicCamera | null;
	note: TileNote;
	/** Nothing recorded here right now, so the last picture is old. */
	dim: boolean;
	/** It waits for room on a slow link, on its last picture. */
	held: boolean;
	selected: boolean;
	register: (index: number, video: HTMLVideoElement | null) => void;
	onScreen: (index: number, on: boolean) => void;
	onSelect: () => void;
	onOpen: () => void;
	onSnapshot: () => void;
}) {
	const root = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const element = root.current;
		if (!element) return;
		const observer = new IntersectionObserver((entries) => {
			const entry = entries.at(-1);
			if (entry) onScreen(index, entry.isIntersecting);
		});
		observer.observe(element);
		return () => {
			observer.disconnect();
			onScreen(index, false);
		};
	}, [index, onScreen]);

	const classes = ["tile", "replay-tile"];
	if (selected) classes.push("tile-selected");
	if (camera === null) {
		return <div ref={root} className={`${classes.join(" ")} tile-empty`} data-tile={index} />;
	}
	return (
		<div
			ref={root}
			className={classes.join(" ")}
			data-tile={index}
			data-cover={dim ? "none" : undefined}
			data-held={held ? "" : undefined}
			data-menu={menuId.replayTile(camera.id)}
		>
			{/* The picture is a pointer shortcut. The strip's buttons do the same from a keyboard. */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: Enter opens the selected tile */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: see above */}
			<div className="picture" onClick={onSelect} onDoubleClick={onOpen}>
				{camera.hasReplay && (
					<video
						ref={(element) => register(index, element)}
						muted
						playsInline
						aria-label={camera.name}
					/>
				)}
				{note && <div className="picture-note">{note}</div>}
			</div>
			<div className="strip">
				<span className="tally" aria-hidden="true" />
				<span className="strip-name">{camera.name}</span>
				{camera.hasReplay && (
					<span className="strip-tools">
						<button
							type="button"
							className="strip-tool"
							title="Save a snapshot"
							aria-label={`Save a snapshot of ${camera.name}`}
							onClick={onSnapshot}
						>
							<CameraIcon size={14} />
						</button>
						<button
							type="button"
							className="strip-tool"
							title="Open full view, same moment"
							aria-label={`Open ${camera.name} in full view`}
							onClick={onOpen}
						>
							<Maximize2 size={14} />
						</button>
					</span>
				)}
			</div>
		</div>
	);
}

/**
 * The open view's wall, played back. Every camera on screen with a recorder plays from one
 * socket on one clock, so the tiles stay in step the way the recorder's own client keeps them.
 */
export function ReplayWall({
	wall,
	cameras,
	groups,
	views,
	wallName,
	fit,
	compact,
	at,
	clip,
	bookmarks,
	controls,
	onSelect,
	onOpen,
	onFind,
	onBookmark,
	onClose,
}: {
	wall: WallState;
	cameras: ReadonlyMap<CameraId, PublicCamera>;
	groups: readonly Group[];
	views: readonly View[];
	wallName: string;
	fit: Fit;
	compact: boolean;
	at: Moment | null;
	clip: ClipTool;
	bookmarks: BookmarkTool;
	controls?: Ref<ReplayControls>;
	onSelect: (index: number | null) => void;
	/** One camera in full view, at the same moment. */
	onOpen: (camera: CameraId) => void;
	/** The same, opening on one of the ways to find a moment. */
	onFind: (camera: CameraId, way: FindWay) => void;
	/** Plays a bookmark, in its camera's full view. */
	onBookmark: (bookmark: Bookmark) => void;
	onClose: () => void;
}) {
	const grid = useRef<HTMLDivElement>(null);
	const { width, height } = useSize(grid);
	const { view, placed } = useWallLayout({ width, height, wall, fit, compact });
	const [choice, setChoice] = useState<QualityChoice>("auto");
	const [zoom, setZoom] = useState<ZoomHours>(24);
	const wide = useMedia("(min-width: 900px)");

	// Which tiles are on screen. A tile reports itself, and playback waits for scrolling to stop.
	const [visible, setVisible] = useState<ReadonlySet<number>>(new Set());
	const seen = useRef(new Set<number>());
	const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const onScreen = useCallback((index: number, on: boolean) => {
		if (on) seen.current.add(index);
		else seen.current.delete(index);
		clearTimeout(settle.current);
		settle.current = setTimeout(() => setVisible(new Set(seen.current)), SETTLE_MS);
	}, []);
	useEffect(() => () => clearTimeout(settle.current), []);

	const elements = useRef(new Map<number, HTMLVideoElement>());
	const register = useCallback((index: number, video: HTMLVideoElement | null) => {
		if (video) elements.current.set(index, video);
		else elements.current.delete(index);
	}, []);

	/** The tiles that would play, in track order. A socket carries at most 32. */
	const wanted = useMemo(
		() =>
			placed
				.filter((tile) => {
					const camera = tile.camera ? cameras.get(tile.camera) : undefined;
					return camera?.hasReplay === true && visible.has(tile.index);
				})
				.slice(0, MAX_REPLAY_TRACKS),
		[placed, cameras, visible],
	);
	const wantedIndexes = useMemo(() => wanted.map((tile) => tile.index), [wanted]);

	// On a link too slow for all of them, fewer play. The rest wait on their last picture.
	const [shed, setShed] = useState({
		shedder: new Shedder(),
		limit: null as number | null,
		small: false,
	});
	const [moving] = useState(() => new Moving());
	const [cast, setCast] = useState<Cast>({
		key: "",
		page: "",
		playing: [],
		ahead: false,
		late: [],
	});
	const page = `${wantedIndexes.join(",")}|${wall.selected ?? ""}`;
	const castKey = `${page}|${shed.limit ?? ""}`;
	let castNow = cast;
	if (cast.key !== castKey) {
		const now = performance.now();
		const standing = {
			moved: (index: number) => moving.moved(index),
			played: (index: number) => moving.played(index),
		};
		const next = tilesToPlay(cast.playing, wantedIndexes, shed.limit, wall.selected, standing, now);
		// Nobody asked for the tiles the link lets back in, so they can start a few seconds late.
		// That spares the others a wait while the recorder reads them again.
		const ahead = cast.page === page;
		const was = new Set(cast.playing);
		const on = new Set(next);
		const late = ahead
			? [...cast.late.filter((index) => on.has(index)), ...next.filter((index) => !was.has(index))]
			: [];
		castNow = { key: castKey, page, playing: next, ahead, late };
		setCast(castNow);
	}
	const castPlays = castNow.playing;
	const playing = useMemo(() => {
		const on = new Set(castPlays);
		return wanted.filter((tile) => on.has(tile.index));
	}, [wanted, castPlays]);
	const tracks = useMemo(
		() =>
			playing.flatMap((tile) => (tile.camera ? [{ key: tile.index, camera: tile.camera }] : [])),
		[playing],
	);
	const playingIndexes = useMemo(() => new Set(playing.map((tile) => tile.index)), [playing]);
	/** Every camera on the page with a recorder, for the days and the timeline. */
	const scope = useMemo(() => {
		const ids = placed.flatMap((tile) =>
			tile.camera && cameras.get(tile.camera)?.hasReplay ? [tile.camera] : [],
		);
		return [...new Set(ids)];
	}, [placed, cameras]);

	// Like live, big tiles get the big stream. A recorder plays one quality at a time, so all of
	// them have to be big enough, and few enough. Tiles that wait for room still count.
	const quality: Quality = useMemo(() => {
		if (choice !== "auto") return choice;
		if (shed.small) return "sub";
		const scale = window.devicePixelRatio;
		const big = wanted.every((tile) => tile.width * scale >= MAIN_MIN_WIDTH);
		return wanted.length > 0 && wanted.length <= MAIN_CAP && big ? "main" : "sub";
	}, [choice, wanted, shed.small]);
	/** Another choice of quality is another load on the link, so the count starts again. */
	const choose = useCallback((next: QualityChoice) => {
		setChoice(next);
		setShed({ shedder: new Shedder(), limit: null, small: false });
	}, []);

	const paceWall = useRef({ wanted: 0, big: false });
	paceWall.current = { wanted: wanted.length, big: choice === "auto" && quality === "main" };
	const { shedder } = shed;
	const onPace = useCallback(
		(pace: Pace) => {
			if (!shedder.take(pace, performance.now(), paceWall.current)) return;
			setShed({ shedder, limit: shedder.limit, small: shedder.small });
		},
		[shedder],
	);

	const video = useCallback((key: number) => elements.current.get(key) ?? null, []);
	const playback = usePlayback({
		scope,
		tracks,
		restart: "",
		quality,
		at,
		video,
		onPace,
		ahead: castNow.ahead,
	});
	const { day, position, now, paused, rate, seek, toggle, setRate, covered, state } = playback;
	const { stepFrame } = playback;

	// While some tiles wait, the ones that play are watched for movement, which decides who
	// waits next. A wall with room for all of them is not watched at all.
	const castPlaying = useRef(castPlays);
	castPlaying.current = castPlays;
	const watched = shed.limit !== null && !paused;
	useEffect(() => {
		if (!watched) return;
		return watchMoving(moving, () => castPlaying.current, video);
	}, [watched, moving, video]);

	// A tile that joined late looks like one that waits, until its picture plays.
	const lateKey = castNow.late.join(",");
	const lateIndexes = useMemo(
		() => new Set(lateKey === "" ? [] : lateKey.split(",").map(Number)),
		[lateKey],
	);
	const notLate = useCallback((gone: (index: number) => boolean) => {
		setCast((now) => {
			const late = now.late.filter((index) => !gone(index));
			return late.length === now.late.length ? now : { ...now, late };
		});
	}, []);
	useEffect(() => {
		if (lateKey !== "") notLate((index) => covered.get(index) === true);
	}, [lateKey, covered, notLate]);
	useEffect(() => {
		if (lateKey === "") return;
		// One with nothing recorded there says so in the end.
		const timer = setTimeout(() => notLate(() => true), LATE_MS);
		return () => clearTimeout(timer);
	}, [lateKey, notLate]);

	const selectedSlot = wall.selected === null ? null : (wall.slots[wall.selected] ?? null);
	const selectedCamera = selectedSlot ? (cameras.get(selectedSlot) ?? null) : null;
	const videoOf = useCallback(
		(camera: CameraId) => {
			const tile = playing.find((t) => t.camera === camera);
			return tile ? (elements.current.get(tile.index) ?? null) : null;
		},
		[playing],
	);
	const snapshotOf = (video: HTMLVideoElement | null | undefined, name: string) => {
		if (video) saveSnapshot({ video, name, at: day === null ? null : { day, ms: now() } });
	};
	const snapshot = () => {
		if (selectedCamera) snapshotOf(videoOf(selectedCamera.id), selectedCamera.name);
	};
	const mark = (end: "from" | "to") => clip.mark(end, day === null ? null : { day, ms: now() });
	/** A clip defaults to the selected tile, or the wall when none is selected. */
	const clipCamera = selectedCamera?.hasReplay ? selectedCamera : null;
	const wallCameras = useMemo(() => recordedFromSlots(wall.slots, cameras), [wall.slots, cameras]);
	const pageCameras = useMemo(
		() =>
			recordedFromSlots(
				placed.map((tile) => tile.camera),
				cameras,
			),
		[placed, cameras],
	);
	const clipContext: ClipContext = useMemo(
		() => ({
			cameras: [...cameras.values()],
			groups,
			views,
			selected: clipCamera,
			wallName,
			wallCameras,
			pageCameras,
		}),
		[cameras, groups, views, clipCamera, wallName, wallCameras, pageCameras],
	);

	useImperativeHandle(
		controls,
		() => ({
			status: () => ({ day, position: now(), playing: !paused, rate, quality: choice }),
			toggle,
			skip: (ms) => seek(position + ms),
			setRate,
			setQuality: choose,
			step: () => undefined,
			frame: stepFrame,
			find: () => undefined,
			video: videoOf,
		}),
		[day, position, now, paused, rate, choice, toggle, seek, setRate, stepFrame, videoOf, choose],
	);

	const openSelected = useCallback(() => {
		if (selectedCamera?.hasReplay) onOpen(selectedCamera.id);
	}, [selectedCamera, onOpen]);

	/** Counts presses of the bookmark key, each of which opens the panel. */
	const [bookmarkAsked, setBookmarkAsked] = useState(0);
	const dayBookmarks = useMemo(
		() => bookmarksOn(bookmarks.list, day, scope),
		[bookmarks.list, day, scope],
	);

	const stills = clipCamera ? () => onFind(clipCamera.id, "stills") : undefined;
	const movement = clipCamera ? () => onFind(clipCamera.id, "movement") : undefined;

	usePlaybackKeys(playback, {
		t: stills,
		m: movement,
		k: () => setBookmarkAsked((count) => count + 1),
		s: snapshot,
		i: () => mark("from"),
		o: () => mark("to"),
		Enter: openSelected,
		Escape: onClose,
	});

	const waiting = state === "opening" || state === "buffering";
	/** Tiles that would play with a faster link. */
	const waitingIndexes = useMemo(
		() => new Set(wantedIndexes.filter((index) => !playingIndexes.has(index))),
		[wantedIndexes, playingIndexes],
	);
	const noteFor = (index: number, camera: PublicCamera | null): TileNote => {
		if (camera === null) return null;
		if (!camera.hasReplay) return "No recorder linked";
		if (!playingIndexes.has(index)) {
			if (!visible.has(index)) return null;
			return waitingIndexes.has(index)
				? "Waiting on a slow connection"
				: "Too many to play at once";
		}
		const here = covered.get(index);
		if (here) return null;
		if (lateIndexes.has(index)) return "Waiting on a slow connection";
		return waiting || here === undefined ? "Fetching video" : "Nothing recorded at this moment";
	};
	const anyRecorded = placed.some((tile) => tile.camera && cameras.get(tile.camera)?.hasReplay);
	const wallNote =
		placed.length > 0 && !anyRecorded
			? "Nothing on this page has a recorder linked."
			: playback.failed || state === "ended"
				? playback.note
				: null;

	return (
		<section
			className="replay replay-wall"
			aria-label="Recordings from the wall"
			data-menu={menuId.replay}
		>
			<div ref={grid} className={compact ? "replay-grid replay-grid-scroll" : "replay-grid"}>
				{view && (
					<div className={`wall-box wall-${fit}`} style={gridStyle(view)}>
						{placed.map((tile) => {
							const camera = tile.camera ? (cameras.get(tile.camera) ?? null) : null;
							return (
								<div
									key={tile.index}
									className="cell"
									style={{ gridColumn: tile.column, gridRow: tile.row }}
								>
									<ReplayTile
										index={tile.index}
										camera={camera}
										note={noteFor(tile.index, camera)}
										dim={covered.get(tile.index) === false}
										held={waitingIndexes.has(tile.index) || lateIndexes.has(tile.index)}
										selected={wall.selected === tile.index}
										register={register}
										onScreen={onScreen}
										onSelect={() => onSelect(wall.selected === tile.index ? null : tile.index)}
										onOpen={() => {
											if (camera?.hasReplay) onOpen(camera.id);
										}}
										onSnapshot={() => {
											if (camera) snapshotOf(elements.current.get(tile.index), camera.name);
										}}
									/>
								</div>
							);
						})}
					</div>
				)}
				{wallNote && (
					<div className="replay-wall-note">
						<PlaybackNote playback={{ ...playback, note: wallNote }} />
					</div>
				)}
			</div>
			<Timeline
				spans={playback.spans}
				position={position}
				zoom={zoom}
				wide={wide}
				marks={clip.marks?.day === day ? clip.marks : null}
				bookmarks={dayBookmarks}
				onSeek={seek}
			/>
			<ClipBar
				clip={clip}
				day={day}
				context={clipContext}
				onSave={(target) => {
					// A wall plays small pictures to save bandwidth. A clip is worth the big one.
					clip.save(target, choice === "sub" ? "sub" : "main");
				}}
			/>
			<ReplayBar
				playback={playback}
				zoom={zoom}
				onZoom={setZoom}
				quality={
					choice === "auto" ? `Auto ${quality === "main" ? "HD" : "SD"}` : CHOICE_TEXT[choice]
				}
				onQuality={() => choose(NEXT_CHOICE[choice])}
				clock
				onMark={mark}
				onSnapshot={selectedCamera?.hasReplay ? snapshot : null}
				stills={stills ? { open: false, toggle: stills } : null}
				movement={movement ? { open: false, toggle: movement } : null}
				bookmarks={
					<BookmarksMenu
						tool={bookmarks}
						cameras={cameras}
						camera={clipCamera}
						moment={() => (day === null ? null : { day, ms: now() })}
						openOn={bookmarkAsked}
						onGo={onBookmark}
					/>
				}
				closeLabel="Leave playback"
				onClose={onClose}
			/>
		</section>
	);
}
