/**
 * Orchestration engine — dispatch loop.
 *
 * Locked exports (Wave 3 scaffold; the engine chunk fills in implementations
 * but cannot change these signatures):
 *
 * - `interface OrchestratorRunOptions`
 * - `async function runOrchestrator(opts: OrchestratorRunOptions): Promise<OrchestratorRunResult>`
 *
 * The `src/cli/run.ts` stub will parse argv and call `runOrchestrator()`. The
 * dashboards do NOT call this file — they only read state files written by
 * the engine (locked file contracts from Wave 1).
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

import {
	assignLanesPerWave,
	DEFAULT_REPO_NAME,
	parsePromptPacket,
	partitionByRepo,
	repoOf,
	topoSort,
	validateNoCrossRepoDeps,
} from "./dag.js";
import { type ControlChannel, openControlChannel, waitWhilePaused } from "./control.js";
import { integrateBatch } from "./integrate.js";
import {
	appendEvent,
	batchDir,
	configExists,
	controlFifoPath,
	laneWorktreeDirForRepo,
	readConfig,
	readTopLevelState,
	writeBatchState,
	writeTopLevelState,
} from "../state/store.js";
import * as tmux from "../runtime/tmux.js";
import { spawnRole } from "../runtime/worker.js";
import type {
	BatchState,
	OrchaConfig,
	RepoBatchState,
	TaskPacket,
	TaskRole,
	TaskState,
	TaskStateName,
	WorkerEvent,
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface OrchestratorRunOptions {
	/** Absolute paths to PROMPT.md packets, or task IDs the engine resolves. */
	promptPaths: string[];
	/** If true, print the planned wave/lane plan and exit without running. */
	dryRun: boolean;
	/** Optional path to .claude/orcha/config.json. Defaults to project-relative. */
	configPath?: string;
	/** Optional explicit project root. Defaults to process.cwd(). */
	cwd?: string;
}

export interface OrchestratorRunResult {
	batchId: string;
	exitCode: number;
	/** Final batch state at termination — present on both success and partial-failure runs. */
	finalState?: BatchState;
}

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

