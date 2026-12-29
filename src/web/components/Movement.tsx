import { ChevronLeft, ChevronRight, ScanSearch, X } from "lucide-react";
import {
	memo,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from "react";
import { MOTION_CELLS, MOTION_COLS, MOTION_ROWS } from "@/shared/motion";
import { lengthText } from "@/web/lib/clip";
import { useSize } from "@/web/lib/hooks";
import {
	type Area,
	areaBetween,
	hasCell,
	isWhole,
	type Move,
	type Movement,
	restless,
	type Search,
} from "@/web/lib/motion";
import { rangeText } from "@/web/lib/stills";
import { clockText } from "@/web/lib/timeline";

/** A press that moves this far draws a box. Any less is a click, which plays or pauses. */
const DRAG_PX = 6;
const CELLS = Array.from({ length: MOTION_CELLS }, (_, cell) => cell);

/** Where the picture itself sits in its box, without the bars beside or above it. */
export function pictureBox(
	box: { width: number; height: number },
	ratio: number,
): { left: number; top: number; width: number; height: number } {
	const width = Math.min(box.width, box.height * ratio);
	const height = width / ratio;
	return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}

/** The shape of whatever the video shows now, which changes with the quality and the camera. */
function useRatio(video: RefObject<HTMLVideoElement | null>): number {
	const [ratio, setRatio] = useState(16 / 9);
	useEffect(() => {
		const element = video.current;
		if (!element) return;
		const read = () => {
			if (element.videoHeight > 0) setRatio(element.videoWidth / element.videoHeight);
		};
		read();
		element.addEventListener("resize", read);
		element.addEventListener("loadedmetadata", read);
		return () => {
			element.removeEventListener("resize", read);
			element.removeEventListener("loadedmetadata", read);
		};
	}, [video]);
	return ratio;
}

/** Over the picture: the box being searched, and what moved in the moment on show. */
export function MovementLayer({
	picture,
	video,
	area,
	move,
	onArea,
	onClick,
}: {
	picture: RefObject<HTMLElement | null>;
	video: RefObject<HTMLVideoElement | null>;
	area: Area;
	move: Move | null;
	onArea: (area: Area) => void;
	onClick: () => void;
}) {
	const size = useSize(picture);
	const box = pictureBox(size, useRatio(video));
	const start = useRef<{ x: number; y: number; clientX: number; clientY: number } | null>(null);
	const [drawn, setDrawn] = useState<Area | null>(null);
	const place = (event: ReactPointerEvent) => {
		const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
		return { x: (event.clientX - left) / width, y: (event.clientY - top) / height };
	};
	const { left, top, right, bottom } = drawn ?? area;
	return (
		<div
			className="movement-layer"
			style={box}
			onPointerDown={(event) => {
				if (event.button !== 0 || start.current) return;
				event.currentTarget.setPointerCapture(event.pointerId);
				start.current = { ...place(event), clientX: event.clientX, clientY: event.clientY };
			}}
			onPointerMove={(event) => {
				const from = start.current;
				if (!from) return;
				const far = Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY);
				if (drawn || far >= DRAG_PX) setDrawn(areaBetween(from, place(event)));
			}}
			onPointerUp={() => {
				if (drawn) onArea(drawn);
				else if (start.current) onClick();
				start.current = null;
				setDrawn(null);
			}}
			onPointerCancel={() => {
				start.current = null;
				setDrawn(null);
			}}
		>
			<svg
				viewBox={`0 0 ${MOTION_COLS} ${MOTION_ROWS}`}
				preserveAspectRatio="none"
				aria-hidden="true"
			>
				{move &&
					!drawn &&
					CELLS.filter((cell) => hasCell(move.cells, cell)).map((cell) => (
						<rect
							key={cell}
							className="movement-cell"
							x={cell % MOTION_COLS}
							y={Math.floor(cell / MOTION_COLS)}
							width={1}
							height={1}
						/>
					))}
				{!(isWhole(area) && !drawn) && (
					<>
						<path
							className="movement-outside"
							fillRule="evenodd"
							d={`M0 0H${MOTION_COLS}V${MOTION_ROWS}H0ZM${left} ${top}H${right}V${bottom}H${left}Z`}
						/>
						<rect
							className="movement-area"
							x={left}
							y={top}
							width={right - left}
							height={bottom - top}
						/>
					</>
				)}
			</svg>
		</div>
	);
}

