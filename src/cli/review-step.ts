/**
 * `orcha review-step` — inline mid-task review (Wave 6 implementation).
 *
 * Called by workers via Bash when their `$ORCHA_REVIEW_LEVEL` is set ≥1.
 * Spawns a reviewer subprocess against the worker's PROMPT.md / STATUS.md
 * (and `git diff <baseline>..HEAD` for code reviews), waits for the verdict
 * file to land in `.claude/orcha/batches/<id>/reviews/`, parses the verdict,
 * and prints exactly one of `APPROVE | REVISE | RETHINK | UNAVAILABLE` on
 * stdout.
 *
 * Exit code is 0 for any verdict (workers fall back gracefully on
 * UNAVAILABLE). Non-zero exit only on infrastructure failure that the worker
 * cannot recover from on its own (e.g. an unhandled exception escaping main).
 *
 * Locked signature (Wave 3 scaffold): `main(args: string[]): Promise<number>`.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import {
	emitReviewDone,
	emitReviewStarted,
	nextReviewIndex,
	resolveReviewerSystemPrompt,
	runInlineReview,
	updateStatusReviewCounter,
} from "../engine/review.js";
import { reviewVerdictPath } from "../state/store.js";
import { ENV_VARS, type ReviewType, type ReviewVerdict } from "../types.js";
import { flagValue, hasFlag } from "./_shared/args.js";

export async function main(args: string[]): Promise<number> {
	if (hasFlag(args, "-h", "--help")) {
		console.log(usage());
		return 0;
	}

	const parsed = parseArgs(args);
	if (parsed.kind === "error") {
		// Match the env-missing fallthrough: emit UNAVAILABLE on stdout so a
		// worker mis-calling this CLI still gets a parseable signal, and surface
		// the real complaint on stderr. Exit 0 — argv misuse is not "infrastructure
		// missing" per the locked stdout/exit contract.
		emitVerdict("UNAVAILABLE");
		console.error(`orcha review-step: ${parsed.message}`);
		console.error(usage());
		return 0;
	}

	const env = readEnv();
	if (env.kind === "missing") {
		emitVerdict("UNAVAILABLE");
		console.error(`orcha review-step: ${env.message}`);
		return 0;
	}

	const { batchId, taskId, batchDir, statusPath, worktree } = env;
	const projectRoot = projectRootFromBatchDir(batchDir);

	let promptMd: string;
	let statusMd: string;
	try {
		promptMd = await fs.readFile(path.join(path.dirname(statusPath), "PROMPT.md"), "utf8");
	} catch (err: unknown) {
		emitVerdict("UNAVAILABLE");
		console.error(`orcha review-step: cannot read PROMPT.md next to ${statusPath}: ${describe(err)}`);
		return 0;
	}
	try {
		statusMd = await fs.readFile(statusPath, "utf8");
	} catch (err: unknown) {
		// STATUS.md may legitimately not exist yet on a level-1 plan review at
		// step 1 — treat empty as the truth and continue.
		if (isErrnoNotFound(err)) {
			statusMd = "";
		} else {
			emitVerdict("UNAVAILABLE");
			console.error(`orcha review-step: cannot read STATUS.md at ${statusPath}: ${describe(err)}`);
			return 0;
		}
	}

	const reviewIndex = await nextReviewIndex(projectRoot, batchId, taskId);
	const verdictPath = reviewVerdictPath(
		projectRoot,
		batchId,
		taskId,
		reviewIndex,
		parsed.type,
		parsed.step,
	);

	await emitReviewStarted(projectRoot, batchId, taskId, parsed.type, parsed.step, reviewIndex);
	await updateStatusReviewCounter(statusPath, reviewIndex);

	let systemPromptFile: string;
	try {
		systemPromptFile = await resolveReviewerSystemPrompt(projectRoot);
	} catch (err: unknown) {
		await emitReviewDone(projectRoot, batchId, taskId, false);
		emitVerdict("UNAVAILABLE");
		console.error(describe(err));
		return 0;
	}

	let verdict: ReviewVerdict = "UNAVAILABLE";
	try {
		const result = await runInlineReview({
			projectRoot,
			batchId,
			taskId,
			batchDir,
			statusPath,
			worktree,
			type: parsed.type,
			step: parsed.step,
			baseline: parsed.baseline,
			promptMd,
			statusMd,
			verdictPath,
			systemPromptFile,
			model: "inherit",
		});
		verdict = result.verdict;
		console.error(`orcha review-step: verdict file ${result.verdictPath}`);
		if (result.exitCode !== 0) {
			console.error(`orcha review-step: reviewer exited with code ${result.exitCode}`);
		}
	} catch (err: unknown) {
		console.error(`orcha review-step: reviewer subprocess failed: ${describe(err)}`);
	}

	await emitReviewDone(projectRoot, batchId, taskId, verdict !== "UNAVAILABLE");
	emitVerdict(verdict);
	return 0;
}

// ---------- Helpers ----------

interface ParsedArgs {
	kind: "ok";
	type: ReviewType;
	step: number;
	baseline?: string;
}
interface ParseError {
	kind: "error";
	message: string;
}

function parseArgs(args: string[]): ParsedArgs | ParseError {
	const typeRaw = flagValue(args, "--type");
	if (!typeRaw) return { kind: "error", message: "missing required flag --type plan|code" };
	if (typeRaw !== "plan" && typeRaw !== "code") {
		return { kind: "error", message: `--type must be "plan" or "code" (got "${typeRaw}")` };
	}
	const stepRaw = flagValue(args, "--step");
	if (!stepRaw) return { kind: "error", message: "missing required flag --step <N>" };
	const step = Number.parseInt(stepRaw, 10);
	if (!Number.isInteger(step) || step < 0) {
		return { kind: "error", message: `--step must be a non-negative integer (got "${stepRaw}")` };
	}
	const baseline = flagValue(args, "--baseline");
	if (typeRaw === "code" && !baseline) {
		return { kind: "error", message: "--baseline <sha> is required when --type code" };
	}
	return { kind: "ok", type: typeRaw, step, baseline };
}

interface EnvOk {
	kind: "ok";
	batchId: string;
	taskId: string;
	batchDir: string;
	statusPath: string;
	worktree: string;
}
interface EnvMissing {
	kind: "missing";
	message: string;
}

function readEnv(): EnvOk | EnvMissing {
	const e = process.env;
	const batchId = e[ENV_VARS.BATCH_ID];
	const taskId = e[ENV_VARS.TASK_ID];
	const batchDir = e[ENV_VARS.BATCH_DIR];
	const statusPath = e[ENV_VARS.STATUS_PATH];
	const worktree = e[ENV_VARS.WORKTREE] ?? process.cwd();
	const missing: string[] = [];
	if (!batchId) missing.push(ENV_VARS.BATCH_ID);
	if (!taskId) missing.push(ENV_VARS.TASK_ID);
	if (!batchDir) missing.push(ENV_VARS.BATCH_DIR);
	if (!statusPath) missing.push(ENV_VARS.STATUS_PATH);
	if (missing.length > 0) {
		return {
			kind: "missing",
			message: `required env var(s) unset: ${missing.join(", ")} — printing UNAVAILABLE`,
		};
	}
	return {
		kind: "ok",
		batchId: batchId as string,
		taskId: taskId as string,
		batchDir: batchDir as string,
		statusPath: statusPath as string,
		worktree,
	};
}

/**
 * `<projectRoot>/.claude/orcha/batches/<batchId>` → `<projectRoot>`.
 * Four levels up. Resilient to trailing separators.
 */
