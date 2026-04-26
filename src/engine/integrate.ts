/**
 * v2 auto-integration entry point.
 *
 * `integrateBatch(batchId, mode, opts)` is the single code path through which
 * both `orcha integrate` (manual CLI, when `--mode` is used) and the engine's
 * terminal hook merge an orch branch back into base. The signature is locked
 * in the Wave 5 scaffold.
 *
 * Modes:
 *   - manual : no-op success ("user runs `orcha integrate`")
 *   - ff-only: per-repo `git checkout <baseBranch> && git merge --ff-only <orchBranch>`
 *   - merge  : per-repo `git checkout <baseBranch> && git merge --no-ff -m "orcha batch <id>" <orchBranch>`
 *   - rebase : per-repo `git checkout <orchBranch> && git rebase <baseBranch>`
 *   - pr     : per-repo `git push <remote> <orchBranch> && gh pr create --base <prBase> ...`
 *
 * Multi-repo handling: iterates `batchState.repos`. If `repos` is undefined
 * (a v1 batch on disk), falls back to a single implicit "default" repo at the
 * project root with `defaultBranch` resolved from config (`repos.default` or
 * "main") and orch branch `orcha/<batchId>`.
 *
 * On any per-repo failure the orch branch is left intact so the user can
 * recover via the manual `orcha integrate` CLI.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { configExists, readBatchState, readConfig } from "../state/store.js";
import type {
	BatchState,
	IntegrationMode,
	IntegrationResultStatus,
	OrchaConfig,
	RepoBatchState,
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface IntegrateOptions {
	/** Override the project root. Defaults to `process.cwd()` at call time. */
	projectRoot?: string;
	/** Remote name for `pr` mode. Defaults to `config.integration.remote ?? "origin"`. */
	remote?: string;
	/** Base branch for the PR. Defaults to `config.integration.prBase ?? "main"`. */
	prBase?: string;
	/**
	 * Optional pre-resolved batch state. The terminal hook passes this so it
	 * doesn't have to re-read state.json after just having written it.
	 */
	batchState?: BatchState;
}

export interface IntegrateResult {
	mode: IntegrationMode;
	result: IntegrationResultStatus;
	/** Free-form detail: PR URL on success in `pr` mode, error message on failure. */
	detail?: string;
}

interface RepoOutcome {
	name: string;
	result: IntegrationResultStatus;
	detail?: string;
}

export async function integrateBatch(
	batchId: string,
	mode: IntegrationMode,
	opts: IntegrateOptions = {},
): Promise<IntegrateResult> {
	if (mode === "manual") {
		return {
			mode,
			result: "ok",
			detail: "manual mode — no automatic integration; user runs `orcha integrate`",
		};
	}

	const projectRoot = opts.projectRoot ?? process.cwd();
	const config = (await configExists(projectRoot)) ? await readConfig(projectRoot) : undefined;
	const batchState = opts.batchState ?? (await readBatchState(projectRoot, batchId));
	const repos = resolveRepos(batchState, config, projectRoot, batchId);
	const remote = opts.remote ?? config?.integration?.remote ?? "origin";
	const prBase = opts.prBase ?? config?.integration?.prBase ?? "main";

	const outcomes: RepoOutcome[] = [];
	for (const [name, repo] of Object.entries(repos)) {
		const outcome = await integrateOne(mode, name, repo, batchId, { remote, prBase });
		outcomes.push(outcome);
	}
	return aggregate(mode, outcomes);
}

async function integrateOne(
	mode: IntegrationMode,
	name: string,
	repo: RepoBatchState,
	batchId: string,
	opts: { remote: string; prBase: string },
): Promise<RepoOutcome> {
	if (mode === "ff-only") return await ffOnlyOne(name, repo);
	if (mode === "merge") return await mergeOne(name, repo, batchId);
	if (mode === "rebase") return await rebaseOne(name, repo);
	if (mode === "pr") return await prOne(name, repo, batchId, opts);
	// manual is short-circuited in integrateBatch before we get here.
	return { name, result: "failed", detail: `unsupported mode: ${mode}` };
}

async function ffOnlyOne(name: string, repo: RepoBatchState): Promise<RepoOutcome> {
	const checkout = await gitTry(repo.path, ["checkout", repo.baseBranch]);
	if (!checkout.ok) {
		return { name, result: "failed", detail: `checkout ${repo.baseBranch} failed: ${cleanGitStderr(checkout.stderr)}` };
	}
	const merge = await gitTry(repo.path, ["merge", "--ff-only", repo.orchBranch]);
	if (merge.ok) return { name, result: "ok" };
	return {
		name,
		result: "conflict",
		detail: `ff-only failed (${repo.baseBranch} not ancestor of ${repo.orchBranch}): ${cleanGitStderr(merge.stderr)}`,
	};
}

async function mergeOne(
	name: string,
	repo: RepoBatchState,
	batchId: string,
): Promise<RepoOutcome> {
	const checkout = await gitTry(repo.path, ["checkout", repo.baseBranch]);
	if (!checkout.ok) {
		return { name, result: "failed", detail: `checkout ${repo.baseBranch} failed: ${cleanGitStderr(checkout.stderr)}` };
	}
	const merge = await gitTry(repo.path, [
		"merge",
		"--no-ff",
		"-m",
		`orcha batch ${batchId}`,
		repo.orchBranch,
	]);
	if (merge.ok) return { name, result: "ok" };
	const conflicts = await listUnmergedFiles(repo.path);
	await gitTry(repo.path, ["merge", "--abort"]);
	const detail = conflicts.length
		? `merge conflict in: ${conflicts.join(", ")}`
		: `merge failed: ${cleanGitStderr(merge.stderr)}`;
	return { name, result: "conflict", detail };
}

