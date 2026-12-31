import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	type CameraId,
	type ClipRequest,
	type Group,
	type GroupId,
	MAX_CLIP_CAMERAS,
	MAX_CLIP_MS,
	type PublicCamera,
	type Quality,
	type View,
	type ViewId,
} from "@/shared/schema";
import { api } from "@/web/lib/api";
import { fileName, saveFile } from "@/web/lib/snapshot";
import { clockText, type Moment } from "@/web/lib/timeline";

/** Where a clip starts and ends on one day. Either end may still be missing. */
export type ClipMarks = { day: string; from: number | null; to: number | null };

/** Which cameras a clip should save. */
export type ClipScope =
	| { kind: "selected" }
	| { kind: "page" }
	| { kind: "wall" }
	| { kind: "group"; id: GroupId | null }
	| { kind: "view"; id: ViewId }
	| { kind: "pick"; cameras: readonly CameraId[] };

/** What the current view knows about cameras, groups and views, for resolving a clip scope. */
export type ClipContext = {
	cameras: readonly PublicCamera[];
	groups: readonly Group[];
	views: readonly View[];
	/** The open camera in full view, or the selected tile's recorded camera on a wall. */
	selected: PublicCamera | null;
	wallName: string;
	/** Unique recorded cameras on the current wall across all pages. */
	wallCameras: readonly PublicCamera[];
	/** Unique recorded cameras on the current page. */
	pageCameras: readonly PublicCamera[];
};

export type ClipTarget = {
	/** Short label shown on the picker chip. */
	label: string;
	/** Base name used for the downloaded .mp4 or .zip file. */
	fileStem: string;
	/** Deduplicated recorded cameras to save. */
	cameras: readonly PublicCamera[];
};

export type ClipScopeOption = {
	scope: ClipScope;
	label: string;
	count: number;
};

/** A mark on another day starts over, and one that would turn the clip around drops the other. */
export function markClip(
	marks: ClipMarks | null,
	end: "from" | "to",
	{ day, ms }: Moment,
): ClipMarks {
	const same = marks?.day === day ? marks : { day, from: null, to: null };
	return end === "from"
		? { day, from: ms, to: same.to !== null && same.to > ms ? same.to : null }
		: { day, from: same.from !== null && same.from < ms ? same.from : null, to: ms };
}

export function lengthText(ms: number): string {
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	if (minutes === 0) return `${seconds} s`;
	return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
}

export type ClipState =
	| { ready: true; from: number; to: number; text: string }
	| { ready: false; text: string };

/** What the clip bar says, and whether there is a clip to save yet. */
export function clipState({ from, to }: ClipMarks): ClipState {
	if (from === null) return { ready: false, text: `Ends ${clockText(to ?? 0)}. Mark the start.` };
	if (to === null) return { ready: false, text: `Starts ${clockText(from)}. Mark the end.` };
	const text = `${clockText(from)} to ${clockText(to)}, ${lengthText(to - from)}`;
	if (to - from > MAX_CLIP_MS) {
		return { ready: false, text: `${text}. A clip can be ${lengthText(MAX_CLIP_MS)} at most.` };
	}
	return { ready: true, from, to, text };
}

/** Unique recorded cameras referenced by a list of slot IDs, preserving order. */
export function recordedFromSlots(
	slots: readonly (CameraId | null)[],
	byId: ReadonlyMap<CameraId, PublicCamera>,
): PublicCamera[] {
	const seen = new Set<CameraId>();
	const found: PublicCamera[] = [];
	for (const id of slots) {
		if (id === null || seen.has(id)) continue;
		const camera = byId.get(id);
		if (!camera?.hasReplay) continue;
		seen.add(id);
		found.push(camera);
	}
	return found;
}

export function defaultClipScope(ctx: ClipContext): ClipScope {
	if (ctx.selected !== null) return { kind: "selected" };
	if (ctx.wallCameras.length > MAX_CLIP_CAMERAS && ctx.pageCameras.length > 0) {
		return { kind: "page" };
	}
	if (ctx.wallCameras.length > 0) return { kind: "wall" };
	return { kind: "selected" };
}

