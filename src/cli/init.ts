/**
 * `orcha init` — scaffold .claude/orcha/{config.json,agents,...} in the current project.
 *
 * Idempotent: re-running against an existing config exits non-zero unless
 * `--force` is passed. The default config matches SPEC § "Configuration & roles".
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
	agentsDir,
	configExists,
	configPath,
	orchaDir,
	topLevelStatePath,
	writeConfig,
	writeTopLevelState,
} from "../state/store.js";
import type { OrchaConfig } from "../types.js";
import { hasFlag } from "./_shared/args.js";
import { pluginRepoRoot } from "./_shared/paths.js";

const DEFAULT_CONFIG: OrchaConfig = {
	tasksRoot: "orcha-tasks",
	roles: {
		worker: { model: "inherit", thinking: "high" },
		reviewer: { model: "inherit", thinking: "high" },
		merger: { model: "inherit", thinking: "off" },
		supervisor: { model: "inherit", thinking: "high" },
	},
	tmux: { dashboardWindow: "orcha", popupSize: "90%" },
	web: { port: 8099 },
};

const AGENT_ROLES = ["worker", "reviewer", "merger", "supervisor"] as const;

const EXAMPLE_PROMPT = `---
id: EXAMPLE-001
slug: example-hello
deps: []
area: src/example
---
# Example task: write hello

This is a placeholder PROMPT.md so \`orcha doctor\` and the orchestrator have
something concrete to point at after \`orcha init\`. The task is intentionally
small but exercises the full pipeline (worker writes a file → reviewer checks
it → merger merges the lane commit). Replace with a real task packet (see
SPEC.md → "Task definition format") when you're ready to run.

## Goal
Create the file \`src/example/hello.txt\` containing exactly the line
\`hello from orcha\` (with a trailing newline). Commit it.

## Done when
- [ ] \`src/example/hello.txt\` exists with the expected content.
- [ ] The change is committed on the lane branch.
- [ ] STATUS.md records the step.
`;

const EXAMPLE_STATUS = `# STATUS — EXAMPLE-001

_pending_

(The worker rewrites this file as it makes progress. See SPEC.md.)
`;

export async function main(args: string[]): Promise<number> {
	if (hasFlag(args, "-h", "--help")) {
		console.log(usage());
		return 0;
	}

	const force = hasFlag(args, "-f", "--force");
	const cwd = process.cwd();
	const dir = orchaDir(cwd);

	if (await configExists(cwd)) {
		if (!force) {
			console.error(`already initialized at ${configPath(cwd)}; use --force to overwrite`);
			return 1;
		}
	}

	await fs.mkdir(dir, { recursive: true });
	await writeConfig(cwd, DEFAULT_CONFIG);
	await writeTopLevelState(cwd, { lastBatchIds: [], updatedAt: new Date().toISOString() });

	const agents = agentsDir(cwd);
	await fs.mkdir(agents, { recursive: true });
	const copied = await copyBundledAgentPrompts(agents);

	const examplePackets = path.join(dir, "example", "EXAMPLE-001");
	await fs.mkdir(examplePackets, { recursive: true });
	await writeIfMissing(path.join(examplePackets, "PROMPT.md"), EXAMPLE_PROMPT, force);
	await writeIfMissing(path.join(examplePackets, "STATUS.md"), EXAMPLE_STATUS, force);

	console.log(`orcha: initialized ${path.relative(cwd, dir) || dir}`);
	console.log(`  config:    ${rel(cwd, configPath(cwd))}`);
	console.log(`  state:     ${rel(cwd, topLevelStatePath(cwd))}`);
	console.log(
		`  agents:    ${rel(cwd, agents)}${copied > 0 ? ` (${copied} prompt${copied === 1 ? "" : "s"} copied)` : " (empty — prompts load from plugin repo)"}`,
	);
	console.log(`  example:   ${rel(cwd, examplePackets)}`);
	console.log("\nnext: run `orcha doctor` to validate the install.");
	return 0;
}

function usage(): string {
	return [
		"Usage: orcha init [--force]",
		"",
		"Scaffold .claude/orcha/ in the current project: config.json, state.json,",
		"agents/, and an example task packet at .claude/orcha/example/EXAMPLE-001/.",
		"",
		"Options:",
		"  -f, --force    overwrite an existing config.json",
	].join("\n");
}

async function writeIfMissing(filePath: string, body: string, force: boolean): Promise<void> {
	if (!force) {
		try {
			await fs.access(filePath);
			return;
		} catch {
			// fall through to write
		}
	}
	await fs.writeFile(filePath, body, "utf8");
}

async function copyBundledAgentPrompts(destDir: string): Promise<number> {
	const repo = pluginRepoRoot(import.meta.url);
	const sourceDir = path.join(repo, ".claude", "agents");
	let copied = 0;
	for (const role of AGENT_ROLES) {
		const src = path.join(sourceDir, `orcha-${role}.md`);
		const dest = path.join(destDir, `orcha-${role}.md`);
		try {
			await fs.copyFile(src, dest);
			copied += 1;
		} catch {
			// Bundled prompt missing — ignore; doctor will report it.
		}
	}
	return copied;
}

function rel(from: string, to: string): string {
	const r = path.relative(from, to);
	return r === "" ? to : r;
}