export async function runOrchestrator(
	opts: OrchestratorRunOptions,
): Promise<OrchestratorRunResult> {
	const projectRoot = opts.cwd ?? process.cwd();

	// 1. Resolve config (default if absent — the engine should be usable in a
	//    repo that has not been `orcha init`'d yet).
	const config = (await configExists(projectRoot))
		? await readConfig(projectRoot)
		: DEFAULT_CONFIG;

	// 2. Parse PROMPT.md packets.
	if (opts.promptPaths.length === 0) {
		throw new Error("orcha run: no PROMPT.md paths provided");
	}
	const packets = await Promise.all(
		opts.promptPaths.map((p) => parsePromptPacket(path.resolve(projectRoot, p))),
	);

	// 3. Resolve per-repo dispatch (v2). Falls back to a single implicit
	//    `default` repo at projectRoot when config.repos is absent → v1 batches
	//    behave exactly as before.
	const defaultRepoName = config.defaultRepo ?? DEFAULT_REPO_NAME;
	const repos = resolveRepos(config, projectRoot, defaultRepoName);
	for (const p of packets) {
		const r = repoOf(p, defaultRepoName);
		if (!repos[r]) {
			throw new Error(
				`orcha run: task "${p.id}" targets repo "${r}", which is not configured ` +
					`(known: ${Object.keys(repos).join(", ")}).`,
			);
		}
	}
	validateNoCrossRepoDeps(packets, defaultRepoName);

	// 4. Per-repo topo sort, then zip into global waves so lanes stay shared
	//    across repos within a wall-clock wave (lane numbers stay global).
	const waves = buildGlobalWaves(packets, defaultRepoName);
	const maxLanes = Math.max(...waves.map((w) => w.length), 1);
	const laneAssignments = assignLanesPerWave(waves, maxLanes);

	// 5. Build initial batch state. Always populate `repos` (even for the
	//    implicit-default v1 case) so downstream consumers — `orcha integrate`,
	//    auto-integrate, dashboards — have one shape to read.
	const batchId = makeBatchId();
	const repoBatchStates = await captureRepoBatchStates(repos, batchId);
	const state = initialBatchState(
		batchId,
		waves,
		laneAssignments,
		packets,
		defaultRepoName,
		repoBatchStates,
	);

	// 6. Dry run? Print plan and bail.
	if (opts.dryRun) {
		printDryRunPlan(state, packets, repos, projectRoot);
		return { batchId, exitCode: 0, finalState: state };
	}

	// 7. Real run — require tmux, persist state, set up control FIFO.
	tmux.requireTmuxSession();
	await writeBatchState(projectRoot, state);
	await updateTopLevelStatePointer(projectRoot, batchId);

	// Create the orch branch in every repo before any worktree adds.
	for (const rs of Object.values(repoBatchStates)) {
		await ensureBranch(rs.path, rs.orchBranch);
	}

	const control = await openControlChannel(controlFifoPath(projectRoot));

	const ctx: DispatchCtx = {
		projectRoot,
		batchId,
		config,
		state,
		repos,
		defaultRepoName,
		control,
		packetsById: Object.fromEntries(packets.map((p) => [p.id, p])),
	};

	try {
		for (const wave of waves) {
			if (control.aborted) break;
			await waitWhilePaused(control);
			if (control.aborted) break;

			await Promise.all(wave.map((taskId) => runTask(taskId, ctx)));
		}
	} finally {
		await control.close();
		await writeBatchState(projectRoot, state);
	}

	const failedCount = Object.values(state.taskStates).filter((t) => t.state === "failed").length;
	const exitCode = failedCount > 0 || control.aborted ? 1 : 0;

	// Terminal hook: if the batch completed cleanly and the user opted into
	// auto-integration, fold the orch branch back into base before returning.
	// Manual mode (the default) is a no-op — the user runs `orcha integrate`.
	// On any failure here the orch branch survives so the user can recover via
	// `orcha integrate --mode <m>` manually.
	const integrationMode = config.integration?.mode ?? "manual";
	if (exitCode === 0 && integrationMode !== "manual") {
		try {
			const result = await integrateBatch(batchId, integrationMode, {
				projectRoot,
				batchState: state,
				remote: config.integration?.remote,
				prBase: config.integration?.prBase,
			});
			state.integrationState = {
				mode: result.mode,
				attemptedAt: new Date().toISOString(),
				result: result.result,
				detail: result.detail,
			};
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			state.integrationState = {
				mode: integrationMode,
				attemptedAt: new Date().toISOString(),
				result: "failed",
				detail: `integrateBatch threw: ${msg}`,
			};
		}
		await writeBatchState(projectRoot, state);
	}

	return { batchId, exitCode, finalState: state };
}

// ---------- internals ----------

interface ResolvedRepo {
	name: string;
	path: string;
	defaultBranch: string;
}

interface DispatchCtx {
	projectRoot: string;
	batchId: string;
	config: OrchaConfig;
	state: BatchState;
	repos: Record<string, ResolvedRepo>;
	defaultRepoName: string;
	control: ControlChannel;
	packetsById: Record<string, TaskPacket>;
}

function initialBatchState(
	batchId: string,
	waves: string[][],
	laneAssignments: Record<string, number>,
	packets: TaskPacket[],
	defaultRepoName: string,
	repoBatchStates: Record<string, RepoBatchState>,
): BatchState {
	const taskStates: Record<string, TaskState> = {};
	for (const p of packets) {
		const repo = repoOf(p, defaultRepoName);
		taskStates[p.id] = {
			id: p.id,
			role: "worker",
			state: "pending",
			lane: laneAssignments[p.id] ?? 0,
			repo,
		};
	}
	return {
		id: batchId,
		createdAt: new Date().toISOString(),
		waves,
		laneAssignments,
		taskStates,
		repos: repoBatchStates,
	};
}

function resolveRepos(
	config: OrchaConfig,
	projectRoot: string,
	defaultRepoName: string,
): Record<string, ResolvedRepo> {
	if (!config.repos || Object.keys(config.repos).length === 0) {
		return {
			[defaultRepoName]: {
				name: defaultRepoName,
				path: projectRoot,
				defaultBranch: "",
			},
		};
	}
	const out: Record<string, ResolvedRepo> = {};
	for (const [name, cfg] of Object.entries(config.repos)) {
		const abs = path.isAbsolute(cfg.path) ? cfg.path : path.resolve(projectRoot, cfg.path);
		out[name] = { name, path: abs, defaultBranch: cfg.defaultBranch };
	}
	return out;
}

