/**
 * Worker driver: spawn a `claude -p` subprocess in a given role and parse its
 * `--output-format stream-json` output into orcha's WorkerEvent stream.
 *
 * This module knows nothing about tmux. The orchestrator decides where the
 * spawned process actually runs (in a tmux pane, in a plain subshell, etc.).
 * Wave 3's orchestrator wires this together with `runtime/tmux.ts`.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import {
	ENV_VARS,
	type ReviewLevel,
	type Role,
	type TaskRole,
	type ThinkingBudget,
	type WorkerEvent,
} from "../types.js";

export interface SpawnRoleOpts {
	role: Role;
	taskId: string;
	batchId: string;
	lane: number;
	worktree: string;
	statusPath: string;

	/** Resolved model id, or "inherit" to let claude pick from its env. */
	model: string | "inherit";
	thinking: ThinkingBudget;

	/** Path to the role's system prompt file (.claude/agents/orcha-<role>.md). */
	systemPromptFile: string;

	/** User prompt sent to claude. Typically the task's PROMPT.md contents. */
	prompt: string;

	/** Working directory for the spawned process (usually the worktree). */
	cwd: string;

	/** Extra env vars merged on top of process.env and the standard ORCHA_* set. */
	extraEnv?: Record<string, string>;

	/**
	 * Override the claude binary. Defaults to `claude` from PATH.
	 */
	claudeBin?: string;

	// ---------- v2 (optional) ----------
	//
	// When set, these surface to the spawned process via ORCHA_REPO,
	// ORCHA_REVIEW_LEVEL, and ORCHA_BATCH_DIR. Workers gate v2 behavior
	// (mail polling, inline review_step) on their presence — v1 batches
	// leave these undefined and behave exactly as before.

	/** v2 polyrepo: which repo this task targets (matches a key in config.repos). */
	repo?: string;
	/** v2 inline review_step: how aggressively the worker should self-review. */
	reviewLevel?: ReviewLevel;
	/** v2: absolute path to the batch's state directory (.../batches/<batchId>). */
	batchDir?: string;
}

export interface RoleHandle {
	child: ChildProcessWithoutNullStreams;
	events: AsyncIterable<WorkerEvent>;
	/** Resolves with the process's exit code when it terminates. */
	done: Promise<number>;
}

const FALLBACK_ROLE: TaskRole = "worker";

function mapThinkingBudget(t: ThinkingBudget): "disabled" | "adaptive" | "enabled" | null {
	switch (t) {
		case "off":
			return null;
		case "low":
			return "adaptive";
		case "medium":
		case "high":
			return "enabled";
	}
}

/**
 * Build the argv for a `claude -p` invocation.
 *
 * Exposed for testing and for the orchestrator to log/preview the exact
 * command before spawning.
 */
export function buildClaudeArgs(opts: SpawnRoleOpts): string[] {
	const args: string[] = ["-p"];
	if (opts.model !== "inherit") {
		args.push("--model", opts.model);
	}
	// claude --thinking accepts disabled|adaptive|enabled. Map orcha's
	// off|low|medium|high enum at the boundary so RoleConfig stays stable.
	const claudeThinking = mapThinkingBudget(opts.thinking);
	if (claudeThinking !== null) {
		args.push("--thinking", claudeThinking);
	}
	args.push("--output-format", "stream-json");
	args.push("--verbose"); // claude requires --verbose with --print + stream-json
	args.push("--append-system-prompt", `@${opts.systemPromptFile}`);
	return args;
}

export function buildRoleEnv(opts: SpawnRoleOpts): Record<string, string> {
	const env: Record<string, string> = {
		...(process.env as Record<string, string>),
		[ENV_VARS.BATCH_ID]: opts.batchId,
		[ENV_VARS.TASK_ID]: opts.taskId,
		[ENV_VARS.LANE]: String(opts.lane),
		[ENV_VARS.ROLE]: opts.role,
		[ENV_VARS.WORKTREE]: opts.worktree,
		[ENV_VARS.STATUS_PATH]: opts.statusPath,
	};
	// v2: only emit when the orchestrator has values for them. Worker prompt
	// gates behavior on presence (not on truthy strings).
	if (opts.repo !== undefined) env[ENV_VARS.REPO] = opts.repo;
	if (opts.reviewLevel !== undefined) {
		env[ENV_VARS.REVIEW_LEVEL] = String(opts.reviewLevel);
	}
	if (opts.batchDir !== undefined) env[ENV_VARS.BATCH_DIR] = opts.batchDir;
	return { ...env, ...(opts.extraEnv ?? {}) };
}

