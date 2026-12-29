import { X } from "lucide-react";
import type { Zoom } from "@/web/lib/zoom";

/** Says how far in the picture is, and goes back out. */
export function ZoomBadge({ zoom, onReset }: { zoom: Zoom; onReset: () => void }) {
	if (zoom.scale === 1) return null;
	return (
		<button
			type="button"
			className="zoom-badge"
			title="Show the whole picture (0)"
			aria-label={`Zoomed in ${zoom.scale.toFixed(1)} times. Show the whole picture.`}
			onClick={(event) => {
				event.stopPropagation();
				onReset();
			}}
			onDoubleClick={(event) => event.stopPropagation()}
		>
			{zoom.scale.toFixed(1)}x
			<X size={13} aria-hidden="true" />
		</button>
	);
}