export function sameClipScope(a: ClipScope, b: ClipScope): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "group" && b.kind === "group") return a.id === b.id;
	if (a.kind === "view" && b.kind === "view") return a.id === b.id;
	if (a.kind === "pick" && b.kind === "pick") {
		return a.cameras.length === b.cameras.length && a.cameras.every((id, i) => id === b.cameras[i]);
	}
	return true;
}

/** Resolves the chosen scope (or the automatic default when null) to concrete recorded cameras. */
export function resolveClipTarget(scope: ClipScope | null, ctx: ClipContext): ClipTarget {
	const effective = scope ?? defaultClipScope(ctx);
	const recorded = ctx.cameras.filter((c) => c.hasReplay);
	const byId = new Map(recorded.map((c) => [c.id, c]));

	switch (effective.kind) {
		case "selected":
			return ctx.selected
				? { label: ctx.selected.name, fileStem: ctx.selected.name, cameras: [ctx.selected] }
				: { label: "Selected tile", fileStem: "clip", cameras: [] };
		case "page":
			return {
				label: "This page",
				fileStem:
					ctx.pageCameras.length === 1 ? (ctx.pageCameras[0]?.name ?? ctx.wallName) : ctx.wallName,
				cameras: ctx.pageCameras,
			};
		case "wall":
			return {
				label: "This wall",
				fileStem:
					ctx.wallCameras.length === 1 ? (ctx.wallCameras[0]?.name ?? ctx.wallName) : ctx.wallName,
				cameras: ctx.wallCameras,
			};
		case "group": {
			if (effective.id !== null) {
				const group = ctx.groups.find((g) => g.id === effective.id);
				if (!group) return resolveClipTarget(null, ctx);
				const list = recorded.filter((c) => c.groupId === group.id);
				return {
					label: group.name,
					fileStem: list.length === 1 ? (list[0]?.name ?? group.name) : group.name,
					cameras: list,
				};
			}
			const list = recorded.filter((c) => c.groupId === null);
			return {
				label: "Ungrouped",
				fileStem: list.length === 1 ? (list[0]?.name ?? "Ungrouped") : "Ungrouped",
				cameras: list,
			};
		}
		case "view": {
			const view = ctx.views.find((v) => v.id === effective.id);
			if (!view) return resolveClipTarget(null, ctx);
			const list = recordedFromSlots(view.slots, byId);
			return {
				label: view.name,
				fileStem: list.length === 1 ? (list[0]?.name ?? view.name) : view.name,
				cameras: list,
			};
		}
		case "pick": {
			const wanted = new Set(effective.cameras);
			const list = recorded.filter((c) => wanted.has(c.id));
			if (list.length === 1 && list[0]) {
				return { label: list[0].name, fileStem: list[0].name, cameras: list };
			}
			return {
				label: list.length === 0 ? "Pick cameras" : `${list.length} cameras`,
				fileStem: "selected",
				cameras: list,
			};
		}
	}
}

export type ClipScopeChoices = {
	current: ClipScopeOption[];
	groups: ClipScopeOption[];
	views: ClipScopeOption[];
	recorded: PublicCamera[];
};