export function spawnRole(opts: SpawnRoleOpts): RoleHandle {
	const bin = opts.claudeBin ?? "claude";
	const args = buildClaudeArgs(opts);
	const child = spawn(bin, args, {
		cwd: opts.cwd,
		env: buildRoleEnv(opts),
		stdio: ["pipe", "pipe", "pipe"],
	}) as ChildProcessWithoutNullStreams;

	child.stdin.write(opts.prompt);
	child.stdin.end();

	const events = parseStreamJson(child, opts.taskId, opts.role);
	const done = new Promise<number>((resolve) => {
		child.once("exit", (code) => resolve(code ?? 0));
	});
	return { child, events, done };
}

/**
 * Convert claude's `--output-format stream-json` lines into WorkerEvents.
 *
 * The wire format is one JSON object per line. We translate the canonical
 * shapes (assistant message, tool_use, tool_result, ...) into orcha's
 * WorkerEvent discriminated union. Unknown shapes pass through as `message`
 * events with the raw JSON as text — better to surface than to drop.
 */
async function* parseStreamJson(
	child: ChildProcessWithoutNullStreams,
	taskId: string,
	role: Role,
): AsyncGenerator<WorkerEvent> {
	const ts = () => new Date().toISOString();
	const taskRole: TaskRole = role === "supervisor" ? FALLBACK_ROLE : role;

	yield { type: "start", taskId, role: taskRole, ts: ts() };

	let buf = "";
	const queue: WorkerEvent[] = [];
	let resolveNext: (() => void) | undefined;

	const pump = () => {
		if (resolveNext) {
			const r = resolveNext;
			resolveNext = undefined;
			r();
		}
	};

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buf += chunk;
		let nl: number;
		while ((nl = buf.indexOf("\n")) !== -1) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (!line) continue;
			try {
				const obj = JSON.parse(line);
				const ev = translate(obj, taskId, ts());
				if (ev) queue.push(ev);
			} catch {
				queue.push({ type: "message", taskId, text: line, ts: ts() });
			}
		}
		pump();
	});

	let finished = false;
	let exitCode = 0;
	child.once("exit", (code) => {
		exitCode = code ?? 0;
		finished = true;
		pump();
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		queue.push({ type: "error", taskId, message: chunk.toString(), ts: ts() });
		pump();
	});

	while (true) {
		while (queue.length > 0) {
			yield queue.shift() as WorkerEvent;
		}
		if (finished) break;
		await new Promise<void>((r) => {
			resolveNext = r;
		});
	}

	yield { type: "exit", taskId, code: exitCode, ts: ts() };
}

interface ClaudeStreamObj {
	type?: string;
	subtype?: string;
	message?: { content?: Array<{ type?: string; text?: string; name?: string; input?: unknown }> };
	tool_use?: { name?: string; input?: unknown };
	tool_result?: { is_error?: boolean; tool_use_id?: string; tool_name?: string };
}

function translate(obj: ClaudeStreamObj, taskId: string, ts: string): WorkerEvent | null {
	const t = obj.type;
	if (t === "assistant" || t === "message") {
		const text = (obj.message?.content ?? [])
			.filter((c) => c.type === "text")
			.map((c) => c.text ?? "")
			.join("");
		if (text) return { type: "message", taskId, text, ts };
		return null;
	}
	if (t === "tool_use" || obj.tool_use) {
		const tu = obj.tool_use ?? (obj.message?.content ?? []).find((c) => c.type === "tool_use");
		const name = (tu as { name?: string } | undefined)?.name ?? "unknown";
		return { type: "tool_use", taskId, tool: name, ts };
	}
	if (t === "tool_result" || obj.tool_result) {
		const tr = obj.tool_result;
		return {
			type: "tool_result",
			taskId,
			tool: tr?.tool_name ?? "unknown",
			ok: !(tr?.is_error ?? false),
			ts,
		};
	}
	if (t === "thinking") {
		return { type: "thinking", taskId, ts };
	}
	return null;
}
