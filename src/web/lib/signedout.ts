import { SIGNED_OUT } from "@/shared/schema";

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** Calls `listener` once when the server drops this page's video over a change of password. */
export function onSignedOut(listener: () => void): () => void {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}

/** Every tile's socket closes at the same moment, and one look at the server is enough. */
export function noteClose(event: CloseEvent): void {
	if (event.code !== SIGNED_OUT) return;
	clearTimeout(timer);
	timer = setTimeout(() => {
		for (const listener of listeners) listener();
	}, 100);
}