/** Builds the list of quick scope choices for the clip picker and right-click menus. */
export function clipScopeChoices(ctx: ClipContext): ClipScopeChoices {
	const recorded = ctx.cameras.filter((c) => c.hasReplay);
	const byId = new Map(recorded.map((c) => [c.id, c]));

	const current: ClipScopeOption[] = [];
	if (ctx.selected) {
		current.push({ scope: { kind: "selected" }, label: ctx.selected.name, count: 1 });
	}
	const multiPage = ctx.pageCameras.length > 0 && ctx.pageCameras.length < ctx.wallCameras.length;
	if (multiPage) {
		current.push({ scope: { kind: "page" }, label: "This page", count: ctx.pageCameras.length });
	}
	if (ctx.wallCameras.length > 0 && (ctx.wallCameras.length > 1 || ctx.selected === null)) {
		current.push({ scope: { kind: "wall" }, label: "This wall", count: ctx.wallCameras.length });
	}

	const groups: ClipScopeOption[] = [];
	for (const group of ctx.groups) {
		const count = recorded.filter((c) => c.groupId === group.id).length;
		if (count > 0)
			groups.push({ scope: { kind: "group", id: group.id }, label: group.name, count });
	}
	if (ctx.groups.length > 0) {
		const ungrouped = recorded.filter((c) => c.groupId === null).length;
		if (ungrouped > 0) {
			groups.push({ scope: { kind: "group", id: null }, label: "Ungrouped", count: ungrouped });
		}
	}

	const views: ClipScopeOption[] = [];
	for (const view of ctx.views) {
		const count = recordedFromSlots(view.slots, byId).length;
		if (count > 0) views.push({ scope: { kind: "view", id: view.id }, label: view.name, count });
	}

	return { current, groups, views, recorded };
}

export type ClipTool = {
	marks: ClipMarks | null;
	/** Explicit user choice, or null to follow the selected tile / current wall automatically. */
	scope: ClipScope | null;
	saving: boolean;
	savingCount: number;
	mark: (end: "from" | "to", moment: Moment | null) => void;
	setScope: (scope: ClipScope | null) => void;
	/** Forgets the marks and scope, and stops a clip that is still being saved. */
	clear: () => void;
	save: (target: ClipTarget, quality: Quality) => void;
};

/** Holds the marks above the playback views, so they survive a move between wall and camera. */
export function useClip(say: (text: string) => void): ClipTool {
	const [marks, setMarks] = useState<ClipMarks | null>(null);
	const [scope, setScope] = useState<ClipScope | null>(null);
	const [savingCount, setSavingCount] = useState(0);
	const request = useRef<AbortController | null>(null);
	const sayNow = useRef(say);
	sayNow.current = say;

	useEffect(() => () => request.current?.abort(), []);

	const mark = useCallback((end: "from" | "to", moment: Moment | null) => {
		if (moment) setMarks((current) => markClip(current, end, moment));
	}, []);

	const clear = useCallback(() => {
		request.current?.abort();
		setMarks(null);
		setScope(null);
	}, []);

	const save = useCallback(
		(target: ClipTarget, quality: Quality) => {
			const state = marks && clipState(marks);
			const cameras = target.cameras;
			if (
				!marks ||
				!state?.ready ||
				cameras.length === 0 ||
				cameras.length > MAX_CLIP_CAMERAS ||
				request.current
			) {
				return;
			}
			const { from, to } = state;
			const control = new AbortController();
			request.current = control;
			setSavingCount(cameras.length);
			const body: ClipRequest =
				cameras.length === 1 && cameras[0]
					? { camera: cameras[0].id, day: marks.day, from, to, quality }
					: { cameras: cameras.map((c) => c.id), day: marks.day, from, to, quality };
			api
				.replayClip(body, control.signal)
				.then(
					({ file, zip, ms, count, skipped }) => {
						if (control.signal.aborted) return;
						const ext = zip ? "zip" : "mp4";
						saveFile(file, `${fileName(target.fileStem, { day: marks.day, ms: from })}.${ext}`);
						if (!zip) {
							sayNow.current(`Clip saved, ${lengthText(ms)} long`);
						} else if (skipped > 0) {
							const noun = count === 1 ? "clip" : "clips";
							sayNow.current(`Saved ${count} ${noun} (${skipped} had nothing recorded)`);
						} else {
							sayNow.current(`Saved ${count} clips`);
						}
					},
					(error: unknown) => {
						if (control.signal.aborted) return;
						sayNow.current(error instanceof Error ? error.message : "Saving the clip failed");
					},
				)
				.finally(() => {
					request.current = null;
					setSavingCount(0);
				});
		},
		[marks],
	);

	const saving = savingCount > 0;
	return useMemo(
		() => ({ marks, scope, saving, savingCount, mark, setScope, clear, save }),
		[marks, scope, saving, savingCount, mark, clear, save],
	);
}
