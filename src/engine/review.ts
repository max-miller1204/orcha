/**
 * Inline review_step engine: pure helpers + orchestration glue used by
 * `orcha review-step`. Kept thin so the CLI module is mostly env/argv parsing.
 *
 * Three concerns live here:
 *   1. `buildReviewPrompt` — generate the user prompt sent to the reviewer
 *      subprocess (PROMPT.md + STATUS.md + optional diff).
 *   2. `parseVerdict` — extract `### Verdict: <WORD>` from the verdict file
 *      contents and map to `ReviewVerdict` (case-insensitive).
 *   3. `runInlineReview` — orchestrate a single review: spawn the reviewer,
 *      drain its events, read the verdict file, return a verdict.
 *
 * Counter management (`nextReviewIndex`) and STATUS.md munging
 * (`updateStatusReviewCounter`) are also here because they are pure-ish and
 * make CLI-level testing trivial.
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

import { spawnRole } from "../runtime/worker.js";
import { appendEvent, reviewsRoot } from "../state/store.js";
import type { ReviewType, ReviewVerdict, WorkerEvent } from "../types.js";

const execFileAsync = promisify(execFile);

// ---------- Counter management ----------

/**
 * Compute the next review index for a task by counting existing verdict files
 * in `reviewsRoot/<taskId>-R*-*.md`. Indexes are 1-based.
 */
export async function nextReviewIndex(
	projectRoot: string,
	batchId: string,
	taskId: string,
): Promise<number> {
	const dir = reviewsRoot(projectRoot, batchId);
	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch (err: unknown) {
		if (isErrnoNotFound(err)) return 1;
		throw err;
	}
	const prefix = `${taskId}-R`;
	const count = entries.filter((n) => n.startsWith(prefix) && n.endsWith(".md")).length;
	return count + 1;
}

