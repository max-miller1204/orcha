/**
 * `orcha review-step` — inline mid-task review (Wave 5 stub).
 *
 * Called by workers via Bash when their `$ORCHA_REVIEW_LEVEL` is set ≥1.
 * The CLI spawns a reviewer subprocess against the worker's PROMPT.md +
 * STATUS.md (and `git diff <baseline>..HEAD` for code reviews), waits for
 * the verdict file to land in `.claude/orcha/batches/<id>/reviews/`, parses
 * the verdict, and prints one of `APPROVE | REVISE | RETHINK | UNAVAILABLE`
 * on stdout.
 *
 * Wave 5 ships the contract surface only: it always prints `UNAVAILABLE`
 * with exit 0 so workers fall back to "proceed without review" gracefully.
 * Wave 6 leaf `swarm/orcha-wave-6-review-step` lands the real implementation.
 *
 * Locked signature (Wave 3 scaffold): `main(args: string[]): Promise<number>`.
 */

import { hasFlag } from "./_shared/args.js";

export async function main(args: string[]): Promise<number> {
	if (hasFlag(args, "-h", "--help")) {
		console.log(usage());
		return 0;
	}
	// Stub: print the fall-through verdict so worker prompts can be developed
	// against the contract before the real reviewer subprocess lands.
	console.log("UNAVAILABLE");
	console.error(
		"orcha review-step: not implemented in Wave 5 scaffold. " +
			"Wave 6 leaf swarm/orcha-wave-6-review-step lands the real CLI.",
	);
	return 0;
}

function usage(): string {
	return [
		"Usage: orcha review-step --type plan|code --step <N> [--baseline <sha>]",
		"",
		"Request an inline review of the current task's progress. Spawns a reviewer",
		"subprocess in this worktree, writes the verdict to",
		"  .claude/orcha/batches/<batchId>/reviews/<taskId>-R<NNN>-<type>-step<N>.md",
		"and prints one of APPROVE|REVISE|RETHINK|UNAVAILABLE on stdout.",
		"",
		"Exit code is 0 even on REVISE/RETHINK/UNAVAILABLE; non-zero only on",
		"infrastructure errors (missing reviewer prompt, broken claude binary, etc.).",
		"",
		"Reads ORCHA_BATCH_ID and ORCHA_TASK_ID from the environment to locate",
		"itself; called by workers via Bash, not by humans directly.",
	].join("\n");
}
