/**
 * On-disk state for orcha.
 *
 * Layout under `<projectRoot>/.claude/orcha/`:
 *   config.json                      ← OrchaConfig
 *   state.json                       ← top-level pointer (latest batch id, etc.)
 *   agents/                          ← role prompts (orcha-worker.md, ...)
 *   batches/<batchId>/state.json     ← BatchState
 *   batches/<batchId>/events.ndjson  ← append-only WorkerEvent log
 *   worktrees/<lane>/                ← git worktrees per lane (gitignored)
 *   control.fifo                     ← pause/resume/abort signal pipe (gitignored)
 *
 * Writes are atomic: write to a sibling `.tmp` then rename. Concurrent readers
 * always see a complete file.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { BatchState, OrchaConfig, WorkerEvent } from "../types.js";

// ---------- Path helpers ----------

export function orchaDir(projectRoot: string): string {
	return path.join(projectRoot, ".claude", "orcha");
}

export function configPath(projectRoot: string): string {
	return path.join(orchaDir(projectRoot), "config.json");
}

export function topLevelStatePath(projectRoot: string): string {
	return path.join(orchaDir(projectRoot), "state.json");
}

export function agentsDir(projectRoot: string): string {
	return path.join(orchaDir(projectRoot), "agents");
}

export function batchesDir(projectRoot: string): string {
	return path.join(orchaDir(projectRoot), "batches");
}

export function batchDir(projectRoot: string, batchId: string): string {
	return path.join(batchesDir(projectRoot), batchId);
}

export function batchStatePath(projectRoot: string, batchId: string): string {
	return path.join(batchDir(projectRoot, batchId), "state.json");
}

export function batchEventsPath(projectRoot: string, batchId: string): string {
	return path.join(batchDir(projectRoot, batchId), "events.ndjson");
}

export function worktreesDir(projectRoot: string): string {
	return path.join(orchaDir(projectRoot), "worktrees");
}

export function laneWorktreeDir(projectRoot: string, lane: number): string {
	return path.join(worktreesDir(projectRoot), `lane-${lane}`);
}

export function controlFifoPath(projectRoot: string): string {
	return path.join(orchaDir(projectRoot), "control.fifo");
}

// ---------- Atomic JSON read/write ----------

async function ensureDir(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
}

async function writeAtomic(filePath: string, body: string): Promise<void> {
	await ensureDir(path.dirname(filePath));
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	await fs.writeFile(tmp, body, "utf8");
	await fs.rename(tmp, filePath);
}

async function readJson<T>(filePath: string): Promise<T> {
	const raw = await fs.readFile(filePath, "utf8");
	return JSON.parse(raw) as T;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

// ---------- Config ----------

export async function readConfig(projectRoot: string): Promise<OrchaConfig> {
	return readJson<OrchaConfig>(configPath(projectRoot));
}

export async function writeConfig(projectRoot: string, cfg: OrchaConfig): Promise<void> {
	await writeJson(configPath(projectRoot), cfg);
}

export async function configExists(projectRoot: string): Promise<boolean> {
	try {
		await fs.access(configPath(projectRoot));
		return true;
	} catch {
		return false;
	}
}

// ---------- Batch state ----------

export async function readBatchState(projectRoot: string, batchId: string): Promise<BatchState> {
	return readJson<BatchState>(batchStatePath(projectRoot, batchId));
}

export async function writeBatchState(projectRoot: string, state: BatchState): Promise<void> {
	await ensureDir(batchDir(projectRoot, state.id));
	await writeJson(batchStatePath(projectRoot, state.id), state);
}

// ---------- Append-only event log ----------

export async function appendEvent(
	projectRoot: string,
	batchId: string,
	event: WorkerEvent,
): Promise<void> {
	const file = batchEventsPath(projectRoot, batchId);
	await ensureDir(path.dirname(file));
	await fs.appendFile(file, `${JSON.stringify(event)}\n`, "utf8");
}

export async function* readEvents(
	projectRoot: string,
	batchId: string,
): AsyncIterable<WorkerEvent> {
	const file = batchEventsPath(projectRoot, batchId);
	let raw: string;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch (err: unknown) {
		if (isErrnoNotFound(err)) return;
		throw err;
	}
	for (const line of raw.split("\n")) {
		if (!line) continue;
		yield JSON.parse(line) as WorkerEvent;
	}
}

function isErrnoNotFound(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

// ---------- Top-level state.json (latest batch pointer) ----------

export interface TopLevelState {
	currentBatchId?: string;
	lastBatchIds: string[];
	updatedAt: string;
}

export async function readTopLevelState(projectRoot: string): Promise<TopLevelState> {
	try {
		return await readJson<TopLevelState>(topLevelStatePath(projectRoot));
	} catch (err: unknown) {
		if (isErrnoNotFound(err)) {
			return { lastBatchIds: [], updatedAt: new Date().toISOString() };
		}
		throw err;
	}
}

export async function writeTopLevelState(
	projectRoot: string,
	state: TopLevelState,
): Promise<void> {
	await writeJson(topLevelStatePath(projectRoot), state);
}