/** The moments as a row of times. On its own, so a playing picture doesn't redraw hundreds. */
const MoveList = memo(function MoveList({
	moves,
	step,
	here,
	onPick,
}: {
	moves: readonly Move[];
	step: number;
	here: number;
	onPick: (index: number) => void;
}) {
	const list = useRef<HTMLUListElement>(null);
	useEffect(() => {
		const row = list.current;
		const item = row?.children[here];
		if (!row || !(item instanceof HTMLElement)) return;
		// Not scrollIntoView, which would also scroll whatever holds the row.
		row.scrollLeft = item.offsetLeft - (row.clientWidth - item.offsetWidth) / 2;
	}, [here]);
	return (
		<ul ref={list} className="movement-list" aria-label="Moments with movement">
			{moves.map(({ from, to }, index) => (
				<li key={from}>
					<button
						type="button"
						className={index === here ? "chip chip-on" : "chip"}
						aria-current={index === here || undefined}
						onClick={() => onPick(index)}
					>
						{clockText(from)}
						{to - from >= step * 2 && <small>{lengthText(to - from)}</small>}
					</button>
				</li>
			))}
		</ul>
	);
});

/** Under the picture: what was searched, what turned up, and the way through it. */
export function MovementBar({
	result,
	search,
	area,
	moves,
	step,
	here,
	outside,
	onPick,
	onWhole,
	onSearchHere,
	onClose,
}: {
	result: Movement;
	search: Search;
	area: Area;
	moves: readonly Move[];
	step: number;
	/** The moment the playhead is in or past, or -1 before the first. */
	here: number;
	/** The playhead has left the stretch that was searched. */
	outside: boolean;
	onPick: (index: number) => void;
	onWhole: () => void;
	onSearchHere: () => void;
	onClose: () => void;
}) {
	const { range } = search;
	const { searched, done, problem, retry } = result;
	const whole = isWhole(area);
	const count = moves.length === 1 ? "1 moment" : `${moves.length} moments`;
	const percent = Math.floor((searched / (range.to - range.from)) * 100);
	const found = done ? (moves.length === 0 ? "nothing moved" : count) : `${count} so far`;
	const hint = problem
		? null
		: restless(moves, searched, step)
			? "Something here hardly ever stops. Drag a smaller box around the part you care about."
			: whole
				? "Drag a box on the picture to search only that part."
				: null;
	return (
		<section
			className="movement-bar"
			aria-label="Movement"
			aria-busy={!done && !problem}
			// A click leaves the focus where it was, so Space still pauses after picking a moment.
			onMouseDown={(event) => event.preventDefault()}
		>
			<div className="movement-head">
				<ScanSearch size={15} aria-hidden="true" />
				<p className="movement-text">
					<strong>{whole ? "Movement in the whole picture" : "Movement in the box"}</strong>{" "}
					{rangeText(range)}, a look every {lengthText(step)}, {found}
					{!done && !problem && `, ${percent}% searched`}
				</p>
				<span className="movement-buttons">
					<button
						type="button"
						className="tool"
						aria-label="Previous movement"
						title="Previous movement (Shift+N)"
						disabled={here < 1}
						onClick={() => onPick(here - 1)}
					>
						<ChevronLeft size={17} />
					</button>
					<button
						type="button"
						className="tool"
						aria-label="Next movement"
						title="Next movement (N)"
						disabled={here + 1 >= moves.length}
						onClick={() => onPick(here + 1)}
					>
						<ChevronRight size={17} />
					</button>
					{!whole && (
						<button type="button" className="button button-quiet" onClick={onWhole}>
							Whole picture
						</button>
					)}
					{outside && (
						<button type="button" className="button button-quiet" onClick={onSearchHere}>
							Search here
						</button>
					)}
					<button
						type="button"
						className="tool"
						aria-label="Close the search"
						title="Close the search (Esc)"
						onClick={onClose}
					>
						<X size={17} />
					</button>
				</span>
			</div>
			{problem && (
				<p className="movement-hint" role="status">
					{problem}{" "}
					<button type="button" className="button button-quiet" onClick={retry}>
						Try again
					</button>
				</p>
			)}
			{hint && <p className="movement-hint">{hint}</p>}
			{moves.length > 0 && <MoveList moves={moves} step={step} here={here} onPick={onPick} />}
		</section>
	);
}