function projectRootFromBatchDir(batchDir: string): string {
	return path.resolve(batchDir, "..", "..", "..", "..");
}

function emitVerdict(v: ReviewVerdict): void {
	process.stdout.write(`${v}\n`);
}

function describe(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

function isErrnoNotFound(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

function usage(): string {
	return [
		"Usage: orcha review-step --type plan|code --step <N> [--baseline <sha>]",
		"",
		"Request an inline review of the current task's progress. Spawns a reviewer",
		"subprocess in this worktree, has it write a verdict to",
		"  .claude/orcha/batches/<batchId>/reviews/<taskId>-R<NNN>-<type>-step<N>.md",
		"and prints one of APPROVE|REVISE|RETHINK|UNAVAILABLE on stdout.",
		"",
		"Exit code is always 0 (workers parse stdout, not exit code). Argv misuse",
		"and missing env both fall through to UNAVAILABLE so the worker still gets",
		"a parseable signal.",
		"",
		"Env (required, set by the orchestrator when spawning the worker):",
		"  ORCHA_BATCH_ID    current batch id",
		"  ORCHA_TASK_ID     task id being reviewed",
		"  ORCHA_BATCH_DIR   absolute path to .claude/orcha/batches/<batchId>",
		"  ORCHA_STATUS_PATH absolute path to the worker's STATUS.md",
		"",
		"If any required env var is unset, prints UNAVAILABLE on stdout and exits 0",
		"so workers fall back to 'proceed without review' gracefully.",
	].join("\n");
}
