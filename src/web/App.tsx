import { useCallback, useEffect, useState } from "react";
import type { AppState, StatePatch } from "@/shared/schema";
import { LoginPage } from "@/web/components/Login";
import { Workspace } from "@/web/components/Workspace";
import { api, onLocked } from "@/web/lib/api";
import { onSignedOut } from "@/web/lib/signedout";

/** Loading the state renews the session, so a wall nobody touches stays signed in. */
const RELOAD_MS = 6 * 3_600_000;

function toPatch({ cameras, groups, views }: AppState): StatePatch {
	return {
		cameras: cameras.map(({ id, name, groupId }) => ({ id, name, groupId })),
		groups,
		views,
	};
}

export function App() {
	const [state, setState] = useState<AppState | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [locked, setLocked] = useState(false);

	const load = useCallback(() => {
		api.state().then(
			(next) => {
				setState(next);
				setError(null);
				setLocked(false);
			},
			(cause: unknown) => setError(cause instanceof Error ? cause.message : "No answer"),
		);
	}, []);

	useEffect(() => {
		load();
		window.addEventListener("focus", load);
		const timer = setInterval(load, RELOAD_MS);
		const offLocked = onLocked(() => setLocked(true));
		const offSignedOut = onSignedOut(load);
		return () => {
			window.removeEventListener("focus", load);
			clearInterval(timer);
			offLocked();
			offSignedOut();
		};
	}, [load]);

	const commit = useCallback((next: AppState) => {
		setState(next);
		api.saveState(toPatch(next)).then(setState, (cause: unknown) => {
			setError(cause instanceof Error ? cause.message : "Saving failed");
		});
	}, []);

	if (locked) return <LoginPage onDone={load} />;
	if (state === null) {
		return <div className="boot">{error ? `Camwall server: ${error}` : "Loading"}</div>;
	}
	return (
		<>
			{error && (
				<button type="button" className="banner" onClick={() => setError(null)}>
					{error}. Click to dismiss.
				</button>
			)}
			<Workspace state={state} commit={commit} onLoaded={setState} />
		</>
	);
}