async function rebaseOne(name: string, repo: RepoBatchState): Promise<RepoOutcome> {
	const checkout = await gitTry(repo.path, ["checkout", repo.orchBranch]);
	if (!checkout.ok) {
		return { name, result: "failed", detail: `checkout ${repo.orchBranch} failed: ${cleanGitStderr(checkout.stderr)}` };
	}
	const rebase = await gitTry(repo.path, ["rebase", repo.baseBranch]);
	if (rebase.ok) return { name, result: "ok" };
	await gitTry(repo.path, ["rebase", "--abort"]);
	return {
		name,
		result: "conflict",
		detail: `rebase onto ${repo.baseBranch} hit a conflict: ${cleanGitStderr(rebase.stderr)}`,
	};
}

async function prOne(
	name: string,
	repo: RepoBatchState,
	batchId: string,
	opts: { remote: string; prBase: string },
): Promise<RepoOutcome> {
	const ghCheck = await execTry("gh", ["--version"]);
	if (!ghCheck.ok) {
		return {
			name,
			result: "failed",
			detail: "gh not found — install GitHub CLI (https://cli.github.com) and run `gh auth login`",
		};
	}
	const auth = await execTry("gh", ["auth", "status"], { cwd: repo.path });
	if (!auth.ok) {
		return {
			name,
			result: "failed",
			detail: "gh is not authenticated — run `gh auth login`",
		};
	}
	const push = await gitTry(repo.path, ["push", opts.remote, repo.orchBranch]);
	if (!push.ok) {
		return {
			name,
			result: "failed",
			detail: `git push ${opts.remote} ${repo.orchBranch} failed: ${cleanGitStderr(push.stderr)}`,
		};
	}
	const body = `Auto-generated PR from orcha batch \`${batchId}\`.\n\nOrch branch: \`${repo.orchBranch}\``;
	const create = await execTry(
		"gh",
		[
			"pr",
			"create",
			"--base",
			opts.prBase,
			"--head",
			repo.orchBranch,
			"--title",
			`orcha batch ${batchId}`,
			"--body",
			body,
		],
		{ cwd: repo.path },
	);
	if (!create.ok) {
		return {
			name,
			result: "failed",
			detail: `gh pr create failed: ${trim(create.stderr || create.stdout)}`,
		};
	}
	const url = trim(create.stdout).split("\n").pop() ?? "";
	return { name, result: "ok", detail: url };
}

function resolveRepos(
	state: BatchState,
	config: OrchaConfig | undefined,
	projectRoot: string,
	batchId: string,
): Record<string, RepoBatchState> {
	if (state.repos && Object.keys(state.repos).length > 0) return state.repos;
	const baseBranch = config?.repos?.default?.defaultBranch ?? "main";
	return {
		default: {
			path: projectRoot,
			baseBranch,
			orchBranch: `orcha/${batchId}`,
		},
	};
}

function aggregate(mode: IntegrationMode, outcomes: RepoOutcome[]): IntegrateResult {
	if (outcomes.length === 0) {
		return { mode, result: "failed", detail: "no repos to integrate" };
	}
	if (outcomes.every((o) => o.result === "ok")) {
		const detail = outcomes
			.filter((o) => o.detail)
			.map((o) => `${o.name}: ${o.detail}`)
			.join("; ");
		return detail ? { mode, result: "ok", detail } : { mode, result: "ok" };
	}
	const overall: IntegrationResultStatus = outcomes.some((o) => o.result === "failed")
		? "failed"
		: "conflict";
	const detail = outcomes.map((o) => `${o.name}: ${o.result}${o.detail ? ` (${o.detail})` : ""}`).join("; ");
	return { mode, result: overall, detail };
}

async function listUnmergedFiles(cwd: string): Promise<string[]> {
	const r = await gitTry(cwd, ["diff", "--name-only", "--diff-filter=U"]);
	if (!r.ok) return [];
	return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

interface ExecOutcome {
	ok: boolean;
	stdout: string;
	stderr: string;
}

async function gitTry(cwd: string, args: string[]): Promise<ExecOutcome> {
	return await execTry("git", ["-C", cwd, ...args]);
}

async function execTry(
	cmd: string,
	args: string[],
	opts: { cwd?: string } = {},
): Promise<ExecOutcome> {
	try {
		const { stdout, stderr } = await execFileAsync(cmd, args, {
			cwd: opts.cwd,
			encoding: "utf8",
		});
		return { ok: true, stdout, stderr };
	} catch (err: unknown) {
		const e = err as { stdout?: string; stderr?: string };
		return { ok: false, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
	}
}

function trim(s: string): string {
	return s.replace(/\s+$/u, "").replace(/^\s+/u, "");
}

/**
 * Strip git's `hint:` advice lines from stderr — they bloat dashboard
 * `integrationState.detail` strings without adding signal.
 */
function cleanGitStderr(s: string): string {
	return trim(
		s
			.split("\n")
			.filter((line) => !line.startsWith("hint:"))
			.join("\n"),
	);
}
