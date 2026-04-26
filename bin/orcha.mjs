#!/usr/bin/env node
/**
 * orcha CLI — subcommand dispatcher.
 *
 * Each subcommand lives in `src/cli/<name>.ts` (compiled or via tsx-style
 * runtime). The dispatcher lazy-imports only the subcommand the user asked
 * for so adding a new dependency to one subcommand does not slow startup of
 * unrelated ones.
 *
 * Each subcommand module exports `main(args: string[]): Promise<number>`
 * (locked in the Wave 3 scaffold; chunks must respect this signature).
 */

import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Register tsx so the dispatcher can lazy-import .ts subcommand modules from
// src/cli/ without a build step. Falls back to dist/ silently if tsx is not
// installed (production install).
try {
	register("tsx/esm", import.meta.url);
} catch {
	// tsx unavailable — dist/ build is required for runtime execution
}

const SUBCOMMANDS = {
	init: "Scaffold .claude/orcha/{config.json,agents,...} in the current project",
	doctor: "Validate the orcha install (tmux, claude, git, config)",
	run: "Execute one or more PROMPT.md task packets via the orchestrator",
	status: "Print current batch state",
	dashboard: "Launch the live dashboard (--tui for in-tmux, default for web)",
	pause: "Pause the active batch after current tasks finish",
	resume: "Resume a paused batch",
	abort: "Abort the active batch (use --hard for immediate termination)",
	integrate: "Merge the orch branch into the working branch",
	// v2 additions (Wave 5 ships stubs; Wave 6 leaves fill in implementations).
	"review-step": "Request an inline mid-task review (called by workers)",
	mail: "Send/check/inspect inter-agent mail (mail send|check|history|broadcast)",
};

function usage() {
	const lines = [
		"orcha — Claude-Code-native multi-agent task orchestrator",
		"",
		"Usage: orcha <subcommand> [options]",
		"",
		"Subcommands:",
	];
	const width = Math.max(...Object.keys(SUBCOMMANDS).map((k) => k.length));
	for (const [name, desc] of Object.entries(SUBCOMMANDS)) {
		lines.push(`  ${name.padEnd(width)}  ${desc}`);
	}
	return lines.join("\n");
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

const args = process.argv.slice(2);
const sub = args[0];
const rest = args.slice(1);

if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
	console.log(usage());
	process.exit(sub ? 0 : 1);
}

if (sub === "--version" || sub === "-v") {
	const pkg = await import("../package.json", { with: { type: "json" } });
	console.log(pkg.default.version);
	process.exit(0);
}

if (!(sub in SUBCOMMANDS)) {
	console.error(`orcha: unknown subcommand "${sub}"`);
	console.error("");
	console.error(usage());
	process.exit(1);
}

// Lazy-import the subcommand module. Source lives at src/cli/<sub>.ts; once
// compiled to dist/, the same path resolves under dist/cli/<sub>.js. The
// dispatcher tries both so it works pre- and post-build.
async function loadSubcommand(name) {
	const candidates = [
		resolve(repoRoot, "dist", "cli", `${name}.js`),
		resolve(repoRoot, "src", "cli", `${name}.ts`),
		resolve(repoRoot, "src", "cli", `${name}.tsx`),
	];
	for (const p of candidates) {
		try {
			return await import(pathToFileURL(p).href);
		} catch (err) {
			if (err && err.code === "ERR_MODULE_NOT_FOUND") continue;
			if (err && err.code === "ERR_UNKNOWN_FILE_EXTENSION") continue;
			throw err;
		}
	}
	throw new Error(`orcha: subcommand "${name}" has no implementation module yet`);
}

const mod = await loadSubcommand(sub);
if (typeof mod.main !== "function") {
	console.error(`orcha: subcommand "${sub}" module is missing exported main(args)`);
	process.exit(2);
}
const exitCode = await mod.main(rest);
process.exit(typeof exitCode === "number" ? exitCode : 0);
