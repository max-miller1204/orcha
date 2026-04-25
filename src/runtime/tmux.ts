/**
 * Thin wrappers around the `tmux` CLI.
 *
 * All functions are pure delegations — no state is held in this module beyond
 * what tmux itself tracks. The orchestrator is responsible for pairing each
 * `splitPane` with a matching `killPane`.
 *
 * Pane lifecycle: orcha owns its panes. We tag every spawned pane with an
 * `@orcha-managed=1` user option so a future janitor can reap leaks without
 * accidentally killing user panes.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ORCHA_MANAGED_OPT = "@orcha-managed";

export class TmuxError extends Error {
	readonly stderr: string;
	constructor(message: string, stderr = "") {
		super(message);
		this.name = "TmuxError";
		this.stderr = stderr;
	}
}

export class TmuxNotInSessionError extends Error {
	constructor() {
		super(
			"orcha requires an active tmux session ($TMUX is unset). " +
				"Start a tmux session and re-run orcha inside it.",
		);
		this.name = "TmuxNotInSessionError";
	}
}

async function tmux(args: string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync("tmux", args, { encoding: "utf8" });
		return stdout;
	} catch (err: unknown) {
		const e = err as { stderr?: string; message?: string };
		throw new TmuxError(`tmux ${args.join(" ")} failed: ${e.message ?? "unknown"}`, e.stderr ?? "");
	}
}

// ---------- Session presence ----------

export function requireTmuxSession(env: NodeJS.ProcessEnv = process.env): void {
	if (!env.TMUX) throw new TmuxNotInSessionError();
}

// ---------- Pane creation / destruction ----------

export interface SplitPaneOpts {
	/** Optional human-readable pane title (visible in the status line). */
	title?: string;
	/** Command to run inside the new pane. If unset, an interactive shell is used. */
	cmd?: string;
	/** Working directory for the new pane. */
	cwd?: string;
	/** Extra environment variables to set in the new pane. */
	env?: Record<string, string>;
	/** Target window for the split. Defaults to the active window. */
	targetWindow?: string;
	/** Split direction. Defaults to "horizontal" (a vertical bar between panes). */
	direction?: "horizontal" | "vertical";
}

/**
 * Create a new pane and return its `pane_id` (e.g. "%42").
 *
 * The pane is tagged with @orcha-managed=1 so we can identify it later.
 */
export async function splitPane(opts: SplitPaneOpts): Promise<string> {
	const args: string[] = ["split-window", "-P", "-F", "#{pane_id}"];
	if (opts.targetWindow) args.push("-t", opts.targetWindow);
	if (opts.direction === "vertical") args.push("-v");
	else args.push("-h");
	if (opts.cwd) args.push("-c", opts.cwd);
	if (opts.env) {
		for (const [key, value] of Object.entries(opts.env)) {
			args.push("-e", `${key}=${value}`);
		}
	}
	if (opts.cmd) args.push(opts.cmd);

	const stdout = await tmux(args);
	const paneId = stdout.trim();
	if (!paneId.startsWith("%")) {
		throw new TmuxError(`unexpected pane id from tmux: ${JSON.stringify(stdout)}`);
	}

	await tmux(["set-option", "-p", "-t", paneId, ORCHA_MANAGED_OPT, "1"]);
	if (opts.title) await setPaneTitle(paneId, opts.title);
	return paneId;
}

export async function killPane(paneId: string): Promise<void> {
	await tmux(["kill-pane", "-t", paneId]);
}

export async function setPaneTitle(paneId: string, title: string): Promise<void> {
	await tmux(["select-pane", "-t", paneId, "-T", title]);
}

// ---------- Popups ----------

export interface DisplayPopupOpts {
	/** Run a command in the popup. If both cmd and paneId set, paneId wins. */
	cmd?: string;
	/** Open an attached view of an existing pane in the popup. */
	paneId?: string;
	/** Popup size as a tmux size spec (e.g. "90%", "80%x70%"). Defaults to "90%". */
	size?: string;
	/** Pass `-E` so the popup closes when the inner command exits. Default true. */
	closeOnExit?: boolean;
}

/**
 * Open a tmux popup. Returns the popup's exit code.
 *
 * If `paneId` is set, the popup attaches to that pane via a transient session
 * link, so the user sees the live pane content full-screen. Closing the popup
 * leaves the underlying pane (and its process) untouched.
 */
export async function displayPopup(opts: DisplayPopupOpts): Promise<number> {
	const args: string[] = ["display-popup"];
	const closeOnExit = opts.closeOnExit !== false;
	if (closeOnExit) args.push("-E");
	const size = opts.size ?? "90%";
	if (size.includes("x")) {
		const [w, h] = size.split("x");
		args.push("-w", w, "-h", h);
	} else {
		args.push("-w", size, "-h", size);
	}
	if (opts.paneId) {
		// Reattach the pane in the popup. Splitting it into its own ephemeral
		// session would lose context, so we use `swap-pane` semantics via a
		// nested `tmux attach` against the running session.
		args.push(`tmux attach -t '${currentSession()}' \\; select-pane -t ${opts.paneId}`);
	} else if (opts.cmd) {
		args.push(opts.cmd);
	} else {
		throw new TmuxError("displayPopup requires either paneId or cmd");
	}
	try {
		await tmux(args);
		return 0;
	} catch (err: unknown) {
		const e = err as { code?: number };
		return typeof e.code === "number" ? e.code : 1;
	}
}

function currentSession(): string {
	const t = process.env.TMUX;
	if (!t) throw new TmuxNotInSessionError();
	// $TMUX is "<socket>,<pid>,<session-id>". The session id is what we need.
	const parts = t.split(",");
	return parts[2] ?? "";
}

// ---------- Discovery ----------

export interface PaneInfo {
	paneId: string;
	cwd: string;
	title: string;
	managed: boolean;
}

export async function listPanes(): Promise<PaneInfo[]> {
	const fmt = "#{pane_id}\t#{pane_current_path}\t#{pane_title}\t#{@orcha-managed}";
	const stdout = await tmux(["list-panes", "-a", "-F", fmt]);
	return stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [paneId, cwd, title, managed] = line.split("\t");
			return {
				paneId: paneId ?? "",
				cwd: cwd ?? "",
				title: title ?? "",
				managed: managed === "1",
			};
		});
}
