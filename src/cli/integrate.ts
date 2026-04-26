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
 * v2 polyrepo: when the batch's state.json has a `repos` map with more than
 * the implicit single `default` entry pointing to the project root, integrate
 * iterates each repo and runs the same FF/rebase logic in that repo's path.
 * v1 single-repo behavior is preserved when state lacks `repos` or when it
 * contains exactly one entry that resolves to the project root.
 *
 * Locked signature (Wave 3 scaffold): `main(args: string[]): Promise<number>`.
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { integrateBatch } from "../engine/integrate.js";
import { batchStatePath, readTopLevelState } from "../state/store.js";
import type { BatchState, IntegrationMode, RepoBatchState } from "../types.js";
import { flagValue, hasFlag } from "./_shared/args.js";

const execFileAsync = promisify(execFile);

interface ParsedArgs {
	batch?: string;
	mode?: IntegrationMode;
	rebase: boolean;
	help: boolean;
}

const VALID_MODES: readonly IntegrationMode[] = ["manual", "ff-only", "merge", "rebase", "pr"];

function parseArgs(args: string[]): ParsedArgs {
	const modeRaw = flagValue(args, "--mode");
	let mode: IntegrationMode | undefined;
	if (modeRaw !== undefined) {
		if (!(VALID_MODES as readonly string[]).includes(modeRaw)) {
			throw new Error(
				`orcha integrate: invalid --mode "${modeRaw}" (expected one of ${VALID_MODES.join(", ")})`,
			);
		}
		mode = modeRaw as IntegrationMode;
	}
	return {
		batch: flagValue(args, "--batch"),
		mode,
		rebase: hasFlag(args, "--rebase"),
		help: hasFlag(args, "-h", "--help"),
	};
}

export async function main(args: string[]): Promise<number> {
	let parsed: ParsedArgs;
	try {
		parsed = parseArgs(args);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(msg);
		return 2;
	}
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

	// --mode <m> opts in to the v2 integrateBatch path (engine/integrate.ts),
	// which itself iterates batchState.repos and supports the four real modes.
	// No-flag default keeps the v1 per-repo FF/rebase iteration below.
	if (parsed.mode !== undefined) {
		return await runViaIntegrateBatch(batchId, parsed.mode, projectRoot);
	}

	const targets = await resolveIntegrationTargets(projectRoot, batchId);
	if (targets === null) return 1;

	let failures = 0;
	for (const target of targets) {
		const ok = await integrateOne(target, parsed.rebase);
		if (!ok) failures += 1;
	}
	return failures === 0 ? 0 : 1;
}

interface IntegrationTarget {
	repoName?: string; // omitted in the implicit-default v1 path
	cwd: string;
	orchBranch: string;
}

async function resolveIntegrationTargets(
	projectRoot: string,
	batchId: string,
): Promise<IntegrationTarget[] | null> {
	// Try to read a v2 batch state — if `repos` is present and is anything
	// other than a single implicit-default entry pointing to projectRoot, fan
	// out per repo. Otherwise (no state file, no `repos`, or only the default)
	// fall back to v1 single-repo integration in projectRoot.
	const fallback: IntegrationTarget = {
		cwd: projectRoot,
		orchBranch: `orcha/${batchId}`,
	};

	let state: BatchState | undefined;
	try {
		const raw = await fs.readFile(batchStatePath(projectRoot, batchId), "utf8");
		state = JSON.parse(raw) as BatchState;
	} catch {
		// No batch state on disk — preserve v1 behavior.
		return [fallback];
	}

	const repos = state.repos;
	if (!repos || Object.keys(repos).length === 0) return [fallback];

	const entries = Object.entries(repos);
	const onlyDefault =
		entries.length === 1 &&
		entries[0][0] === "default" &&
		path.resolve(entries[0][1].path) === path.resolve(projectRoot);
	if (onlyDefault) return [fallback];

	const targets: IntegrationTarget[] = [];
	for (const [name, rs] of entries) {
		const target = await buildTarget(name, rs, projectRoot);
		if (!target) return null;
		targets.push(target);
	}
	return targets;
}

async function buildTarget(
	repoName: string,
	rs: RepoBatchState,
	projectRoot: string,
): Promise<IntegrationTarget | null> {
	const cwd = path.isAbsolute(rs.path) ? rs.path : path.resolve(projectRoot, rs.path);
	try {
		await fs.access(cwd);
	} catch {
		console.error(
			`orcha integrate: repo "${repoName}" path ${cwd} not accessible (was the repo moved?).`,
		);
		return null;
	}
	return { repoName, cwd, orchBranch: rs.orchBranch };
}

