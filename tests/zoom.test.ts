import { describe, expect, test } from "bun:test";
import { clampZoom, MAX_ZOOM, pan, WHOLE, zoomAt } from "@/web/lib/zoom";

describe("zoom", () => {
	test("keeps the point under the pointer still", () => {
		const at = { x: 0.25, y: 0.75 };
		const once = zoomAt(WHOLE, 2, at);
		const twice = zoomAt(once, 1.5, at);
		for (const { scale, x, y } of [once, twice]) {
			// The part of the picture under the pointer, before and after.
			expect((at.x - x) / scale).toBeCloseTo(at.x);
			expect((at.y - y) / scale).toBeCloseTo(at.y);
		}
	});

	test("stops at the whole picture and at the limit", () => {
		expect(zoomAt(WHOLE, 0.5, { x: 0.5, y: 0.5 })).toEqual(WHOLE);
		expect(zoomAt(WHOLE, 100, { x: 0.5, y: 0.5 }).scale).toBe(MAX_ZOOM);
	});

	test("a pan stops at the picture's edge", () => {
		const zoom = clampZoom({ scale: 2, x: -0.5, y: -0.5 });
		expect(pan(zoom, { x: 5, y: -5 })).toEqual({ scale: 2, x: 0, y: -1 });
	});

	test("the whole picture does not pan", () => {
		expect(pan(WHOLE, { x: 0.3, y: 0.3 })).toEqual(WHOLE);
	});
});
