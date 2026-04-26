/**
 * `orcha dashboard [--tui]` — dispatch to the in-tmux Ink dashboard or the
 * web dashboard.
 *
 * Locked signature (Wave 3 scaffold): `main(args: string[]): Promise<number>`.
 *
 * The dispatch logic itself is locked here — the TUI and web chunks just need
 * to fill in their respective `runTuiDashboard` / `runWebDashboard` exports
 * (signatures locked in `src/tui/dashboard.tsx` and `src/web/server.ts`
 * respectively). Neither chunk should need to modify this file.
 */
export async function main(args: string[]): Promise<number> {
	if (args.includes("--tui")) {
		const { runTuiDashboard } = await import("../tui/dashboard.js");
		return await runTuiDashboard(args.filter((a) => a !== "--tui"));
	}
	const { runWebDashboard } = await import("../web/server.js");
	return await runWebDashboard(args);
}