async function captureRepoBatchStates(
	repos: Record<string, ResolvedRepo>,
	batchId: string,
): Promise<Record<string, RepoBatchState>> {
	const orchBranch = `orcha/${batchId}`;
	const out: Record<string, RepoBatchState> = {};
	for (const r of Object.values(repos)) {
		const baseBranch = await captureBaseBranch(r);
		out[r.name] = { path: r.path, baseBranch, orchBranch };
	}
	return out;
}

async function captureBaseBranch(repo: ResolvedRepo): Promise<string> {
	try {
		const out = await git(repo.path, ["symbolic-ref", "--short", "HEAD"]);
		return out.trim();
	} catch {
		throw new Error(
			`orcha run: repo "${repo.name}" at ${repo.path} has a detached HEAD ` +
				"(no symbolic-ref). Check out a branch (e.g. `git -C " +
				repo.path +
				" switch <branch>`) and re-run.",
		);
	}
}

/**
 * Build per-repo topo waves, then merge into a single global wave list by
 * zipping waves position-wise: global wave N is the union of every repo's
 * wave N (or empty for repos that ran out). Lane numbers stay global so
 * worktree branch names don't collide across repos.
 */
function buildGlobalWaves(packets: TaskPacket[], defaultRepoName: string): string[][] {
	const partitioned = partitionByRepo(packets, defaultRepoName);
	const perRepoWaves: string[][][] = [];
	for (const repoPackets of partitioned.values()) {
		perRepoWaves.push(topoSort(repoPackets));
	}
	const depth = Math.max(0, ...perRepoWaves.map((w) => w.length));
	const global: string[][] = [];
	for (let i = 0; i < depth; i++) {
		const merged: string[] = [];
		for (const repoWaves of perRepoWaves) {
			if (i < repoWaves.length) merged.push(...repoWaves[i]);
		}
		global.push(merged);
	}
	return global;
}

function makeBatchId(): string {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
	return `batch-${stamp}`;
}

function printDryRunPlan(
	state: BatchState,
	packets: TaskPacket[],
	repos: Record<string, ResolvedRepo>,
	projectRoot: string,
): void {
	const byId = Object.fromEntries(packets.map((p) => [p.id, p]));
	const repoNames = Object.keys(repos);
	const isImplicitDefault =
		repoNames.length === 1 && repoNames[0] === DEFAULT_REPO_NAME;
	console.log(`batch ${state.id} (dry-run)`);
	console.log(`tasks: ${packets.length} · waves: ${state.waves.length}`);
	if (!isImplicitDefault) {
		console.log("repos:");
		for (const name of repoNames) {
			console.log(`  ${name}: ${repos[name].path}`);
		}
	}
	for (const [i, wave] of state.waves.entries()) {
		console.log(`  wave ${i + 1} (${wave.length} task${wave.length === 1 ? "" : "s"}):`);
		for (const id of wave) {
			const lane = state.laneAssignments[id] ?? 0;
			const slug = byId[id]?.slug ?? id;
			const repo = state.taskStates[id]?.repo;
			if (isImplicitDefault) {
				console.log(`    lane-${lane}  ${id}  (${slug})`);
			} else {
				const wt = repo ? laneWorktreeDirForRepo(projectRoot, repo, lane) : "";
				console.log(
					`    lane-${lane}  ${id}  (${slug})  repo=${repo}  worktree=${wt}`,
				);
			}
		}
	}
}

async function updateTopLevelStatePointer(projectRoot: string, batchId: string): Promise<void> {
	const cur = await readTopLevelState(projectRoot);
	const lastBatchIds = [batchId, ...cur.lastBatchIds.filter((b) => b !== batchId)].slice(0, 20);
	await writeTopLevelState(projectRoot, {
		currentBatchId: batchId,
		lastBatchIds,
		updatedAt: new Date().toISOString(),
	});
}

async function ensureBranch(projectRoot: string, branch: string): Promise<void> {
	const exists = await branchExists(projectRoot, branch);
	if (exists) return;
	await git(projectRoot, ["branch", branch]);
}

