/**
 * `orcha status` — pretty-print current batch state.
 *
 * Reads the top-level state pointer (or accepts `--batch <id>`), loads the
 * per-batch state, and prints a one-line header + a per-task table whose
 * columns mirror the dashboard mockup in SPEC.md.
 */

import {
	readBatchState,
	readTopLevelState,
} from "../state/store.js";
import type { BatchState, TaskState } from "../types.js";
import { flagValue, hasFlag } from "./_shared/args.js";

const COLS: { key: keyof TaskState | "lastEvent"; header: string; min: number }[] = [
	{ key: "id", header: "ID", min: 4 },
	{ key: "role", header: "ROLE", min: 8 },
	{ key: "state", header: "STATE", min: 8 },
	{ key: "lane", header: "LANE", min: 4 },
	{ key: "lastEvent", header: "LAST", min: 6 },
];

const ACTIVE_STATES = new Set(["running", "thinking", "blocked", "review", "merge"]);
const LAST_EVENT_MAX = 48;

export async function main(args: string[]): Promise<number> {
	if (hasFlag(args, "-h", "--help")) {
		console.log(usage());
		return 0;
	}

	const cwd = process.cwd();
	const explicitBatch = flagValue(args, "--batch");

	let batchId = explicitBatch;
	if (!batchId) {
		const top = await readTopLevelState(cwd);
		batchId = top.currentBatchId ?? top.lastBatchIds[0];
		if (!batchId) {
			console.log("no active batch");
			return 1;
		}
	}

	let batch: BatchState;
	try {
		batch = await readBatchState(cwd, batchId);
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`orcha status: cannot read batch ${batchId}: ${msg}`);
		return 1;
	}

	printHeader(batch);
	printTable(batch);
	return 0;
}

function usage(): string {
	return [
		"Usage: orcha status [--batch <id>]",
		"",
		"Print the active batch's wave/lane progress and per-task table.",
		"With no arguments, reads the current batch id from .claude/orcha/state.json.",
	].join("\n");
}

function printHeader(batch: BatchState): void {
	const totalWaves = batch.waves.length;
	const currentWave = computeCurrentWave(batch);
	const tasks = Object.values(batch.taskStates);
	const active = tasks.filter((t) => ACTIVE_STATES.has(t.state)).length;
	const total = tasks.length;
	const wavePart = totalWaves > 0 ? `wave ${currentWave}/${totalWaves}` : "no waves";
	console.log(
		`batch ${batch.id} · ${batch.createdAt} · ${wavePart} · ${active}/${total} active`,
	);
}

function computeCurrentWave(batch: BatchState): number {
	for (let i = 0; i < batch.waves.length; i++) {
		const wave = batch.waves[i] ?? [];
		const allDone = wave.every((id) => {
			const t = batch.taskStates[id];
			return t && (t.state === "done" || t.state === "failed");
		});
		if (!allDone) return i + 1;
	}
	return batch.waves.length;
}

function printTable(batch: BatchState): void {
	const rows: string[][] = [COLS.map((c) => c.header)];
	const tasks = Object.values(batch.taskStates).sort(taskSort);
	for (const t of tasks) {
		rows.push([
			t.id,
			t.role,
			t.state,
			String(t.lane),
			truncate(t.lastEvent ?? "—", LAST_EVENT_MAX),
		]);
	}
	const widths = COLS.map((c, i) =>
		Math.max(c.min, ...rows.map((r) => (r[i] ?? "").length)),
	);
	for (let i = 0; i < rows.length; i++) {
		const r = rows[i] as string[];
		const line = r.map((cell, j) => cell.padEnd(widths[j] as number)).join("  ").trimEnd();
		console.log(line);
	}
	if (tasks.length === 0) console.log("(no tasks recorded)");
}

function taskSort(a: TaskState, b: TaskState): number {
	if (a.lane !== b.lane) return a.lane - b.lane;
	return a.id.localeCompare(b.id);
}

function truncate(s: string, max: number): string {
	if (s.length <= max) return s;
	return `${s.slice(0, max - 1)}…`;
}
