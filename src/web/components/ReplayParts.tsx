import {
	CalendarDays,
	Camera as CameraIcon,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Images,
	Pause,
	Play,
	RotateCcw,
	RotateCw,
	ScanSearch,
	Scissors,
	StepBack,
	StepForward,
	X,
} from "lucide-react";
import {
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type Bookmark,
	type CameraId,
	MAX_CLIP_CAMERAS,
	type PublicCamera,
	REPLAY_RATES,
	type Span,
} from "@/shared/schema";
import { Menu } from "@/web/components/ui";
import { bookmarkNear } from "@/web/lib/bookmarks";
import {
	type ClipContext,
	type ClipMarks,
	type ClipScope,
	type ClipScopeOption,
	type ClipTarget,
	type ClipTool,
	clipScopeChoices,
	clipState,
	defaultClipScope,
	resolveClipTarget,
	sameClipScope,
} from "@/web/lib/clip";
import { rateName, rateText, stepRate } from "@/web/lib/frames";
import { keysTaken } from "@/web/lib/hooks";
import { type Move, marksOf } from "@/web/lib/motion";
import type { Playback } from "@/web/lib/playback";
import {
	barsIn,
	clockText,
	dayText,
	fractionOf,
	monthCells,
	msAt,
	SKIP_MS,
	stepDay,
	ticksIn,
	timelineWindow,
	ZOOM_HOURS,
	type ZoomHours,
} from "@/web/lib/timeline";

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
/** How near the pointer has to come to a bookmark's line to mean it. */
const BOOKMARK_REACH_PX = 7;

function CalendarPanel({
	days,
	day,
	onPick,
}: {
	days: readonly string[];
	day: string;
	onPick: (day: string) => void;
}) {
	const [year = 2000, month = 1] = day.split("-").map(Number);
	const [shown, setShown] = useState({ year, month });
	const recorded = useMemo(() => new Set(days), [days]);
	const cells = monthCells(shown.year, shown.month, recorded);
	const turn = (delta: number) =>
		setShown(({ year: y, month: m }) => {
			const next = new Date(y, m - 1 + delta, 1);
			return { year: next.getFullYear(), month: next.getMonth() + 1 };
		});
	const title = new Date(shown.year, shown.month - 1, 1).toLocaleDateString([], {
		month: "long",
		year: "numeric",
	});
	return (
		<div className="replay-calendar">
			<div className="replay-calendar-head">
				<button type="button" className="tool" aria-label="Previous month" onClick={() => turn(-1)}>
					<ChevronLeft size={16} />
				</button>
				<span>{title}</span>
				<button type="button" className="tool" aria-label="Next month" onClick={() => turn(1)}>
					<ChevronRight size={16} />
				</button>
			</div>
			<div className="replay-calendar-grid">
				{WEEKDAYS.map((name) => (
					<span key={name} className="replay-weekday">
						{name}
					</span>
				))}
				{cells.map((cell, i) =>
					cell ? (
						<button
							key={cell.day}
							type="button"
							className={cell.day === day ? "replay-date replay-date-on" : "replay-date"}
							disabled={!cell.recorded}
							onClick={() => onPick(cell.day)}
						>
							{cell.date}
						</button>
					) : (
						// biome-ignore lint/suspicious/noArrayIndexKey: blanks never move
						<span key={`blank-${i}`} />
					),
				)}
			</div>
		</div>
	);
}

