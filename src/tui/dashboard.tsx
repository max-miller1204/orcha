/**
 * In-tmux Ink dashboard.
 *
 * Locked export (Wave 3 scaffold; the TUI chunk fills in the implementation
 * but cannot change the signature):
 *
 * - `async function runTuiDashboard(args: string[]): Promise<number>`
 *
 * Called from `src/cli/dashboard.ts` when the user passes `--tui`. The TUI
 * chunk should read `.claude/orcha/batches/<id>/events.ndjson`, render the
 * status grid via Ink, handle ↑/↓/Enter/q keys, and shell out to
 * `tmux display-popup -E …` on Enter.
 */

export async function runTuiDashboard(args: string[]): Promise<number> {
	void args;
	console.log("TODO: orcha dashboard --tui (Wave 3 — TUI dashboard chunk)");
	return 0;
}
