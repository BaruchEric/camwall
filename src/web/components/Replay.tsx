import { SkipBack, SkipForward } from "lucide-react";
import {
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import type { QualityChoice } from "@/shared/quality";
import type { CameraId, DayRange, PublicCamera, Quality, ReplayRate } from "@/shared/schema";
import {
	ClipBar,
	PlaybackNote,
	ReplayBar,
	Timeline,
	usePlaybackKeys,
} from "@/web/components/ReplayParts";
import { StillsSheet } from "@/web/components/StillsSheet";
import { ZoomBadge } from "@/web/components/ZoomBadge";
import type { ClipTool } from "@/web/lib/clip";
import { useMedia } from "@/web/lib/hooks";
import type { ReplayStatus } from "@/web/lib/menus";
import { usePlayback } from "@/web/lib/playback";
import { saveSnapshot } from "@/web/lib/snapshot";
import {
	clockText,
	dayText,
	type Moment,
	timelineWindow,
	type ZoomHours,
} from "@/web/lib/timeline";
import { menuId } from "@/web/lib/wall";
import { useZoom } from "@/web/lib/zoom";

/** What the rest of the page may do to playback: its menus, mostly. */
export type ReplayControls = {
	status: () => ReplayStatus;
	toggle: () => void;
	skip: (ms: number) => void;
	setRate: (rate: ReplayRate) => void;
	setQuality: (quality: QualityChoice) => void;
	step: (delta: 1 | -1) => void;
	/** Opens or closes the stills, where the view has them. */
	stills: () => void;
	/** The picture of that camera, if playback shows it. */
	video: (camera: CameraId) => HTMLVideoElement | null;
};

/** What the timeline shows, which is what the stills open on. */
function timelineRange(position: number, zoom: ZoomHours): DayRange {
	const { start, end } = timelineWindow(position, zoom);
	return { from: Math.round(start), to: Math.round(end) };
}

/** One camera's recordings, filling the screen. */
export function ReplayView({
	camera,
	cameras,
	at,
	clip,
	stillsFirst,
	controls,
	onCamera,
	onClose,
}: {
	camera: CameraId;
	/** What the camera steps go through: the wall's cameras with recordings. */
	cameras: readonly PublicCamera[];
	/** Where to open, from a link or the wall. Null opens just before the newest footage. */
	at: Moment | null;
	clip: ClipTool;
	/** Opens on the stills instead of the picture. */
	stillsFirst: boolean;
	controls?: Ref<ReplayControls>;
	onCamera: (camera: CameraId) => void;
	onClose: () => void;
}) {
	const video = useRef<HTMLVideoElement>(null);
	const picture = useRef<HTMLDivElement>(null);
	const [quality, setQuality] = useState<Quality>("main");
	const [zoom, setZoom] = useState<ZoomHours>(24);
	/** The stretches looked at in stills, each inside the one before. Empty shows the picture. */
	const [looks, setLooks] = useState<readonly DayRange[]>(() =>
		stillsFirst ? [timelineRange(at?.ms ?? 0, 24)] : [],
	);
	const look = looks.at(-1);
	const {
		zoom: picked,
		style,
		reset,
	} = useZoom({ box: picture, enabled: look === undefined, picture: camera });
	const wide = useMedia("(min-width: 900px)");
	const scope = useMemo(() => [camera], [camera]);
	const tracks = useMemo(() => [{ key: 0, camera }], [camera]);
	const element = useCallback(() => video.current, []);
	// Stepping to another camera starts a new connection, so the old picture never lingers.
	const player = usePlayback({ scope, tracks, restart: camera, quality, at, video: element });
	const { day, position, now, paused, rate, state, setRate } = player;

	const { toggle: togglePicture, seek: seekPicture } = player;
	/** True when the stills stopped the picture, so closing them starts it again. */
	const stopped = useRef(false);
	// Nobody watches the picture behind the stills, and it would play on past what they show.
	useEffect(() => {
		if (!look || state !== "playing") return;
		stopped.current = true;
		togglePicture();
	}, [look, state, togglePicture]);

	const closeStills = useCallback(() => {
		setLooks([]);
		if (stopped.current && state === "paused") togglePicture();
		stopped.current = false;
	}, [state, togglePicture]);
	const toggleStills = useCallback(() => {
		if (look) closeStills();
		else setLooks([timelineRange(position, zoom)]);
	}, [look, closeStills, position, zoom]);
	const widen = () => setLooks((current) => current.slice(0, -1));
	const playFrom = (ms: number) => {
		seekPicture(ms);
		stopped.current = true;
		closeStills();
	};
	// Moving or starting the picture from the bar, the timeline or a key shows it again.
	const seek = useCallback(
		(ms: number) => {
			seekPicture(ms);
			closeStills();
		},
		[seekPicture, closeStills],
	);
	const toggle = useCallback(() => {
		stopped.current = false;
		setLooks([]);
		togglePicture();
	}, [togglePicture]);
	const playback = { ...player, seek, toggle };

	const here = cameras.findIndex((c) => c.id === camera);
	const name = cameras[here]?.name ?? "Camera";

	const stepCamera = useCallback(
		(delta: 1 | -1) => {
			const next = cameras[(here + delta + cameras.length) % cameras.length];
			if (next && next.id !== camera) onCamera(next.id);
		},
		[cameras, here, camera, onCamera],
	);

	const snapshot = useCallback(() => {
		const at = day === null ? null : { day, ms: now() };
		if (video.current) saveSnapshot({ video: video.current, name, at });
	}, [name, day, now]);
	const mark = (end: "from" | "to") => clip.mark(end, day === null ? null : { day, ms: now() });

	useImperativeHandle(
		controls,
		() => ({
			status: () => ({ day, position: now(), playing: !paused, rate, quality }),
			toggle,
			skip: (ms) => seek(position + ms),
			setRate,
			setQuality: (choice) => setQuality(choice === "sub" ? "sub" : "main"),
			step: stepCamera,
			stills: toggleStills,
			video: (id) => (id === camera ? video.current : null),
		}),
		[
			camera,
			day,
			position,
			now,
			paused,
			rate,
			quality,
			toggle,
			seek,
			setRate,
			stepCamera,
			toggleStills,
		],
	);

	usePlaybackKeys(playback, {
		"[": () => stepCamera(-1),
		"]": () => stepCamera(1),
		s: look ? undefined : snapshot,
		i: () => mark("from"),
		o: () => mark("to"),
		t: toggleStills,
		Escape: looks.length > 1 ? widen : look ? closeStills : onClose,
	});

	return (
		<section className="replay" aria-label={`Recordings from ${name}`} data-menu={menuId.replay}>
			<div
				ref={picture}
				className="replay-picture picture-zoom"
				hidden={look !== undefined}
				data-zoomed={picked.scale > 1 ? "" : undefined}
			>
				<video ref={video} muted playsInline aria-label={name} style={style} onClick={toggle} />
				<ZoomBadge zoom={picked} onReset={reset} />
				<PlaybackNote playback={playback} />
				<div className="replay-stamp">
					<span>{name}</span>
					<time>
						{day ? dayText(day) : ""} {clockText(position)}
					</time>
				</div>
			</div>
			{look && (
				<StillsSheet
					camera={camera}
					name={name}
					day={day}
					range={look}
					position={position}
					onNarrow={(range) => setLooks((current) => [...current, range])}
					onWiden={looks.length > 1 ? widen : null}
					onPlay={playFrom}
					onClose={closeStills}
				/>
			)}
			<Timeline
				spans={playback.spans}
				position={position}
				zoom={zoom}
				wide={wide}
				marks={clip.marks?.day === day ? clip.marks : null}
				onSeek={seek}
			/>
			<ClipBar
				clip={clip}
				day={day}
				camera={name}
				onSave={() => clip.save({ id: camera, name }, quality)}
			/>
			<ReplayBar
				playback={playback}
				zoom={zoom}
				onZoom={setZoom}
				quality={quality === "main" ? "HD" : "SD"}
				onQuality={() => setQuality(quality === "main" ? "sub" : "main")}
				clock={false}
				onMark={mark}
				onSnapshot={look ? null : snapshot}
				stills={{ open: look !== undefined, toggle: toggleStills }}
				closeLabel="Back to the wall"
				onClose={onClose}
			>
				<span className="replay-group">
					<button
						type="button"
						className="tool"
						aria-label="Previous camera, same moment"
						title="Previous camera, same moment ([)"
						onClick={() => stepCamera(-1)}
					>
						<SkipBack size={17} />
					</button>
					<select
						className="field replay-camera"
						aria-label="Camera"
						value={camera}
						onChange={(event) => {
							const next = cameras.find((c) => c.id === event.target.value);
							if (next) onCamera(next.id);
						}}
					>
						{cameras.map((item) => (
							<option key={item.id} value={item.id}>
								{item.name}
							</option>
						))}
					</select>
					<button
						type="button"
						className="tool"
						aria-label="Next camera, same moment"
						title="Next camera, same moment (])"
						onClick={() => stepCamera(1)}
					>
						<SkipForward size={17} />
					</button>
				</span>
			</ReplayBar>
		</section>
	);
}
