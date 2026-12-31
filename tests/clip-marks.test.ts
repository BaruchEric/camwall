import { describe, expect, test } from "bun:test";
import { AppState, CameraId, GroupId, ViewId } from "@/shared/schema";
import {
	type ClipContext,
	clipScopeChoices,
	clipState,
	defaultClipScope,
	lengthText,
	markClip,
	recordedFromSlots,
	resolveClipTarget,
} from "@/web/lib/clip";
import { fileName } from "@/web/lib/snapshot";
import { momentNow } from "@/web/lib/timeline";

const day = "2026-11-06";
const at = (ms: number, on = day) => ({ day: on, ms });

describe("marking a clip", () => {
	test("takes the two ends in either order", () => {
		const marks = { day, from: 1000, to: 5000 };
		expect(markClip(markClip(null, "from", at(1000)), "to", at(5000))).toEqual(marks);
		expect(markClip(markClip(null, "to", at(5000)), "from", at(1000))).toEqual(marks);
	});

	test("drops an end that the new mark has passed", () => {
		const marks = { day, from: 1000, to: 5000 };
		expect(markClip(marks, "from", at(6000))).toEqual({ day, from: 6000, to: null });
		expect(markClip(marks, "to", at(500))).toEqual({ day, from: null, to: 500 });
	});

	test("starts over on another day", () => {
		const marks = { day, from: 1000, to: null };
		expect(markClip(marks, "to", at(5000, "2026-11-07"))).toEqual({
			day: "2026-11-07",
			from: null,
			to: 5000,
		});
	});

	test("says what is missing, and when it is too long", () => {
		expect(clipState({ day, from: 1000, to: null })).toMatchObject({ ready: false });
		expect(clipState({ day, from: 0, to: 90_000 })).toEqual({
			ready: true,
			from: 0,
			to: 90_000,
			text: "00:00:00 to 00:01:30, 1 min 30 s",
		});
		const long = clipState({ day, from: 0, to: 301_000 });
		expect(long.ready).toBe(false);
		expect(long.text).toContain("5 min at most");
	});

	test("reads lengths plainly", () => {
		expect(lengthText(12_400)).toBe("12 s");
		expect(lengthText(120_000)).toBe("2 min");
	});
});

describe("file names", () => {
	test("carry the camera and the time of the footage", () => {
		expect(fileName("Front door #2", at(36_303_000))).toBe("Front-door-2_2026-11-06_10-05-03");
	});

	test("use this device's clock for a live picture", () => {
		expect(momentNow(new Date(2026, 0, 2, 3, 4, 5, 678))).toEqual({
			day: "2026-01-02",
			ms: 11_045_000,
		});
	});
});

describe("clip scopes", () => {
	const state = AppState.parse({
		login: false,
		recorders: [],
		bookmarks: [],
		cameras: [
			{ id: "gate", name: "Gate", groupId: "yard", hasSub: true, hasReplay: true },
			{ id: "dock", name: "Dock", groupId: "yard", hasSub: true, hasReplay: true },
			{ id: "hall", name: "Hall", groupId: "inside", hasSub: true, hasReplay: true },
			{ id: "lobby", name: "Lobby", groupId: null, hasSub: true, hasReplay: true },
			{ id: "porch", name: "Porch", groupId: "yard", hasSub: true, hasReplay: false },
		],
		groups: [
			{ id: "yard", name: "Yard" },
			{ id: "inside", name: "Inside" },
			{ id: "empty", name: "Empty" },
		],
		views: [
			{ id: "entrances", name: "Entrances", layout: "4", slots: ["gate", "hall", "porch", "gate"] },
			{ id: "live-only", name: "Live only", layout: "1", slots: ["porch"] },
		],
	});

	const byId = new Map(state.cameras.map((c) => [c.id, c]));
	const cam = (id: string) => {
		const found = byId.get(CameraId.parse(id));
		if (!found) throw new Error(`missing ${id}`);
		return found;
	};

	const context = (patch: Partial<ClipContext> = {}): ClipContext => ({
		cameras: state.cameras,
		groups: state.groups,
		views: state.views,
		selected: cam("gate"),
		wallName: "All cameras",
		wallCameras: [cam("gate"), cam("dock"), cam("hall"), cam("lobby")],
		pageCameras: [cam("gate"), cam("dock")],
		...patch,
	});

	test("defaults to the selected tile, or the wall when none is selected", () => {
		expect(defaultClipScope(context())).toEqual({ kind: "selected" });
		expect(defaultClipScope(context({ selected: null }))).toEqual({ kind: "wall" });
	});

	test("resolves selected, page, wall, group, ungrouped, saved view, and custom pick", () => {
		const ctx = context();
		expect(resolveClipTarget(null, ctx)).toMatchObject({
			label: "Gate",
			fileStem: "Gate",
			cameras: [cam("gate")],
		});
		expect(resolveClipTarget({ kind: "page" }, ctx).cameras.map((c) => c.id)).toEqual([
			CameraId.parse("gate"),
			CameraId.parse("dock"),
		]);
		expect(resolveClipTarget({ kind: "wall" }, ctx).cameras.map((c) => c.id)).toEqual([
			CameraId.parse("gate"),
			CameraId.parse("dock"),
			CameraId.parse("hall"),
			CameraId.parse("lobby"),
		]);
		// Excludes cameras without a recorder.
		expect(resolveClipTarget({ kind: "group", id: GroupId.parse("yard") }, ctx)).toMatchObject({
			label: "Yard",
			fileStem: "Yard",
			cameras: [cam("gate"), cam("dock")],
		});
		// Single-camera group uses the camera name as file stem (plain MP4).
		expect(resolveClipTarget({ kind: "group", id: GroupId.parse("inside") }, ctx)).toMatchObject({
			label: "Inside",
			fileStem: "Hall",
			cameras: [cam("hall")],
		});
		expect(resolveClipTarget({ kind: "group", id: null }, ctx)).toMatchObject({
			label: "Ungrouped",
			fileStem: "Lobby",
			cameras: [cam("lobby")],
		});
		// Deduplicates repeated slots and drops unrecorded cameras.
		expect(resolveClipTarget({ kind: "view", id: ViewId.parse("entrances") }, ctx)).toMatchObject({
			label: "Entrances",
			fileStem: "Entrances",
			cameras: [cam("gate"), cam("hall")],
		});
		expect(
			resolveClipTarget(
				{ kind: "pick", cameras: [CameraId.parse("dock"), CameraId.parse("lobby")] },
				ctx,
			),
		).toMatchObject({
			label: "2 cameras",
			fileStem: "selected",
			cameras: [cam("dock"), cam("lobby")],
		});
		// Falls back cleanly if a group or view disappears.
		expect(resolveClipTarget({ kind: "group", id: GroupId.parse("gone") }, ctx).label).toBe("Gate");
	});

	test("lists only groups and views with recorded cameras", () => {
		const choices = clipScopeChoices(context());
		expect(choices.current.map((c) => `${c.label}:${c.count}`)).toEqual([
			"Gate:1",
			"This page:2",
			"This wall:4",
		]);
		expect(choices.groups.map((c) => `${c.label}:${c.count}`)).toEqual([
			"Yard:2",
			"Inside:1",
			"Ungrouped:1",
		]);
		expect(choices.views.map((c) => `${c.label}:${c.count}`)).toEqual(["Entrances:2"]);
		expect(
			recordedFromSlots([CameraId.parse("porch"), null, CameraId.parse("gate")], byId),
		).toEqual([cam("gate")]);
	});
});