async function integrateOne(target: IntegrationTarget, rebase: boolean): Promise<boolean> {
	const label = target.repoName ? `[${target.repoName}] ` : "";

	if (!(await branchExists(target.cwd, target.orchBranch))) {
		console.error(
			`orcha integrate: ${label}orch branch ${target.orchBranch} not found in ${target.cwd}. ` +
				"Was this batch run with `orcha run` (not --dry-run)?",
		);
		return false;
	}

	const workingBranch = await currentBranch(target.cwd);
	if (!workingBranch) {
		console.error(
			`orcha integrate: ${label}HEAD is detached in ${target.cwd}. ` +
				"Check out a working branch (e.g. `git switch main`) and re-run.",
		);
		return false;
	}
	if (workingBranch === target.orchBranch) {
		console.error(
			`orcha integrate: ${label}already on the orch branch ${target.orchBranch} in ${target.cwd}. ` +
				"Switch to your working branch (e.g. `git switch main`) and re-run.",
		);
		return false;
	}

	if (await hasUncommittedChanges(target.cwd)) {
		console.error(
			`orcha integrate: ${label}working tree has uncommitted changes in ${target.cwd}. ` +
				"Commit or stash before integrating.",
		);
		return false;
	}

	console.log(
		`orcha integrate: ${label}${target.orchBranch} → ${workingBranch} (${rebase ? "rebase" : "ff-only"})`,
	);

	if (rebase) {
		const ok = await tryRebase(target.cwd, target.orchBranch, label);
		if (!ok) return false;
	} else {
		const ok = await tryFastForward(target.cwd, target.orchBranch, workingBranch, label);
		if (!ok) return false;
	}

	const head = (await git(target.cwd, ["rev-parse", "--short", "HEAD"])).trim();
	console.log(`orcha integrate: ${label}${workingBranch} now at ${head}`);
	return true;
}

function usage(): string {
	return [
		"Usage: orcha integrate [--batch <id>] [--mode <ff-only|merge|rebase|pr>] [--rebase]",
		"",
		"Default (no flag): fast-forward the orch branch (orcha/<batchId>) into the",
		"currently checked-out branch. --rebase rebases the working branch onto orch.",
		"",
		"--mode routes through the v2 integrateBatch path: it iterates configured",
		"repos, checks out each repo's baseBranch (or orchBranch for rebase), and",
		"folds in orcha/<batchId>. --mode pr pushes and opens a PR via `gh`.",
		"",
		"With no --batch, uses currentBatchId from .claude/orcha/state.json.",
		"",
		"Polyrepo batches (state.json carries a multi-entry `repos` map) iterate",
		"each repo and run the same FF/rebase logic per repo path.",
		"",
		"Aborts cleanly on conflict — orcha never auto-resolves merges.",
	].join("\n");
}

async function runViaIntegrateBatch(
	batchId: string,
	mode: IntegrationMode,
	projectRoot: string,
): Promise<number> {
	console.log(`orcha integrate: batch ${batchId} mode=${mode}`);
	const result = await integrateBatch(batchId, mode, { projectRoot });
	const line = `result: ${result.result}${result.detail ? ` — ${result.detail}` : ""}`;
	if (result.result === "ok") {
		console.log(line);
		return 0;
	}
	console.error(line);
	return 1;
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
	label: string,
): Promise<boolean> {
	const r = await gitTry(cwd, ["merge", "--ff-only", orchBranch]);
	if (r.ok) return true;
	const stderr = r.stderr.trim();
	console.error(
		`orcha integrate: ${label}fast-forward failed — ${workingBranch} has commits not on ${orchBranch}.`,
	);
	if (stderr) console.error(stderr);
	console.error(
		"  → re-run with `--rebase` to replay your branch onto the orch branch, " +
			"or merge manually with `git merge` if you want a merge commit.",
	);
	return false;
}

async function tryRebase(cwd: string, orchBranch: string, label: string): Promise<boolean> {
	const r = await gitTry(cwd, ["rebase", orchBranch]);
	if (r.ok) return true;
	// Conflict — leave nothing half-applied. `git rebase --abort` is a no-op
	// if there's nothing in progress, so it's safe to call unconditionally.
	await gitTry(cwd, ["rebase", "--abort"]);
	console.error(
		`orcha integrate: ${label}rebase onto ${orchBranch} hit a conflict — aborted to keep the working tree clean.`,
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
