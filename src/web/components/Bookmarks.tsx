import { Bookmark as BookmarkIcon, Pencil, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import type { Bookmark, CameraId, PublicCamera } from "@/shared/schema";
import { Menu } from "@/web/components/ui";
import { type BookmarkTool, newestFirst } from "@/web/lib/bookmarks";
import { clockText, dayText, type Moment } from "@/web/lib/timeline";

const MAX_NOTE = 200;

/** The moment the panel opened on, and the note to keep with it. */
function AddBookmark({
	camera,
	moment,
	onAdd,
}: {
	camera: PublicCamera;
	moment: Moment;
	onAdd: (note: string) => void;
}) {
	const [note, setNote] = useState("");
	const submit = (event: FormEvent) => {
		event.preventDefault();
		onAdd(note.trim());
	};
	return (
		<form className="bookmarks-add" onSubmit={submit}>
			<span className="bookmarks-here">
				{camera.name} at {clockText(moment.ms)}
			</span>
			<input
				className="field"
				aria-label="Note for this moment"
				placeholder="A note, if you want one"
				maxLength={MAX_NOTE}
				value={note}
				// biome-ignore lint/a11y/noAutofocus: the panel opens to take this note
				autoFocus
				onChange={(event) => setNote(event.target.value)}
			/>
			<button type="submit" className="button button-primary">
				Bookmark
			</button>
		</form>
	);
}

function BookmarkRow({
	bookmark,
	camera,
	tool,
	onGo,
}: {
	bookmark: Bookmark;
	camera: PublicCamera | undefined;
	tool: BookmarkTool;
	onGo: () => void;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const [armed, setArmed] = useState(false);
	const when = `${dayText(bookmark.day)} ${clockText(bookmark.ms)}`;
	const save = (event: FormEvent) => {
		event.preventDefault();
		const text = (draft ?? "").trim();
		if (text !== bookmark.note) tool.note(bookmark.id, text);
		setDraft(null);
	};
	return (
		<li className="bookmark">
			{draft === null ? (
				<button
					type="button"
					className="bookmark-go"
					disabled={!camera?.hasReplay}
					title={camera?.hasReplay ? "Play this moment" : "This camera has no recorder linked"}
					onClick={onGo}
				>
					<span className="bookmark-when">
						{camera?.name ?? "Camera"}, {when}
					</span>
					{bookmark.note !== "" && <span className="bookmark-note">{bookmark.note}</span>}
				</button>
			) : (
				<form className="bookmark-edit" onSubmit={save}>
					<input
						className="field"
						aria-label={`Note for ${when}`}
						maxLength={MAX_NOTE}
						value={draft}
						// biome-ignore lint/a11y/noAutofocus: the field appears because its pencil was pressed
						autoFocus
						onChange={(event) => setDraft(event.target.value)}
						onKeyDown={(event) => {
							if (event.key !== "Escape") return;
							// The key gives up the edit and stops there, so the panel stays open.
							event.stopPropagation();
							event.nativeEvent.stopImmediatePropagation();
							setDraft(null);
						}}
					/>
					<button type="submit" className="button button-primary">
						Save
					</button>
				</form>
			)}
			{draft === null && (
				<button
					type="button"
					className="icon-button"
					aria-label={`Change the note for ${when}`}
					title="Change the note"
					onClick={() => setDraft(bookmark.note)}
				>
					<Pencil size={15} />
				</button>
			)}
			{draft === null && (
				<button
					type="button"
					className={armed ? "button button-danger" : "icon-button"}
					aria-label={armed ? `Click again to delete ${when}` : `Delete the bookmark at ${when}`}
					title={armed ? "Click again to delete" : "Delete"}
					onClick={() => (armed ? tool.remove(bookmark.id) : setArmed(true))}
					onBlur={() => setArmed(false)}
				>
					{armed ? "Delete?" : <Trash2 size={15} />}
				</button>
			)}
		</li>
	);
}

/** The bookmark button of the playback bar: keep this moment, and go to any kept before. */
export function BookmarksMenu({
	tool,
	cameras,
	camera,
	moment,
	openOn,
	onGo,
}: {
	tool: BookmarkTool;
	cameras: ReadonlyMap<CameraId, PublicCamera>;
	/** Whose moment a new bookmark keeps. Null on a wall with no tile selected. */
	camera: PublicCamera | null;
	/** Reads the moment on show. Null while no day is open. */
	moment: () => Moment | null;
	/** Opens the panel each time this changes, for the key. */
	openOn: number;
	onGo: (bookmark: Bookmark) => void;
}) {
	const list = newestFirst(tool.list);
	return (
		<Menu
			label="Bookmarks: keep this moment, or go to one you kept (K)"
			active={list.length > 0}
			openOn={openOn}
			button={<BookmarkIcon size={17} />}
		>
			{(close) => {
				const here = moment();
				return (
					<div className="bookmarks">
						{camera?.hasReplay && here ? (
							<AddBookmark
								camera={camera}
								moment={here}
								onAdd={(note) => {
									tool.add(camera, here, note);
									close();
								}}
							/>
						) : (
							<p className="bookmarks-hint">Select a tile to bookmark its camera.</p>
						)}
						{list.length === 0 ? (
							<p className="bookmarks-hint">
								No bookmarks yet. One keeps a camera and a moment, with a note, on every device.
							</p>
						) : (
							<ul className="bookmarks-list" aria-label="Bookmarks">
								{list.map((item) => (
									<BookmarkRow
										key={item.id}
										bookmark={item}
										camera={cameras.get(item.camera)}
										tool={tool}
										onGo={() => {
											close();
											onGo(item);
										}}
									/>
								))}
							</ul>
						)}
					</div>
				);
			}}
		</Menu>
	);
}