export function Timeline({
	spans,
	position,
	zoom,
	wide,
	marks,
	moves = [],
	bookmarks = [],
	onSeek,
}: {
	spans: readonly Span[];
	position: number;
	zoom: ZoomHours;
	wide: boolean;
	/** The clip being marked, if it is on this day. */
	marks: ClipMarks | null;
	/** Where a search found movement. */
	moves?: readonly Move[];
	/** This day's bookmarks for the cameras on show. */
	bookmarks?: readonly Bookmark[];
	onSeek: (ms: number) => void;
}) {
	const bar = useRef<HTMLDivElement>(null);
	const [hover, setHover] = useState<number | null>(null);
	const [dragging, setDragging] = useState(false);
	// A drag holds the window still, or the bar would slide away under the pointer.
	const frozen = useRef(timelineWindow(position, zoom));
	if (!dragging) frozen.current = timelineWindow(position, zoom);
	const window = frozen.current;

	const fractionAt = (event: ReactPointerEvent) => {
		const box = bar.current?.getBoundingClientRect();
		return box ? (event.clientX - box.left) / box.width : 0;
	};
	/** The bookmark the pointer is on, which a click then lands on to the millisecond. */
	const bookmarkAt = (ms: number) => {
		const width = bar.current?.clientWidth ?? 0;
		if (width === 0) return null;
		return bookmarkNear(bookmarks, ms, ((window.end - window.start) * BOOKMARK_REACH_PX) / width);
	};
	const bars = barsIn(spans, window);
	const pointed = hover === null ? null : bookmarkAt(hover);
	const head = fractionOf(pointed?.ms ?? hover ?? position, window);
	const clipFrom = marks?.from ?? marks?.to ?? null;
	const clipTo = marks?.to ?? marks?.from ?? null;
	const [clip] =
		clipFrom === null || clipTo === null ? [] : barsIn([[clipFrom, clipTo + 1]], window);
	return (
		<div
			ref={bar}
			className="replay-timeline"
			role="slider"
			tabIndex={0}
			aria-label="Time of day"
			aria-valuemin={0}
			aria-valuemax={86400}
			aria-valuenow={Math.floor(position / 1000)}
			aria-valuetext={clockText(position)}
			onPointerDown={(event) => {
				event.currentTarget.setPointerCapture(event.pointerId);
				setDragging(true);
				setHover(msAt(fractionAt(event), window));
			}}
			onPointerMove={(event) => setHover(msAt(fractionAt(event), window))}
			onPointerUp={(event) => {
				setDragging(false);
				const ms = msAt(fractionAt(event), window);
				onSeek(bookmarkAt(ms)?.ms ?? ms);
			}}
			onPointerCancel={() => setDragging(false)}
			onPointerLeave={() => {
				if (!dragging) setHover(null);
			}}
		>
			<div className="replay-track">
				{bars.map((item) => (
					<span
						key={item.left}
						className="replay-span"
						style={{ left: `${item.left * 100}%`, width: `${item.width * 100}%` }}
					/>
				))}
				{barsIn(marksOf(moves, window), window).map((item) => (
					<span
						key={item.left}
						className="replay-move"
						style={{ left: `${item.left * 100}%`, width: `${item.width * 100}%` }}
					/>
				))}
				{clip && (
					<span
						className="replay-clip"
						style={{ left: `${clip.left * 100}%`, width: `${clip.width * 100}%` }}
					/>
				)}
				{bookmarks
					.filter((item) => item.ms >= window.start && item.ms <= window.end)
					.map((item) => (
						<span
							key={item.id}
							className="replay-bookmark"
							style={{ left: `${fractionOf(item.ms, window) * 100}%` }}
						/>
					))}
			</div>
			{ticksIn(window, wide).map((tick) => (
				<span key={tick.ms} className="replay-tick" style={{ left: `${tick.left * 100}%` }}>
					{tick.label}
				</span>
			))}
			<span className="replay-head" style={{ left: `${fractionOf(position, window) * 100}%` }} />
			{hover !== null && (
				<span className="replay-hover" style={{ left: `${head * 100}%` }}>
					{pointed ? `${clockText(pointed.ms)} ${pointed.note || "Bookmark"}` : clockText(hover)}
				</span>
			)}
		</div>
	);
}

/** The notice over a picture or a wall: a wait, or a failure with a way to try again. */
export function PlaybackNote({ playback }: { playback: Playback }) {
	if (!playback.note) return null;
	return (
		<div className={playback.failed ? "picture-note picture-note-lost" : "picture-note"}>
			{playback.note}
			{playback.canRetry && (
				<button type="button" className="button button-quiet" onClick={playback.retry}>
					Try again
				</button>
			)}
		</div>
	);
}