async function branchExists(projectRoot: string, branch: string): Promise<boolean> {
	try {
		await git(projectRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
		return true;
	} catch {
		return false;
	}
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
	return stdout;
}

async function ensureLaneWorktree(
	projectRoot: string,
	repoName: string,
	repoPath: string,
	lane: number,
	orchBranch: string,
	role: TaskRole,
): Promise<{ worktree: string; laneBranch: string }> {
	const worktree = laneWorktreeDirForRepo(projectRoot, repoName, lane);
	const laneBranch = `${orchBranch}-lane-${lane}`;

	await fs.mkdir(path.dirname(worktree), { recursive: true });

	const registered = await listWorktreePaths(repoPath);
	if (!registered.has(worktree)) {
		if (!(await branchExists(repoPath, laneBranch))) {
			await git(repoPath, ["branch", laneBranch, orchBranch]);
		}
		await git(repoPath, ["worktree", "add", worktree, laneBranch]);
		return { worktree, laneBranch };
	}

	// Lane worktree already registered. Reset semantics depend on role:
	//   - worker: this is the start of a new task on this lane (cross-wave
	//     reuse, or a stale leftover from a prior batch). Ensure the lane
	//     branch exists, check it out, and fast-forward to the current orch
	//     HEAD so the worker starts from up-to-date state.
	//   - reviewer / merger: they observe what the worker left. Resetting
	//     here would nuke the worker's commits before they can be reviewed
	//     or merged. Do not touch the worktree's branch state.
	if (!(await branchExists(repoPath, laneBranch))) {
		await git(repoPath, ["branch", laneBranch, orchBranch]);
	}
	if (role === "worker") {
		await git(worktree, ["checkout", laneBranch]);
		await git(worktree, ["reset", "--hard", orchBranch]);
	}
	return { worktree, laneBranch };
}

async function listWorktreePaths(repoPath: string): Promise<Set<string>> {
	try {
		const out = await git(repoPath, ["worktree", "list", "--porcelain"]);
		const paths = new Set<string>();
		for (const line of out.split("\n")) {
			if (line.startsWith("worktree ")) paths.add(line.slice("worktree ".length).trim());
		}
		return paths;
	} catch {
		return new Set();
	}
}

async function resolveSystemPromptFile(projectRoot: string, role: TaskRole): Promise<string> {
	const candidates = [
		path.join(projectRoot, ".claude", "orcha", "agents", `orcha-${role}.md`),
		path.join(projectRoot, ".claude", "agents", `orcha-${role}.md`),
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
		`orcha: no system-prompt file found for role "${role}" (looked in ${candidates.join(", ")})`,
	);
}

async function buildRolePrompt(
	role: TaskRole,
	packet: TaskPacket,
	worktree: string,
	branches?: { orchBranch: string; laneBranch: string },
): Promise<string> {
	if (role === "worker") {
		return await fs.readFile(packet.promptPath, "utf8");
	}
	if (role === "reviewer") {
		return [
			`Task id: ${packet.id}`,
			`Worktree: ${worktree}`,
			`Status: ${packet.statusPath}`,
			"Review the worker's output per your system prompt and emit APPROVE / REVISE / REJECT.",
		].join("\n");
	}
	// merger — system prompt requires the branch names verbatim ("never invent or derive them")
	if (!branches) throw new Error("buildRolePrompt: merger needs branches");
	return [
		`Task id: ${packet.id}`,
		`Worktree: ${worktree}`,
		`Orch branch: ${branches.orchBranch}`,
		`Lane branch: ${branches.laneBranch}`,
		"Merge this lane back onto the orch branch per your system prompt.",
	].join("\n");
}

interface RoleResult {
	ok: boolean;
	verdict?: "APPROVE" | "REVISE" | "REJECT";
	exitCode: number;
}

async function runRole(role: TaskRole, taskId: string, ctx: DispatchCtx): Promise<RoleResult> {
	const packet = ctx.packetsById[taskId];
	if (!packet) throw new Error(`runRole: unknown task ${taskId}`);

	const repoName = repoOf(packet, ctx.defaultRepoName);
	const repo = ctx.repos[repoName];
	if (!repo) throw new Error(`runRole: task ${taskId} → unknown repo ${repoName}`);
	const repoState = ctx.state.repos?.[repoName];
	if (!repoState) throw new Error(`runRole: missing batchState.repos[${repoName}]`);

	const lane = ctx.state.laneAssignments[taskId] ?? 0;
	const { worktree, laneBranch } = await ensureLaneWorktree(
		ctx.projectRoot,
		repoName,
		repo.path,
		lane,
		repoState.orchBranch,
		role,
	);
	const systemPromptFile = await resolveSystemPromptFile(ctx.projectRoot, role);
	const prompt = await buildRolePrompt(role, packet, worktree, {
		orchBranch: repoState.orchBranch,
		laneBranch,
	});

	const logDir = path.join(batchDir(ctx.projectRoot, ctx.batchId), "logs", taskId);
	await fs.mkdir(logDir, { recursive: true });
	const logPath = path.join(logDir, `${role}.log`);
	const logFd = await fs.open(logPath, "a");

	const handle = spawnRole({
		role,
		taskId,
		batchId: ctx.batchId,
		lane,
		worktree,
		statusPath: packet.statusPath,
		model: ctx.config.roles[role].model,
		thinking: ctx.config.roles[role].thinking,
		systemPromptFile,
		prompt,
		cwd: worktree,
		repo: repoName,
		batchDir: batchDir(ctx.projectRoot, ctx.batchId),
	});

	let paneId: string | undefined;
	try {
		paneId = await tmux.splitPane({
			title: `lane-${lane}·${taskId}·${role}`,
			cmd: `tail -F ${shellQuote(logPath)}`,
			cwd: worktree,
		});
	} catch {
		// Pane creation failed (e.g. tmux unavailable mid-run). Continue
		// headless — events still land in events.ndjson and the log file.
	}

	const taskState = ctx.state.taskStates[taskId];
	taskState.role = role;
	taskState.state = roleToStateName(role);
	taskState.lane = lane;
	if (paneId) taskState.paneId = paneId;
	await writeBatchState(ctx.projectRoot, ctx.state);

	let killed = false;
	const onAbortHard = () => {
		killed = true;
		try {
			handle.child.kill("SIGTERM");
		} catch {
			// already gone
		}
	};
	ctx.control.on("abortHard", onAbortHard);

	let exitCode = 0;
	let verdict: RoleResult["verdict"];
	let collectedText = "";

	try {
		for await (const ev of handle.events) {
			await appendEvent(ctx.projectRoot, ctx.batchId, ev);
			await logFd.write(`${formatEvent(ev)}\n`);

			taskState.lastEvent = ev.type;
			taskState.lastEventAt = ev.ts;
			if (ev.type === "thinking") taskState.state = "thinking";
			if (ev.type === "message") collectedText += `${ev.text}\n`;
			if (ev.type === "exit") exitCode = ev.code;

			// Persist state periodically — cheap, atomic. Dashboards tail this file.
			if (ev.type === "exit" || ev.type === "tool_use" || ev.type === "status_update") {
				await writeBatchState(ctx.projectRoot, ctx.state);
			}
		}
	} finally {
		ctx.control.off("abortHard", onAbortHard);
		await logFd.close();
		if (paneId) {
			try {
				await tmux.killPane(paneId);
			} catch {
				// pane may already be gone
			}
		}
	}

	if (role === "reviewer") verdict = parseReviewerVerdict(collectedText);

	// claude -p doesn't propagate "exit 1" from a model's Bash calls — its own
	// exit code reflects only whether the API call completed. For the merger
	// (and worker), the contract is the last `STATUS:` line in STATUS.md.
	let statusFailed = false;
	if ((role === "merger" || role === "worker") && exitCode === 0) {
		statusFailed = await statusReportsFailure(packet.statusPath, role);
	}

	const ok =
		!killed &&
		exitCode === 0 &&
		!statusFailed &&
		(role !== "reviewer" || verdict === "APPROVE");
	return { ok, verdict, exitCode };
}

async function statusReportsFailure(statusPath: string, role: TaskRole): Promise<boolean> {
	let text: string;
	try {
		text = await fs.readFile(statusPath, "utf8");
	} catch {
		return false;
	}
	// Find the last STATUS: line and decide. Worker's success marker is
	// "STATUS: done"; merger's is "STATUS: merged → <branch>". Anything
	// matching "STATUS: failed", "STATUS: <role>_failed", or
	// "STATUS: merge_conflict" is the failure signal the role wrote on its way
	// out. Absent / unrecognized → don't override exitCode.
	const matches = text.match(/^STATUS:.*$/gm);
	if (!matches || matches.length === 0) return false;
	const last = matches[matches.length - 1].trim();
	if (last === "STATUS: done") return false;
	if (last.startsWith("STATUS: merged")) return false;
	if (last.startsWith("STATUS: failed")) return true;
	if (last.startsWith(`STATUS: ${role}_failed`)) return true;
	if (last.startsWith("STATUS: merge_conflict")) return true;
	return false;
}

async function runTask(taskId: string, ctx: DispatchCtx): Promise<void> {
	if (ctx.control.aborted) return;
	await waitWhilePaused(ctx.control);
	if (ctx.control.aborted) return;

	const taskState = ctx.state.taskStates[taskId];

	const worker = await runRole("worker", taskId, ctx);
	if (!worker.ok) {
		taskState.state = "failed";
		await emitOrchEvent(ctx, taskId, "worker", `worker failed (exit ${worker.exitCode})`);
		await writeBatchState(ctx.projectRoot, ctx.state);
		return;
	}

	if (ctx.control.aborted) return;
	const reviewer = await runRole("reviewer", taskId, ctx);
	if (!reviewer.ok) {
		taskState.state = "failed";
		await emitOrchEvent(
			ctx,
			taskId,
			"reviewer",
			`reviewer ${reviewer.verdict ?? "FAILED"} (exit ${reviewer.exitCode})`,
		);
		await writeBatchState(ctx.projectRoot, ctx.state);
		return;
	}

	if (ctx.control.aborted) return;
	const merger = await runRole("merger", taskId, ctx);
	if (!merger.ok) {
		taskState.state = "failed";
		await emitOrchEvent(ctx, taskId, "merger", `merger failed (exit ${merger.exitCode})`);
	} else {
		taskState.state = "done";
		await emitOrchEvent(ctx, taskId, "merger", "merged");
	}
	await writeBatchState(ctx.projectRoot, ctx.state);
}

function roleToStateName(role: TaskRole): TaskStateName {
	if (role === "worker") return "running";
	if (role === "reviewer") return "review";
	return "merge";
}

function parseReviewerVerdict(text: string): "APPROVE" | "REVISE" | "REJECT" | undefined {
	// Match the reviewer agent's contract: a single-line verdict like
	// `APPROVE`, `REVISE: <reason>`, or `REJECT: <reason>`. Last match wins
	// because reviewers may reason aloud before settling on the verdict.
	const matches = [...text.matchAll(/\b(APPROVE|REVISE|REJECT)\b/g)];
	if (matches.length === 0) return undefined;
	const last = matches[matches.length - 1][1];
	return last as "APPROVE" | "REVISE" | "REJECT";
}

async function emitOrchEvent(
	ctx: DispatchCtx,
	taskId: string,
	role: TaskRole,
	message: string,
): Promise<void> {
	const ev: WorkerEvent = {
		type: "status_update",
		taskId,
		status: `[orch:${role}] ${message}`,
		ts: new Date().toISOString(),
	};
	await appendEvent(ctx.projectRoot, ctx.batchId, ev);
}

function formatEvent(ev: WorkerEvent): string {
	switch (ev.type) {
		case "start":
			return `[start] ${ev.taskId} role=${ev.role}`;
		case "thinking":
			return `[thinking]`;
		case "tool_use":
			return `[tool] ${ev.tool}${ev.summary ? `: ${ev.summary}` : ""}`;
		case "tool_result":
			return `[result] ${ev.tool} ok=${ev.ok}`;
		case "message":
			return ev.text;
		case "status_update":
			return `[status] ${ev.status}`;
		case "exit":
			return `[exit] ${ev.code}`;
		case "error":
			return `[error] ${ev.message.trimEnd()}`;
	}
}

function shellQuote(s: string): string {
	return `'${s.replaceAll("'", "'\\''")}'`;
}
