/**
 * Web dashboard (Express + SSE).
 *
 * Locked export (Wave 3 scaffold; the web chunk fills in the implementation
 * but cannot change the signature):
 *
 * - `async function runWebDashboard(args: string[]): Promise<number>`
 *
 * Called from `src/cli/dashboard.ts` when the user does NOT pass `--tui`.
 * The web chunk should: serve `src/web/client/` as static files, expose an
 * SSE endpoint that tails `.claude/orcha/batches/<id>/events.ndjson`, and
 * read the configured port from `.claude/orcha/config.json` (default 8099).
 */

export async function runWebDashboard(args: string[]): Promise<number> {
	void args;
	console.log("TODO: orcha dashboard (web) (Wave 3 — web dashboard chunk)");
	return 0;
}