function ClipScopePanel({
	ctx,
	scope,
	target,
	onScope,
	onClose,
}: {
	ctx: ClipContext;
	scope: ClipScope | null;
	target: ClipTarget;
	onScope: (next: ClipScope) => void;
	onClose: () => void;
}) {
	const choices = useMemo(() => clipScopeChoices(ctx), [ctx]);
	const active = scope ?? defaultClipScope(ctx);
	const [picking, setPicking] = useState(false);
	const [filter, setFilter] = useState("");

	const choose = (next: ClipScope) => {
		onScope(next);
		onClose();
	};

	const openPick = () => {
		if (scope?.kind !== "pick") {
			onScope({ kind: "pick", cameras: target.cameras.map((c) => c.id) });
		}
		setPicking(true);
	};

	const picked = useMemo(
		() => new Set(scope?.kind === "pick" ? scope.cameras : target.cameras.map((c) => c.id)),
		[scope, target.cameras],
	);

	const setPicked = (next: Iterable<CameraId>) => {
		const wanted = new Set(next);
		onScope({
			kind: "pick",
			cameras: choices.recorded.filter((c) => wanted.has(c.id)).map((c) => c.id),
		});
	};

	const toggleCamera = (id: CameraId) => {
		const next = new Set(picked);
		if (!next.delete(id)) next.add(id);
		setPicked(next);
	};

	const toggleGroup = (cameras: readonly PublicCamera[]) => {
		const allOn = cameras.every((c) => picked.has(c.id));
		const next = new Set(picked);
		for (const camera of cameras) {
			if (allOn) next.delete(camera.id);
			else next.add(camera.id);
		}
		setPicked(next);
	};

	if (picking) {
		const query = filter.trim().toLowerCase();
		const shown =
			query === ""
				? choices.recorded
				: choices.recorded.filter((c) => c.name.toLowerCase().includes(query));
		const grouped = ctx.groups.length > 0;
		const sections: { key: string; title: string; cameras: PublicCamera[] }[] = [];
		if (grouped) {
			for (const group of ctx.groups) {
				const list = shown.filter((c) => c.groupId === group.id);
				if (list.length > 0) sections.push({ key: group.id, title: group.name, cameras: list });
			}
			const ungrouped = shown.filter((c) => c.groupId === null);
			if (ungrouped.length > 0) {
				sections.push({ key: "ungrouped", title: "Ungrouped", cameras: ungrouped });
			}
		} else if (shown.length > 0) {
			sections.push({ key: "all", title: "", cameras: shown });
		}
		const wallDiffers =
			ctx.wallCameras.length > 0 && ctx.wallCameras.length < choices.recorded.length;
		const overLimit = picked.size > MAX_CLIP_CAMERAS;

		return (
			<div className="clip-scope clip-scope-pick">
				<div className="clip-pick-head">
					<button
						type="button"
						className="clip-pick-back"
						aria-label="Back to scopes"
						onClick={() => setPicking(false)}
					>
						<ChevronLeft size={15} />
						Back
					</button>
					<span className={overLimit ? "clip-pick-count clip-pick-over" : "clip-pick-count"}>
						{picked.size} of {choices.recorded.length}
						{choices.recorded.length > MAX_CLIP_CAMERAS && ` (max ${MAX_CLIP_CAMERAS})`}
					</span>
				</div>
				<div className="clip-pick-quick">
					{wallDiffers && (
						<button
							type="button"
							className="chip"
							onClick={() => setPicked(ctx.wallCameras.map((c) => c.id))}
						>
							This wall
						</button>
					)}
					<button
						type="button"
						className="chip"
						onClick={() => setPicked(choices.recorded.slice(0, MAX_CLIP_CAMERAS).map((c) => c.id))}
					>
						{choices.recorded.length > MAX_CLIP_CAMERAS ? `First ${MAX_CLIP_CAMERAS}` : "All"}
					</button>
					<button
						type="button"
						className="chip"
						disabled={picked.size === 0}
						onClick={() => setPicked([])}
					>
						None
					</button>
				</div>
				{choices.recorded.length >= 10 && (
					<input
						className="field clip-pick-filter"
						type="search"
						aria-label="Find a camera"
						placeholder="Find a camera"
						value={filter}
						onChange={(event) => setFilter(event.target.value)}
					/>
				)}
				<div className="clip-pick-list">
					{sections.length === 0 ? (
						<p className="clip-scope-empty">No cameras match</p>
					) : (
						sections.map((section) => (
							<div key={section.key} className="clip-pick-section">
								{section.title !== "" && (
									<button
										type="button"
										className="clip-pick-group"
										onClick={() => toggleGroup(section.cameras)}
									>
										<span>{section.title}</span>
										<span className="clip-scope-count">
											{section.cameras.filter((c) => picked.has(c.id)).length}/
											{section.cameras.length}
										</span>
									</button>
								)}
								{section.cameras.map((camera) => (
									<label key={camera.id} className="clip-pick-row">
										<input
											type="checkbox"
											checked={picked.has(camera.id)}
											onChange={() => toggleCamera(camera.id)}
										/>
										<span>{camera.name}</span>
									</label>
								))}
							</div>
						))
					)}
				</div>
				<div className="clip-pick-foot">
					<button type="button" className="clip-pick-done" onClick={onClose}>
						Done
					</button>
				</div>
			</div>
		);
	}

	const renderOption = (option: ClipScopeOption, key: string) => {
		const on = sameClipScope(active, option.scope);
		return (
			<button
				key={key}
				type="button"
				className={on ? "clip-scope-row clip-scope-on" : "clip-scope-row"}
				onClick={() => choose(option.scope)}
			>
				<span className="clip-scope-mark" aria-hidden="true">
					{on && <Check size={14} />}
				</span>
				<span className="clip-scope-name">{option.label}</span>
				<span className="clip-scope-count">{option.count}</span>
			</button>
		);
	};

	const customActive = active.kind === "pick";
	return (
		<div className="clip-scope" role="menu" aria-label="Save clips from">
			{choices.current.map((option, i) => renderOption(option, `cur-${option.scope.kind}-${i}`))}
			{choices.groups.length > 0 && (
				<>
					<div className="clip-scope-head">Groups</div>
					{choices.groups.map((option) =>
						renderOption(
							option,
							`grp-${option.scope.kind === "group" ? (option.scope.id ?? "ungrouped") : option.label}`,
						),
					)}
				</>
			)}
			{choices.views.length > 0 && (
				<>
					<div className="clip-scope-head">Saved views</div>
					{choices.views.map((option) =>
						renderOption(
							option,
							`view-${option.scope.kind === "view" ? option.scope.id : option.label}`,
						),
					)}
				</>
			)}
			{choices.recorded.length > 1 && (
				<>
					<div className="clip-scope-rule" />
					<button
						type="button"
						className={customActive ? "clip-scope-row clip-scope-on" : "clip-scope-row"}
						onClick={openPick}
					>
						<span className="clip-scope-mark" aria-hidden="true">
							{customActive && <Check size={14} />}
						</span>
						<span className="clip-scope-name">Pick cameras…</span>
						<span className="clip-scope-count">
							{customActive ? `${target.cameras.length}` : ""}
							<ChevronRight size={14} />
						</span>
					</button>
				</>
			)}
		</div>
	);
}

