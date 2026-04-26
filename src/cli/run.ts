/**
 * `orcha run [--dry-run] <PROMPT.md>...` — execute one or more task packets.
 *
 * Locked signature: `main(args: string[]): Promise<number>`. The dispatcher in
 * `bin/orcha.mjs` strips the subcommand name; we receive only the rest.
 */

import { runOrchestrator } from "../engine/orchestrator.js";

export async function main(args: string[]): Promise<number> {
	let dryRun = false;
	const promptPaths: string[] = [];
	for (const a of args) {
		if (a === "--dry-run") dryRun = true;
		else if (a === "--help" || a === "-h") {
			printUsage();
			return 0;
		} else if (a.startsWith("-")) {
			console.error(`orcha run: unknown flag "${a}"`);
			return 2;
		} else {
			promptPaths.push(a);
		}
	}
	if (promptPaths.length === 0) {
		printUsage();
		return 1;
	}

	try {
		const result = await runOrchestrator({ promptPaths, dryRun });
		if (!dryRun) {
			console.log(
				`batch ${result.batchId} → exit ${result.exitCode}` +
					(result.finalState
						? ` (${countByState(result.finalState.taskStates)})`
						: ""),
			);
		}
		return result.exitCode;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`orcha run: ${msg}`);
		return 1;
	}
}

function printUsage(): void {
	console.log("Usage: orcha run [--dry-run] <PROMPT.md>...");
}

function countByState(taskStates: Record<string, { state: string }>): string {
	const counts: Record<string, number> = {};
	for (const t of Object.values(taskStates)) {
		counts[t.state] = (counts[t.state] ?? 0) + 1;
	}
	return Object.entries(counts)
		.map(([s, n]) => `${s}=${n}`)
		.join(" ");
}
