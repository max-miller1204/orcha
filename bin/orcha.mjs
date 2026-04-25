#!/usr/bin/env node
/**
 * orcha CLI — subcommand dispatcher.
 *
 * v1 stubs for every subcommand the spec promises. Real implementations land
 * in Wave 3 (`init`, `doctor`, `status` in the CLI chunk; `run` and
 * `dashboard` in the engine and dashboard chunks).
 */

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

function todo(name) {
	console.log(`TODO: orcha ${name} (Wave 3)`);
	process.exit(0);
}

const args = process.argv.slice(2);
const sub = args[0];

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

todo(sub);
