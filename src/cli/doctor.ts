/**
 * `orcha doctor` — validate the orcha install.
 *
 * Each check prints one line: ✓/⚠/✗ + summary, and on failure a one-line
 * remediation hint. Exits 0 only if every required check passes.
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { extractFrontmatter } from "../engine/dag.js";
import {
	agentsDir,
	configPath,
	mailboxDir,
	orchaDir,
	readConfig,
	readTopLevelState,
} from "../state/store.js";
import type { OrchaConfig } from "../types.js";
import { hasFlag } from "./_shared/args.js";
import { pluginRepoRoot } from "./_shared/paths.js";

const MIN_NODE_MAJOR = 22;

const execFileAsync = promisify(execFile);

type Status = "ok" | "warn" | "fail";

interface CheckResult {
	status: Status;
	summary: string;
	hint?: string;
}

const AGENT_ROLES = ["worker", "reviewer", "merger", "supervisor"] as const;

export async function main(args: string[]): Promise<number> {
	if (hasFlag(args, "-h", "--help")) {
		console.log("Usage: orcha doctor\n\nValidate the orcha install (tmux, claude, git, config).");
		return 0;
	}

	const cwd = process.cwd();
	const cfg = await tryReadConfig(cwd);
	const checks: { name: string; result: CheckResult; required: boolean }[] = [
		{ name: "node >= 22", result: checkNodeVersion(), required: true },
		{ name: "tmux on PATH", result: await checkBinary("tmux", ["-V"]), required: true },
		{ name: "inside tmux session", result: checkTmuxEnv(), required: false },
		{ name: "claude on PATH", result: await checkBinary("claude", ["--version"]), required: true },
		{ name: "git on PATH", result: await checkBinary("git", ["--version"]), required: true },
		{ name: "git repository (cwd)", result: await checkGitRepo(cwd), required: true },
		{ name: ".claude/orcha/config.json", result: await checkConfig(cwd), required: true },
		{ name: "example task packet", result: await checkExamplePacket(cwd), required: true },
		{ name: "agent prompts", result: await checkAgentPrompts(cwd), required: false },
		{ name: "build artifacts (dist/)", result: await checkBuildArtifacts(), required: false },
	];

	// v2 conditional checks — only fire when the relevant config block is set
	// so v1-only installs don't see new lines they don't care about.
	if (cfg?.integration?.mode === "pr") {
		checks.push({ name: "gh CLI (pr mode)", result: await checkGhForPrMode(cwd), required: false });
	}
	if (cfg?.repos && Object.keys(cfg.repos).length > 0) {
		checks.push({ name: "configured repos", result: await checkConfiguredRepos(cwd, cfg), required: true });
	}
	if (cfg?.mail?.enabled === true) {
		checks.push({ name: "mailbox dir (active batch)", result: await checkMailboxForActiveBatch(cwd), required: false });
	}

	let nameWidth = 0;
	for (const c of checks) if (c.name.length > nameWidth) nameWidth = c.name.length;

	let failed = 0;
	for (const c of checks) {
		const sym = c.result.status === "ok" ? "✓" : c.result.status === "warn" ? "⚠" : "✗";
		console.log(`${sym} ${c.name.padEnd(nameWidth)}  ${c.result.summary}`);
		if (c.result.status !== "ok" && c.result.hint) {
			console.log(`  → ${c.result.hint}`);
		}
		if (c.result.status === "fail" && c.required) failed += 1;
	}

	console.log("");
	if (failed === 0) {
		console.log("orcha doctor: all required checks passed");
		return 0;
	}
	console.log(`orcha doctor: ${failed} required check${failed === 1 ? "" : "s"} failed`);
	return 1;
}

// ---------- Individual checks ----------

function checkNodeVersion(): CheckResult {
	const v = process.versions.node;
	const major = Number.parseInt(v.split(".")[0] ?? "0", 10);
	if (major >= MIN_NODE_MAJOR) return { status: "ok", summary: `v${v}` };
	return {
		status: "fail",
		summary: `v${v} (need ≥${MIN_NODE_MAJOR})`,
		hint: `upgrade Node — engines.node in package.json requires >=${MIN_NODE_MAJOR}.0.0`,
	};
}

async function checkBuildArtifacts(): Promise<CheckResult> {
	const repo = pluginRepoRoot(import.meta.url);
	const distEntry = path.join(repo, "dist", "cli", "run.js");
	try {
		await fs.access(distEntry);
		return { status: "ok", summary: `dist/ present at ${path.relative(repo, path.dirname(distEntry))}/` };
	} catch {
		return {
			status: "warn",
			summary: "dist/ missing (running from source via tsx)",
			hint: "run `npm run build` for faster startup once you're past dev",
		};
	}
}

async function checkBinary(bin: string, versionArgs: string[]): Promise<CheckResult> {
	try {
		const { stdout } = await execFileAsync(bin, versionArgs, { encoding: "utf8" });
		const first = stdout.split("\n")[0]?.trim() ?? "(found)";
		return { status: "ok", summary: first };
	} catch {
		return {
			status: "fail",
			summary: `\`${bin}\` not found or not runnable`,
			hint: `install ${bin} and ensure it is on $PATH`,
		};
	}
}

function checkTmuxEnv(): CheckResult {
	if (process.env.TMUX) return { status: "ok", summary: `$TMUX=${process.env.TMUX}` };
	return {
		status: "warn",
		summary: "$TMUX is unset",
		hint: "orcha run requires an active tmux session — start tmux before dispatching",
	};
}

async function checkGitRepo(cwd: string): Promise<CheckResult> {
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
		});
		return { status: "ok", summary: stdout.trim() };
	} catch {
		return {
			status: "fail",
			summary: "cwd is not inside a git repository",
			hint: "run `git init` (orcha needs a repo for worktree-isolated lanes)",
		};
	}
}

async function checkConfig(cwd: string): Promise<CheckResult> {
	const p = configPath(cwd);
	try {
		await fs.access(p);
	} catch {
		return {
			status: "fail",
			summary: "missing",
			hint: "run `orcha init` to scaffold .claude/orcha/",
		};
	}
	let cfg: Awaited<ReturnType<typeof readConfig>>;
	try {
		cfg = await readConfig(cwd);
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { status: "fail", summary: `parse error: ${msg}`, hint: `validate JSON in ${p}` };
	}
	const missingRoles = AGENT_ROLES.filter((r) => !cfg.roles?.[r]);
	if (missingRoles.length > 0) {
		return {
			status: "fail",
			summary: `roles missing: ${missingRoles.join(", ")}`,
			hint: "re-run `orcha init --force` to restore defaults",
		};
	}
	if (typeof cfg.web?.port !== "number") {
		return {
			status: "fail",
			summary: "web.port is not a number",
			hint: "set web.port in .claude/orcha/config.json (default 8099)",
		};
	}
	return { status: "ok", summary: `parsed; web.port=${cfg.web.port}` };
}

async function checkExamplePacket(cwd: string): Promise<CheckResult> {
	const promptPath = path.join(orchaDir(cwd), "example", "EXAMPLE-001", "PROMPT.md");
	try {
		const raw = await fs.readFile(promptPath, "utf8");
		const { frontmatter } = extractFrontmatter(raw);
		const id = frontmatter.id ?? "EXAMPLE-001";
		return { status: "ok", summary: `${id} (${path.relative(cwd, promptPath)})` };
	} catch {
		return {
			status: "fail",
			summary: "missing or unreadable",
			hint: "run `orcha init` to scaffold .claude/orcha/example/EXAMPLE-001/",
		};
	}
}

async function tryReadConfig(cwd: string): Promise<OrchaConfig | undefined> {
	try {
		return await readConfig(cwd);
	} catch {
		return undefined;
	}
}

async function checkGhForPrMode(cwd: string): Promise<CheckResult> {
	const version = await execTry("gh", ["--version"], { cwd });
	if (!version.ok) {
		return {
			status: "warn",
			summary: "`gh` not found on PATH (integration.mode=pr will fail)",
			hint: "install GitHub CLI (https://cli.github.com) and run `gh auth login`",
		};
	}
	const auth = await execTry("gh", ["auth", "status"], { cwd });
	if (!auth.ok) {
		return {
			status: "warn",
			summary: "`gh` is installed but not authenticated",
			hint: "run `gh auth login` so `orcha integrate --mode pr` can open PRs",
		};
	}
	const first = version.stdout.split("\n")[0]?.trim() ?? "(found)";
	return { status: "ok", summary: `${first} (auth ok)` };
}

async function checkConfiguredRepos(cwd: string, cfg: OrchaConfig): Promise<CheckResult> {
	const entries = Object.entries(cfg.repos ?? {});
	if (entries.length === 0) return { status: "ok", summary: "no repos configured" };
	const failures: string[] = [];
	for (const [name, repo] of entries) {
		const abs = path.isAbsolute(repo.path) ? repo.path : path.resolve(cwd, repo.path);
		try {
			await fs.access(abs);
		} catch {
			failures.push(`${name}: path ${abs} not accessible`);
			continue;
		}
		const r = await execTry("git", ["-C", abs, "rev-parse", "--git-dir"], { cwd });
		if (!r.ok) {
			failures.push(`${name}: ${abs} is not a git working tree`);
		}
	}
	if (failures.length === 0) {
		return { status: "ok", summary: `${entries.length}/${entries.length} repo paths exist and are git working trees` };
	}
	return {
		status: "fail",
		summary: failures.join("; "),
		hint: "fix the offending `repos.<name>.path` in .claude/orcha/config.json",
	};
}

async function checkMailboxForActiveBatch(cwd: string): Promise<CheckResult> {
	let top: Awaited<ReturnType<typeof readTopLevelState>>;
	try {
		top = await readTopLevelState(cwd);
	} catch {
		return { status: "ok", summary: "no top-level state yet (mail.enabled but no batch run)" };
	}
	const batchId = top.currentBatchId;
	if (!batchId) {
		return { status: "ok", summary: "no active batch (mailbox dir not required yet)" };
	}
	const dir = mailboxDir(cwd, batchId);
	try {
		const stat = await fs.stat(dir);
		if (!stat.isDirectory()) {
			return {
				status: "warn",
				summary: `${path.relative(cwd, dir)} exists but is not a directory`,
				hint: "delete the stale entry and re-run `orcha mail send` to recreate",
			};
		}
		return { status: "ok", summary: `present at ${path.relative(cwd, dir)}` };
	} catch {
		return {
			status: "warn",
			summary: `mailbox dir missing for batch ${batchId} (${path.relative(cwd, dir)})`,
			hint: "expected when mail.enabled but no message has been sent yet — first `orcha mail send` will create it",
		};
	}
}

async function execTry(
	cmd: string,
	args: string[],
	opts: { cwd?: string } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await execFileAsync(cmd, args, { cwd: opts.cwd, encoding: "utf8" });
		return { ok: true, stdout, stderr };
	} catch (err: unknown) {
		const e = err as { stdout?: string; stderr?: string };
		return { ok: false, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
	}
}

async function checkAgentPrompts(cwd: string): Promise<CheckResult> {
	const projectAgents = agentsDir(cwd);
	const pluginAgents = path.join(pluginRepoRoot(import.meta.url), ".claude", "agents");
	const projectMissing: string[] = [];
	const pluginMissing: string[] = [];
	for (const role of AGENT_ROLES) {
		const file = `orcha-${role}.md`;
		try {
			await fs.access(path.join(projectAgents, file));
		} catch {
			projectMissing.push(role);
		}
		try {
			await fs.access(path.join(pluginAgents, file));
		} catch {
			pluginMissing.push(role);
		}
	}
	if (projectMissing.length === 0) {
		return { status: "ok", summary: `4/4 in ${path.relative(cwd, projectAgents)}` };
	}
	const pluginCount = AGENT_ROLES.length - pluginMissing.length;
	if (pluginCount === AGENT_ROLES.length) {
		return {
			status: "warn",
			summary: `not in project; ${pluginCount}/4 found in plugin repo`,
			hint: "prompts load from plugin repo at runtime — re-run `orcha init` to copy them locally",
		};
	}
	return {
		status: "fail",
		summary: `missing: ${projectMissing.join(", ")} (plugin: ${pluginMissing.join(", ") || "complete"})`,
		hint: "agent prompts ship from .claude/agents/ in the orcha plugin repo",
	};
}
