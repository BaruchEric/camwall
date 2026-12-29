import { type CSSProperties, type RefObject, useCallback, useEffect, useState } from "react";
import { keysTaken } from "@/web/lib/hooks";

export const MAX_ZOOM = 8;
const KEY_STEP = 1.5;
/** A press that moves this far is a pan. Any less is still a click. */
const PAN_SLOP = 5;
/** A click or double click this soon after a pan belongs to the pan. */
const AFTER_PAN_MS = 400;

/** How far in, and where the picture's top left corner sits, in widths and heights of the box. */
export type Zoom = { scale: number; x: number; y: number };
export type Point = { x: number; y: number };

export const WHOLE: Zoom = { scale: 1, x: 0, y: 0 };

/** Keeps the picture covering its box, so a pan never runs off the edge. */
export function clampZoom({ scale, x, y }: Zoom): Zoom {
	const size = Math.min(MAX_ZOOM, Math.max(1, scale));
	const hold = (value: number) => Math.min(0, Math.max(1 - size, value));
	return size === 1 ? WHOLE : { scale: size, x: hold(x), y: hold(y) };
}

/** Zooms by `factor` and keeps what is under `at` where it is. */
export function zoomAt(zoom: Zoom, factor: number, at: Point): Zoom {
	const scale = Math.min(MAX_ZOOM, Math.max(1, zoom.scale * factor));
	const grown = scale / zoom.scale;
	return clampZoom({
		scale,
		x: at.x - (at.x - zoom.x) * grown,
		y: at.y - (at.y - zoom.y) * grown,
	});
}

export function pan(zoom: Zoom, by: Point): Zoom {
	return clampZoom({ ...zoom, x: zoom.x + by.x, y: zoom.y + by.y });
}

/** Wheel, pinch, drag and the +, - and 0 keys on one picture. `picture` changing starts over. */
export function useZoom({
	box,
	enabled,
	picture,
}: {
	box: RefObject<HTMLElement | null>;
	enabled: boolean;
	picture: string | null;
}): { zoom: Zoom; style: CSSProperties | undefined; reset: () => void } {
	const [held, setHeld] = useState({ picture, zoom: WHOLE });
	const zoom = held.picture === picture ? held.zoom : WHOLE;
	const change = useCallback(
		(next: (zoom: Zoom) => Zoom) =>
			setHeld((current) => ({
				picture,
				zoom: next(current.picture === picture ? current.zoom : WHOLE),
			})),
		[picture],
	);
	const reset = useCallback(() => change(() => WHOLE), [change]);
	const zoomed = zoom.scale > 1;

	useEffect(() => {
		const element = box.current;
		if (!enabled || !element) return;
		const fingers = new Map<number, Point>();
		let start: Point | null = null;
		let panned = false;
		let pannedAt = 0;

		const place = (event: MouseEvent): Point => {
			const { left, top, width, height } = element.getBoundingClientRect();
			return { x: (event.clientX - left) / width, y: (event.clientY - top) / height };
		};
		const apart = () => {
			const [a, b] = [...fingers.values()];
			if (!a || !b) return null;
			const { clientWidth: width, clientHeight: height } = element;
			return {
				size: Math.hypot((a.x - b.x) * width, (a.y - b.y) * height),
				middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
			};
		};

		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			// A trackpad pinch arrives as a wheel with ctrlKey and much smaller steps.
			const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
			const speed = event.ctrlKey ? 0.01 : 0.002;
			const factor = Math.exp(-event.deltaY * lines * speed);
			const at = place(event);
			change((current) => zoomAt(current, factor, at));
		};
		const onDown = (event: PointerEvent) => {
			if (event.button !== 0) return;
			if (event.target instanceof Element && event.target.closest("button")) return;
			fingers.set(event.pointerId, place(event));
			if (fingers.size === 1) {
				start = { x: event.clientX, y: event.clientY };
				panned = false;
			} else panned = true;
		};
		const onMove = (event: PointerEvent) => {
			const before = fingers.get(event.pointerId);
			if (!before || !start) return;
			const now = place(event);
			if (fingers.size > 1) {
				const old = apart();
				fingers.set(event.pointerId, now);
				const next = apart();
				if (!old || !next || old.size === 0) return;
				change((current) =>
					pan(zoomAt(current, next.size / old.size, old.middle), {
						x: next.middle.x - old.middle.x,
						y: next.middle.y - old.middle.y,
					}),
				);
				return;
			}
			const far = Math.hypot(event.clientX - start.x, event.clientY - start.y);
			if (!panned && far < PAN_SLOP) return;
			panned = true;
			fingers.set(event.pointerId, now);
			change((current) => pan(current, { x: now.x - before.x, y: now.y - before.y }));
		};
		const onUp = (event: PointerEvent) => {
			if (!fingers.delete(event.pointerId)) return;
			if (panned) pannedAt = Date.now();
		};
		// Playback pauses on a click, and live leaves full view on a double click.
		const swallow = (event: MouseEvent) => {
			if (event.target instanceof Element && event.target.closest("button")) return;
			if (Date.now() - pannedAt > AFTER_PAN_MS) return;
			event.stopPropagation();
			event.preventDefault();
		};
		const onKey = (event: KeyboardEvent) => {
			if (keysTaken(event)) return;
			const middle = { x: 0.5, y: 0.5 };
			if (event.key === "+" || event.key === "=")
				change((current) => zoomAt(current, KEY_STEP, middle));
			else if (event.key === "-") change((current) => zoomAt(current, 1 / KEY_STEP, middle));
			else if (event.key === "0") change(() => WHOLE);
			else return;
			event.preventDefault();
		};

		element.addEventListener("wheel", onWheel, { passive: false });
		element.addEventListener("pointerdown", onDown);
		// A pan may leave the picture before the button comes up.
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		element.addEventListener("click", swallow, true);
		element.addEventListener("dblclick", swallow, true);
		window.addEventListener("keydown", onKey);
		return () => {
			element.removeEventListener("wheel", onWheel);
			element.removeEventListener("pointerdown", onDown);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
			element.removeEventListener("click", swallow, true);
			element.removeEventListener("dblclick", swallow, true);
			window.removeEventListener("keydown", onKey);
		};
	}, [box, enabled, change]);

	const style = zoomed
		? {
				transformOrigin: "0 0",
				transform: `translate(${zoom.x * 100}%, ${zoom.y * 100}%) scale(${zoom.scale})`,
			}
		: undefined;
	return { zoom, style, reset };
}
