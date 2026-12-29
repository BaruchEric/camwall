import { ArrowLeft, Play, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { CameraId, DayRange } from "@/shared/schema";
import { STILLS, stillSlot } from "@/shared/stills";
import { canNarrow, everyText, rangeText, useStills } from "@/web/lib/stills";
import { clockText } from "@/web/lib/timeline";

const SLOTS = Array.from({ length: STILLS }, (_, slot) => slot);

/**
 * Stills spread over a stretch of one camera's day. Picking one looks closer, at the footage
 * between it and the next, until they are near enough together to play.
 */
export function StillsSheet({
	camera,
	name,
	day,
	range,
	position,
	onNarrow,
	onWiden,
	onPlay,
	onClose,
}: {
	camera: CameraId;
	name: string;
	day: string | null;
	range: DayRange;
	/** The playhead, whose still is marked. */
	position: number;
	onNarrow: (range: DayRange) => void;
	/** Back to the wider stretch this one came from, if it did. */
	onWiden: (() => void) | null;
	onPlay: (ms: number) => void;
	onClose: () => void;
}) {
	const { found, loading, problem, retry } = useStills(camera, day, range);
	const narrows = canNarrow(range);
	const grid = useRef<HTMLUListElement>(null);
	const nothing = !loading && !problem && [...found.values()].every((still) => still === null);

	// A closer look is a new page, so it starts at the top. The still that was pressed has gone,
	// and without this the keyboard's place would go with it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new range is the trigger
	useEffect(() => {
		grid.current?.scrollTo(0, 0);
		if (document.activeElement === document.body) grid.current?.focus();
	}, [range]);

	return (
		<section className="stills" aria-label={`Stills from ${name}`} aria-busy={loading}>
			<header className="stills-head">
				{onWiden && (
					<button type="button" className="button button-quiet" onClick={onWiden}>
						<ArrowLeft size={15} />
						Wider
					</button>
				)}
				<p className="stills-title">
					<strong>{name}</strong> {rangeText(range)}, {everyText(range)}
				</p>
				<span className="stills-hint">
					{narrows ? "Pick a still to look closer" : "Pick a still to play from it"}
				</span>
				<button
					type="button"
					className="tool"
					aria-label="Close stills"
					title="Close stills (Esc)"
					onClick={onClose}
				>
					<X size={17} />
				</button>
			</header>
			{(problem || nothing) && (
				<div className="stills-problem" role="status">
					{problem ?? "Nothing was recorded in this stretch."}
					{problem && (
						<button type="button" className="button button-quiet" onClick={retry}>
							Try again
						</button>
					)}
				</div>
			)}
			<ul ref={grid} className="stills-grid" tabIndex={-1}>
				{SLOTS.map((slot) => {
					const still = found.get(slot);
					const stretch = stillSlot(range, slot);
					const here = position >= stretch.from && position < stretch.to;
					const time = clockText(still?.ms ?? stretch.from);
					if (!still) {
						return (
							<li
								key={slot}
								className="still still-empty"
								data-waiting={still === undefined && loading}
							>
								<span className="still-picture">{still === null && "Nothing recorded"}</span>
								<span className="still-strip">{time}</span>
							</li>
						);
					}
					const pick = () => (narrows ? onNarrow(stretch) : onPlay(still.ms));
					return (
						<li key={slot} className="still" data-here={here || undefined}>
							<button
								type="button"
								className="still-picture"
								aria-label={narrows ? `Look closer from ${time}` : `Play from ${time}`}
								onClick={pick}
							>
								<img src={still.src} alt="" />
							</button>
							<span className="still-strip">
								<time>{time}</time>
								<button
									type="button"
									className="still-play"
									aria-label={`Play from ${time}`}
									title="Play from here"
									onClick={() => onPlay(still.ms)}
								>
									<Play size={13} />
								</button>
							</span>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