/** The clip being marked, and the way to save it. Shows once there is a mark on this day. */
export function ClipBar({
	clip,
	day,
	context,
	onSave,
}: {
	clip: ClipTool;
	day: string | null;
	context: ClipContext;
	onSave: (target: ClipTarget) => void;
}) {
	const { marks, saving, savingCount, scope } = clip;
	if (!marks || marks.day !== day) return null;
	const state = clipState(marks);
	const target = resolveClipTarget(scope, context);
	const recordedCount = context.cameras.filter((c) => c.hasReplay).length;
	const hasPicker = recordedCount > 1;
	const count = target.cameras.length;
	const empty = count === 0;
	const tooMany = count > MAX_CLIP_CAMERAS;
	const saveLabel = saving
		? savingCount > 1
			? `Saving ${savingCount} clips`
			: "Saving clip"
		: count > 1
			? `Save ${count} clips`
			: "Save clip";
	const chipText =
		count > 1 && scope?.kind !== "pick" ? `${target.label} (${count})` : target.label;

	return (
		<div className="clip-bar">
			<Scissors size={15} aria-hidden="true" />
			<span className="clip-text">
				{state.text}
				{!hasPicker && count === 1 && state.ready && ` from ${target.label}`}
				{state.ready && empty && ". Pick a camera to save."}
				{state.ready && tooMany && `. At most ${MAX_CLIP_CAMERAS} cameras at once.`}
			</span>
			{hasPicker && (
				<Menu
					label={`Save from: ${chipText}. Change cameras.`}
					align="end"
					active={scope !== null}
					button={
						<span className="clip-scope-trigger">
							<span>{chipText}</span>
							<ChevronDown size={14} aria-hidden="true" />
						</span>
					}
				>
					{(close) => (
						<ClipScopePanel
							ctx={context}
							scope={scope}
							target={target}
							onScope={clip.setScope}
							onClose={close}
						/>
					)}
				</Menu>
			)}
			<button
				type="button"
				className="button button-primary"
				disabled={!state.ready || empty || tooMany || saving}
				onClick={() => onSave(target)}
			>
				{saveLabel}
			</button>
			<button type="button" className="button button-quiet" onClick={clip.clear}>
				{saving ? "Cancel" : "Clear"}
			</button>
		</div>
	);
}

