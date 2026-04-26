/**
 * Orchestration engine — dispatch loop.
 *
 * Locked exports (Wave 3 scaffold; the engine chunk fills in implementations
 * but cannot change these signatures):
 *
 * - `interface OrchestratorRunOptions`
 * - `async function runOrchestrator(opts: OrchestratorRunOptions): Promise<OrchestratorRunResult>`
 *
 * The `src/cli/run.ts` stub will parse argv and call `runOrchestrator()`. The
 * dashboards do NOT call this file — they only read state files written by
 * the engine (locked file contracts from Wave 1).
 */

import type { BatchState } from "../types.js";

export interface OrchestratorRunOptions {
	/** Absolute paths to PROMPT.md packets, or task IDs the engine resolves. */
	promptPaths: string[];
	/** If true, print the planned wave/lane plan and exit without running. */
	dryRun: boolean;
	/** Optional path to .claude/orcha/config.json. Defaults to project-relative. */
	configPath?: string;
	/** Optional explicit project root. Defaults to process.cwd(). */
	cwd?: string;
}

export interface OrchestratorRunResult {
	batchId: string;
	exitCode: number;
	/** Final batch state at termination — present on both success and partial-failure runs. */
	finalState?: BatchState;
}

export async function runOrchestrator(
	opts: OrchestratorRunOptions,
): Promise<OrchestratorRunResult> {
	void opts;
	throw new Error("orcha engine: runOrchestrator not yet implemented (Wave 3 — engine chunk)");
}
