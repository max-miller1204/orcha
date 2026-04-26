/**
 * `orcha integrate` — manually merge the orch branch into the user's working
 * branch.
 *
 * The engine creates one branch per batch named `orcha/<batchId>` (see
 * `src/engine/orchestrator.ts`). `integrate` fast-forwards (or, with
 * `--rebase`, rebases) the user's currently-checked-out branch onto that
 * orch branch. On any conflict it aborts cleanly and prints a remediation
 * hint — orcha v1 does not auto-resolve.
 *
 * Locked signature (Wave 3 scaffold): `main(args: string[]): Promise<number>`.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readTopLevelState } from "../state/store.js";
import { flagValue, hasFlag } from "./_shared/args.js";

const execFileAsync = promisify(execFile);

interface ParsedArgs {
	batch?: string;
	rebase: boolean;
	help: boolean;
}

function parseArgs(args: string[]): ParsedArgs {
	return {
		batch: flagValue(args, "--batch"),
		rebase: hasFlag(args, "--rebase"),
		help: hasFlag(args, "-h", "--help"),
	};
}

export async function main(args: string[]): Promise<number> {
	const parsed = parseArgs(args);
	if (parsed.help) {
		console.log(usage());
		return 0;
	}

	const projectRoot = process.cwd();

	let batchId = parsed.batch;
	if (!batchId) {
		try {
			const top = await readTopLevelState(projectRoot);
			batchId = top.currentBatchId ?? top.lastBatchIds[0];
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`orcha integrate: cannot read top-level state: ${msg}`);
			return 1;
		}
	}
	if (!batchId) {
		console.error(
			"orcha integrate: no batch id (none recorded in .claude/orcha/state.json; pass --batch <id>).",
		);
		return 1;
	}

	const orchBranch = `orcha/${batchId}`;

	if (!(await branchExists(projectRoot, orchBranch))) {
		console.error(
			`orcha integrate: orch branch ${orchBranch} not found. ` +
				"Was this batch run with `orcha run` (not --dry-run)?",
		);
		return 1;
	}

	const workingBranch = await currentBranch(projectRoot);
	if (!workingBranch) {
		console.error(
			"orcha integrate: HEAD is detached. Check out a working branch (e.g. `git switch main`) and re-run.",
		);
		return 1;
	}
	if (workingBranch === orchBranch) {
		console.error(
			`orcha integrate: already on the orch branch ${orchBranch}. ` +
				"Switch to your working branch (e.g. `git switch main`) and re-run.",
		);
		return 1;
	}

	if (await hasUncommittedChanges(projectRoot)) {
		console.error(
			"orcha integrate: working tree has uncommitted changes. Commit or stash before integrating.",
		);
		return 1;
	}

	console.log(`orcha integrate: ${orchBranch} → ${workingBranch} (${parsed.rebase ? "rebase" : "ff-only"})`);

	if (parsed.rebase) {
		const ok = await tryRebase(projectRoot, orchBranch);
		if (!ok) return 1;
	} else {
		const ok = await tryFastForward(projectRoot, orchBranch, workingBranch);
		if (!ok) return 1;
	}

	const head = (await git(projectRoot, ["rev-parse", "--short", "HEAD"])).trim();
	console.log(`orcha integrate: ${workingBranch} now at ${head}`);
	return 0;
}

function usage(): string {
	return [
		"Usage: orcha integrate [--batch <id>] [--rebase]",
		"",
		"Merge the orch branch (orcha/<batchId>) into the currently checked-out branch.",
		"Defaults to a fast-forward; pass --rebase to rebase non-FF history onto it.",
		"With no --batch, uses currentBatchId from .claude/orcha/state.json.",
		"",
		"Aborts cleanly on conflict — orcha never auto-resolves merges.",
	].join("\n");
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
	return stdout;
}

async function gitTry(
	cwd: string,
	args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
		return { ok: true, stdout, stderr };
	} catch (err: unknown) {
		const e = err as { stdout?: string; stderr?: string };
		return { ok: false, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
	}
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
	const r = await gitTry(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
	return r.ok;
}

async function currentBranch(cwd: string): Promise<string | undefined> {
	const r = await gitTry(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	if (!r.ok) return undefined;
	const name = r.stdout.trim();
	return name === "" ? undefined : name;
}

async function hasUncommittedChanges(cwd: string): Promise<boolean> {
	const r = await gitTry(cwd, ["status", "--porcelain"]);
	if (!r.ok) return false;
	return r.stdout.trim().length > 0;
}

async function tryFastForward(
	cwd: string,
	orchBranch: string,
	workingBranch: string,
): Promise<boolean> {
	const r = await gitTry(cwd, ["merge", "--ff-only", orchBranch]);
	if (r.ok) return true;
	const stderr = r.stderr.trim();
	console.error(
		`orcha integrate: fast-forward failed — ${workingBranch} has commits not on ${orchBranch}.`,
	);
	if (stderr) console.error(stderr);
	console.error(
		"  → re-run with `--rebase` to replay your branch onto the orch branch, " +
			"or merge manually with `git merge` if you want a merge commit.",
	);
	return false;
}

async function tryRebase(cwd: string, orchBranch: string): Promise<boolean> {
	const r = await gitTry(cwd, ["rebase", orchBranch]);
	if (r.ok) return true;
	// Conflict — leave nothing half-applied. `git rebase --abort` is a no-op
	// if there's nothing in progress, so it's safe to call unconditionally.
	await gitTry(cwd, ["rebase", "--abort"]);
	console.error(
		`orcha integrate: rebase onto ${orchBranch} hit a conflict — aborted to keep the working tree clean.`,
	);
	const stderr = r.stderr.trim();
	if (stderr) console.error(stderr);
	console.error(
		"  → resolve manually: `git rebase " +
			orchBranch +
			"`, fix conflicts, `git rebase --continue`.",
	);
	return false;
}