/** The controls under playback: day, transport, speed and zoom, then whatever the view adds. */
export function ReplayBar({
	playback,
	zoom,
	onZoom,
	quality,
	onQuality,
	clock,
	onMark,
	onSnapshot,
	stills,
	movement,
	bookmarks,
	closeLabel,
	onClose,
	children,
}: {
	playback: Playback;
	zoom: ZoomHours;
	onZoom: (zoom: ZoomHours) => void;
	/** What the picture quality chip says, and what pressing it does. */
	quality: string;
	onQuality: () => void;
	/** Shows the day and time in the bar, for a view with no stamp on its picture. */
	clock: boolean;
	onMark: (end: "from" | "to") => void;
	onSnapshot: (() => void) | null;
	/** Null on a wall with no tile selected, because stills are one camera's. */
	stills: { open: boolean; toggle: () => void } | null;
	/** The search for movement, null in the same case. */
	movement: { open: boolean; toggle: () => void } | null;
	/** The bookmark button and its panel. */
	bookmarks: ReactNode;
	closeLabel: string;
	onClose: () => void;
	children?: ReactNode;
}) {
	const { day, days, position, paused } = playback;
	return (
		<div className="replay-bar">
			<span className="replay-group">
				<button
					type="button"
					className="tool"
					aria-label="Previous day"
					title="Previous day with footage"
					disabled={day === null || stepDay(days, day, -1) === null}
					onClick={() => day && playback.changeDay(stepDay(days, day, -1))}
				>
					<ChevronLeft size={17} />
				</button>
				<Menu label="Pick a day" align="start" button={<CalendarDays size={17} />}>
					{(close) =>
						day && (
							<CalendarPanel
								days={days}
								day={day}
								onPick={(picked) => {
									close();
									playback.changeDay(picked);
								}}
							/>
						)
					}
				</Menu>
				<button
					type="button"
					className="tool"
					aria-label="Next day"
					title="Next day with footage"
					disabled={day === null || stepDay(days, day, 1) === null}
					onClick={() => day && playback.changeDay(stepDay(days, day, 1))}
				>
					<ChevronRight size={17} />
				</button>
			</span>
			{clock && (
				<time className="replay-clock">
					{day ? dayText(day) : ""} {clockText(position)}
				</time>
			)}
			<span className="replay-group replay-transport">
				<button
					type="button"
					className="tool"
					aria-label="Back 10 seconds"
					title="Back 10 seconds (Left)"
					onClick={() => playback.seek(position - SKIP_MS)}
				>
					<RotateCcw size={17} />
				</button>
				<button
					type="button"
					className="tool"
					aria-label="Previous picture"
					title="One picture back (,)"
					onClick={() => playback.stepFrame(-1)}
				>
					<StepBack size={17} />
				</button>
				<button
					type="button"
					className="replay-play"
					aria-label={paused ? "Play" : "Pause"}
					title="Play or pause (Space)"
					onClick={playback.toggle}
				>
					{paused ? <Play size={20} /> : <Pause size={20} />}
				</button>
				<button
					type="button"
					className="tool"
					aria-label="Next picture"
					title="One picture forward (.)"
					onClick={() => playback.stepFrame(1)}
				>
					<StepForward size={17} />
				</button>
				<button
					type="button"
					className="tool"
					aria-label="Forward 10 seconds"
					title="Forward 10 seconds (Right)"
					onClick={() => playback.seek(position + SKIP_MS)}
				>
					<RotateCw size={17} />
				</button>
			</span>
			<Menu
				label={`Playback speed: ${rateName(playback.rate)}. Change it (< and >).`}
				align="start"
				active={playback.rate !== 1}
				button={<span className="replay-rate">{rateText(playback.rate)}</span>}
			>
				{(close) => (
					<fieldset className="replay-rates" aria-label="Playback speed">
						{REPLAY_RATES.map((value) => (
							<button
								key={value}
								type="button"
								className={value === playback.rate ? "chip chip-on" : "chip"}
								aria-label={rateName(value)}
								aria-pressed={value === playback.rate}
								onClick={() => {
									close();
									playback.setRate(value);
								}}
							>
								{rateText(value)}
							</button>
						))}
					</fieldset>
				)}
			</Menu>
			<fieldset className="replay-group" aria-label="Timeline zoom">
				{ZOOM_HOURS.map((hours) => (
					<button
						key={hours}
						type="button"
						className={hours === zoom ? "chip chip-on" : "chip"}
						onClick={() => onZoom(hours)}
					>
						{hours} h
					</button>
				))}
			</fieldset>
			<fieldset className="replay-group" aria-label="Clip">
				<Scissors size={15} aria-hidden="true" />
				<button
					type="button"
					className="chip"
					title="Start a clip at this moment (I)"
					onClick={() => onMark("from")}
				>
					Start
				</button>
				<button
					type="button"
					className="chip"
					title="End the clip at this moment (O)"
					onClick={() => onMark("to")}
				>
					End
				</button>
			</fieldset>
			<span className="topbar-gap" />
			{children}
			<span className="replay-group">
				<button
					type="button"
					className="chip"
					title="Picture quality"
					aria-label={`Picture quality: ${quality}. Change it.`}
					onClick={onQuality}
				>
					{quality}
				</button>
				{bookmarks}
				{stills && (
					<button
						type="button"
						className={stills.open ? "tool tool-on" : "tool"}
						aria-label="Look through stills"
						aria-pressed={stills.open}
						title="Look through stills to find a moment (T)"
						onClick={stills.toggle}
					>
						<Images size={17} />
					</button>
				)}
				{movement && (
					<button
						type="button"
						className={movement.open ? "tool tool-on" : "tool"}
						aria-label="Find movement"
						aria-pressed={movement.open}
						title="Find when something moved (M)"
						onClick={movement.toggle}
					>
						<ScanSearch size={17} />
					</button>
				)}
				{onSnapshot && (
					<button
						type="button"
						className="tool"
						aria-label="Save a snapshot"
						title="Save a snapshot (S)"
						onClick={onSnapshot}
					>
						<CameraIcon size={17} />
					</button>
				)}
				<button
					type="button"
					className="tool"
					aria-label={closeLabel}
					title={`${closeLabel} (Esc)`}
					onClick={onClose}
				>
					<X size={17} />
				</button>
			</span>
		</div>
	);
}

/**
 * Space, Left and Right, comma and full stop for one picture back and forward, and the two
 * angle brackets for slower and faster, plus whatever else the view hands in.
 */
export function usePlaybackKeys(
	playback: Playback,
	keys: Record<string, (() => void) | undefined>,
): void {
	const { toggle, seek, position, stepFrame, rate, setRate } = playback;
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (keysTaken(event)) return;
			// Space presses the still or the moment that has the focus, the way it does on any button.
			const pressed = ".stills button, .movement-bar button";
			if (event.key === " " && document.activeElement?.closest(pressed)) return;
			const run = keys[event.key];
			if (run) run();
			else if (event.key === " ") toggle();
			else if (event.key === "ArrowLeft") seek(position - SKIP_MS);
			else if (event.key === "ArrowRight") seek(position + SKIP_MS);
			else if (event.key === ",") stepFrame(-1);
			else if (event.key === ".") stepFrame(1);
			else if (event.key === "<") setRate(stepRate(rate, -1));
			else if (event.key === ">") setRate(stepRate(rate, 1));
			else return;
			event.preventDefault();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [toggle, seek, position, stepFrame, rate, setRate, keys]);
}
