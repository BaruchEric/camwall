import { type FormEvent, useState } from "react";
import { type AppState, MIN_PASSWORD } from "@/shared/schema";
import { api } from "@/web/lib/api";

const message = (error: unknown) => (error instanceof Error ? error.message : "That did not work");

/** Password managers file a password under a name, and Camwall has only the one. */
const AccountName = () => (
	<input type="text" autoComplete="username" value="camwall" readOnly hidden />
);

function PasswordField({
	label,
	value,
	fresh = false,
	autoFocus = false,
	onChange,
}: {
	label: string;
	value: string;
	/** A password being chosen, which a manager may offer to make up. */
	fresh?: boolean;
	autoFocus?: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<label>
			{label}
			<input
				className="field"
				type="password"
				required
				minLength={fresh ? MIN_PASSWORD : undefined}
				maxLength={200}
				autoComplete={fresh ? "new-password" : "current-password"}
				// biome-ignore lint/a11y/noAutofocus: the login page holds nothing else
				autoFocus={autoFocus}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
		</label>
	);
}

/** Stands in for the whole app until the password is right. */
export function LoginPage({ onDone }: { onDone: () => void }) {
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			await api.login(password);
			onDone();
		} catch (cause) {
			setError(message(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<main className="boot">
			<form className="login" onSubmit={submit}>
				<h1>Camwall</h1>
				<AccountName />
				<PasswordField label="Password" value={password} autoFocus onChange={setPassword} />
				{error && (
					<p className="error" role="alert">
						{error}
					</p>
				)}
				<button type="submit" className="button button-primary" disabled={busy}>
					{busy ? "Checking" : "Log in"}
				</button>
			</form>
		</main>
	);
}

export function LoginTab({ on, onLoaded }: { on: boolean; onLoaded: (next: AppState) => void }) {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);

	const change = async (to: string | null, said: string) => {
		setBusy(true);
		setError(null);
		setDone(null);
		try {
			onLoaded(await api.changeLogin({ current: on ? current : null, next: to }));
			setCurrent("");
			setNext("");
			setAgain("");
			setDone(said);
		} catch (cause) {
			setError(message(cause));
		} finally {
			setBusy(false);
		}
	};

	const save = (event: FormEvent) => {
		event.preventDefault();
		if (next !== again) {
			setDone(null);
			setError("The two new passwords differ");
			return;
		}
		void change(next, "Password saved. Other devices have to log in with it.");
	};

	const logOut = () => {
		setError(null);
		// Loading the page again meets the login, and lets go of every video socket.
		api.logout().then(
			() => location.reload(),
			(cause: unknown) => setError(message(cause)),
		);
	};

	return (
		<>
			<p className="hint">
				{on
					? "Camwall asks for this password on every new device. Changing it logs every other device out."
					: "There is no password, so anyone who can open this page can watch the cameras and their recordings, and change this setup."}
			</p>
			<form className="form-stack login-form" onSubmit={save}>
				<AccountName />
				{on && <PasswordField label="Current password" value={current} onChange={setCurrent} />}
				<PasswordField
					label={`New password, at least ${MIN_PASSWORD} characters`}
					value={next}
					fresh
					onChange={setNext}
				/>
				<PasswordField label="New password again" value={again} fresh onChange={setAgain} />
				<button type="submit" className="button button-primary" disabled={busy}>
					{on ? "Change password" : "Set password"}
				</button>
			</form>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			{done && (
				<p className="hint" role="status">
					{done}
				</p>
			)}
			{on && (
				<div className="inline-form">
					<button type="button" className="button button-quiet" onClick={logOut}>
						Log out here
					</button>
					<button
						type="button"
						className="button button-quiet"
						disabled={busy || current === ""}
						title="Needs the current password"
						onClick={() => void change(null, "The login is off.")}
					>
						Turn off the login
					</button>
				</div>
			)}
		</>
	);
}