function isErrnoNotFound(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

// ---------- STATUS.md update ----------

/**
 * Insert or replace the `**Review Counter:** N` header line at the top of
 * STATUS.md. Existing content (timestamped step blocks below the header) is
 * preserved verbatim. If the file does not exist, write a minimal header.
 */
export async function updateStatusReviewCounter(
	statusPath: string,
	counter: number,
): Promise<void> {
	const counterLine = `**Review Counter:** ${counter}`;
	let body: string;
	try {
		body = await fs.readFile(statusPath, "utf8");
	} catch (err: unknown) {
		if (isErrnoNotFound(err)) {
			await fs.writeFile(statusPath, `${counterLine}\n`, "utf8");
			return;
		}
		throw err;
	}
	const re = /^\*\*Review Counter:\*\*\s+\d+\s*$/m;
	const next = re.test(body) ? body.replace(re, counterLine) : `${counterLine}\n${body}`;
	if (next !== body) await fs.writeFile(statusPath, next, "utf8");
}

// ---------- Prompt generator ----------

export interface BuildReviewPromptOpts {
	type: ReviewType;
	step: number;
	taskId: string;
	batchId: string;
	verdictPath: string;
	promptMd: string;
	statusMd: string;
	/** Required when type === "code". */
	diff?: string;
	baseline?: string;
}

export function buildReviewPrompt(opts: BuildReviewPromptOpts): string {
	const lines: string[] = [];
	lines.push("INLINE: true");
	lines.push(`Review type: ${opts.type}`);
	lines.push(`Step: ${opts.step}`);
	lines.push(`Task id: ${opts.taskId}`);
	lines.push(`Batch id: ${opts.batchId}`);
	if (opts.type === "code" && opts.baseline) {
		lines.push(`Baseline: ${opts.baseline}`);
	}
	lines.push("");
	lines.push(`Write your full review to: ${opts.verdictPath}`);
	lines.push(
		"End that file with a heading line on its own (no trailing text):",
	);
	lines.push("    ### Verdict: APPROVE");
	lines.push("(or `REVISE` / `RETHINK`). Then exit. Do not print the verdict on stdout.");
	lines.push("");
	lines.push("---");
	lines.push("## PROMPT.md (worker's task)");
	lines.push("");
	lines.push(opts.promptMd.trim());
	lines.push("");
	lines.push("---");
	lines.push("## STATUS.md (worker's progress so far)");
	lines.push("");
	lines.push(opts.statusMd.trim() || "(STATUS.md is empty)");
	if (opts.type === "code") {
		lines.push("");
		lines.push("---");
		lines.push(
			`## git diff ${opts.baseline ?? "<baseline>"}..HEAD`,
		);
		lines.push("");
		lines.push("```diff");
		lines.push((opts.diff ?? "(no diff)").trim() || "(empty diff)");
		lines.push("```");
	}
	return lines.join("\n");
}

// ---------- Verdict parser ----------

/**
 * Parse a verdict file. Returns the matched verdict, or `UNAVAILABLE` if no
 * `### Verdict: <WORD>` line is present (or the word is unrecognized).
 *
 * Last match wins so the reviewer can reason aloud above the verdict line.
 * Match is case-insensitive on the WORD.
 */
export function parseVerdict(content: string): ReviewVerdict {
	const matches = [...content.matchAll(/^###\s+Verdict:\s+([A-Za-z]+)\s*$/gm)];
	if (matches.length === 0) return "UNAVAILABLE";
	const word = (matches[matches.length - 1][1] ?? "").toUpperCase();
	if (word === "APPROVE" || word === "REVISE" || word === "RETHINK") return word;
	return "UNAVAILABLE";
}

// ---------- Diff helper ----------

export async function captureGitDiff(baseline: string, cwd: string): Promise<string> {
	const { stdout } = await execFileAsync("git", ["diff", `${baseline}..HEAD`], {
		cwd,
		maxBuffer: 32 * 1024 * 1024,
	});
	return stdout;
}

// ---------- System-prompt resolver ----------

/**
 * Locate the reviewer's system prompt file. Mirrors the orchestrator's
 * resolution order: project-local `.claude/orcha/agents/` first, then
 * `.claude/agents/`. Re-implemented locally to avoid pulling the orchestrator
 * graph into the CLI subcommand.
 */
export async function resolveReviewerSystemPrompt(projectRoot: string): Promise<string> {
	const candidates = [
		path.join(projectRoot, ".claude", "orcha", "agents", "orcha-reviewer.md"),
		path.join(projectRoot, ".claude", "agents", "orcha-reviewer.md"),
	];
	for (const c of candidates) {
		try {
			await fs.access(c);
			return c;
		} catch {
			// next
		}
	}
	throw new Error(
		`orcha review-step: no reviewer system prompt found (looked in ${candidates.join(", ")})`,
	);
}

// ---------- Orchestration glue ----------

export interface RunInlineReviewOpts {
	projectRoot: string;
	batchId: string;
	taskId: string;
	batchDir: string;
	statusPath: string;
	worktree: string;
	type: ReviewType;
	step: number;
	baseline?: string;
	promptMd: string;
	statusMd: string;
	verdictPath: string;
	systemPromptFile: string;
	model: string | "inherit";
	claudeBin?: string;
}

export interface InlineReviewResult {
	verdict: ReviewVerdict;
	verdictPath: string;
	exitCode: number;
	/** Concatenated message events from the reviewer (for stdout fallback parse). */
	transcript: string;
}

/**
 * Spawn the reviewer subprocess, wait for exit, and parse the verdict file.
 *
 * Workers' `spawnRole` is reused — no separate claude-spawning. The reviewer
 * runs with `lane: -1` to flag it as out-of-band (not a wave lane).
 */
export async function runInlineReview(opts: RunInlineReviewOpts): Promise<InlineReviewResult> {
	let diff: string | undefined;
	if (opts.type === "code") {
		if (!opts.baseline) {
			throw new Error("runInlineReview: --baseline is required for type=code");
		}
		diff = await captureGitDiff(opts.baseline, opts.worktree);
	}
	const prompt = buildReviewPrompt({
		type: opts.type,
		step: opts.step,
		taskId: opts.taskId,
		batchId: opts.batchId,
		verdictPath: opts.verdictPath,
		promptMd: opts.promptMd,
		statusMd: opts.statusMd,
		diff,
		baseline: opts.baseline,
	});

	// Make sure the reviews dir exists so the reviewer's Write tool succeeds.
	await fs.mkdir(path.dirname(opts.verdictPath), { recursive: true });

	const handle = spawnRole({
		role: "reviewer",
		taskId: opts.taskId,
		batchId: opts.batchId,
		lane: -1,
		worktree: opts.worktree,
		statusPath: opts.statusPath,
		model: opts.model,
		thinking: "high",
		systemPromptFile: opts.systemPromptFile,
		prompt,
		cwd: opts.worktree,
		batchDir: opts.batchDir,
		claudeBin: opts.claudeBin,
	});

	// Drain events so the iterator does not back-pressure the child. We do not
	// append these to events.ndjson — the CLI emits its own tool_use / tool_result
	// pair around this call so the dashboard sees one coherent reviewer activity
	// rather than a flood of inner stream-json events.
	let transcript = "";
	for await (const ev of handle.events) {
		if (ev.type === "message") transcript += `${ev.text}\n`;
		// Surface reviewer stderr to ours so humans tailing a manual call see it.
		if (ev.type === "error") process.stderr.write(`[reviewer] ${ev.message}`);
	}
	const exitCode = await handle.done;

	let verdict: ReviewVerdict;
	try {
		const body = await fs.readFile(opts.verdictPath, "utf8");
		verdict = parseVerdict(body);
		if (verdict === "UNAVAILABLE") {
			// File exists but no parseable verdict line — try the transcript as
			// a fallback so a reviewer that printed the verdict to stdout (instead
			// of writing the file as instructed) is not lost.
			verdict = parseVerdict(transcript);
		}
	} catch (err: unknown) {
		if (!isErrnoNotFound(err)) throw err;
		// No file written — last-ditch transcript parse.
		verdict = parseVerdict(transcript);
	}

	return { verdict, verdictPath: opts.verdictPath, exitCode, transcript };
}

// ---------- Event helpers (re-exported convenience) ----------

/**
 * Emit a `tool_use` event marking the start of an inline review. The dashboard
 * derives its sub-row from these.
 */
export async function emitReviewStarted(
	projectRoot: string,
	batchId: string,
	taskId: string,
	type: ReviewType,
	step: number,
	reviewIndex: number,
): Promise<void> {
	const padded = String(reviewIndex).padStart(3, "0");
	const ev: WorkerEvent = {
		type: "tool_use",
		taskId,
		tool: "review_step",
		summary: `${type} step ${step} R${padded}`,
		ts: new Date().toISOString(),
	};
	await appendEvent(projectRoot, batchId, ev);
}

export async function emitReviewDone(
	projectRoot: string,
	batchId: string,
	taskId: string,
	ok: boolean,
): Promise<void> {
	const ev: WorkerEvent = {
		type: "tool_result",
		taskId,
		tool: "review_step",
		ok,
		ts: new Date().toISOString(),
	};
	await appendEvent(projectRoot, batchId, ev);
}
