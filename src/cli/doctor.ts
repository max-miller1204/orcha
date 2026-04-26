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
	orchaDir,
	readConfig,
} from "../state/store.js";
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
