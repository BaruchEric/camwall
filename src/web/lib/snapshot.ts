import { type Moment, momentNow, momentText } from "@/web/lib/timeline";

/** Names a file after the camera and when its picture was taken, not when it was saved. */
export function fileName(camera: string, at: Moment): string {
	const when = momentText(at).replace("T", "_").replaceAll(":", "-");
	return `${camera.replace(/[^\w-]+/g, "-")}_${when}`;
}

export function saveFile(file: Blob, name: string): void {
	const link = document.createElement("a");
	link.href = URL.createObjectURL(file);
	link.download = name;
	link.click();
	// Safari reads the address after the click returns, so it has to outlive it.
	setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/** The frame on screen at the stream's own resolution, not the tile's size. */
function grabFrame(video: HTMLVideoElement): Promise<Blob | null> {
	return new Promise((resolve) => {
		if (video.videoWidth === 0) {
			resolve(null);
			return;
		}
		const canvas = document.createElement("canvas");
		canvas.width = video.videoWidth;
		canvas.height = video.videoHeight;
		canvas.getContext("2d")?.drawImage(video, 0, 0);
		canvas.toBlob(resolve, "image/png");
	});
}

export async function saveSnapshot({
	video,
	name,
	at,
}: {
	video: HTMLVideoElement;
	name: string;
	/** When the picture was taken, for footage. Null means it is live. */
	at: Moment | null;
}): Promise<void> {
	const taken = at ?? momentNow();
	const blob = await grabFrame(video);
	if (blob) saveFile(blob, `${fileName(name, taken)}.png`);
}

/** Browsers only hand images to the clipboard on https or localhost. */
export function canCopyImage(): boolean {
	return window.isSecureContext && "ClipboardItem" in window;
}

/** The frame goes in as a promise, because Safari refuses a write that follows an await. */
export async function copySnapshot(video: HTMLVideoElement): Promise<boolean> {
	const png = grabFrame(video).then((blob) => blob ?? Promise.reject(new Error("No picture")));
	await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
	return true;
}

/** Text still copies over plain http, such as a Tailscale address, through the old command. */
export async function copyText(text: string): Promise<boolean> {
	if (window.isSecureContext) {
		await navigator.clipboard.writeText(text);
		return true;
	}
	const field = document.createElement("textarea");
	field.value = text;
	(document.querySelector("dialog[open]") ?? document.body).append(field);
	field.select();
	const copied = document.execCommand("copy");
	field.remove();
	return copied;
}
