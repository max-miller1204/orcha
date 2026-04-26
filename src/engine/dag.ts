/**
 * Pure DAG operations for orcha task batches.
 *
 * Inputs: TaskPackets parsed from PROMPT.md frontmatter.
 * Outputs: dependency-ordered waves and round-robin lane assignments.
 *
 * Side effects: only file I/O in `parsePromptPacket` (a single read). All other
 * functions are pure and easy to unit-test.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import type { ReviewLevel, TaskPacket } from "../types.js";

// ---------- PROMPT.md parsing ----------

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export interface ParsedPromptFrontmatter {
	id?: string;
	slug?: string;
	deps?: string[];
	area?: string;
	// v2 additions: optional, backward-compat. Frontmatter accepts both
	// `review-level` (kebab-case, what humans write) and `reviewLevel`.
	repo?: string;
	reviewLevel?: number;
	"review-level"?: number;
}

const VALID_REVIEW_LEVELS: ReadonlySet<number> = new Set([0, 1, 2, 3]);

function coerceReviewLevel(raw: unknown): ReviewLevel | undefined {
	if (raw === undefined || raw === null) return undefined;
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isInteger(n) || !VALID_REVIEW_LEVELS.has(n)) {
		throw new Error(
			`invalid review-level ${JSON.stringify(raw)} — must be 0, 1, 2, or 3`,
		);
	}
	return n as ReviewLevel;
}

export function extractFrontmatter(raw: string): {
	frontmatter: ParsedPromptFrontmatter;
	body: string;
} {
	const m = raw.match(FRONTMATTER_RE);
	if (!m) return { frontmatter: {}, body: raw };
	const fm = (YAML.parse(m[1] ?? "") ?? {}) as ParsedPromptFrontmatter;
	return { frontmatter: fm, body: raw.slice(m[0].length) };
}

/**
 * Read a PROMPT.md and produce a TaskPacket. The matching STATUS.md is assumed
 * to live in the same directory.
 *
 * `id` and `slug` default to the parent directory name if not specified in
 * frontmatter (matches taskplane's convention).
 */
export async function parsePromptPacket(promptPath: string): Promise<TaskPacket> {
	const raw = await fs.readFile(promptPath, "utf8");
	const { frontmatter } = extractFrontmatter(raw);
	const dir = path.dirname(promptPath);
	const dirName = path.basename(dir);
	const reviewLevel = coerceReviewLevel(
		frontmatter.reviewLevel ?? frontmatter["review-level"],
	);
	const packet: TaskPacket = {
		id: frontmatter.id ?? dirName,
		slug: frontmatter.slug ?? dirName,
		deps: Array.isArray(frontmatter.deps) ? frontmatter.deps : [],
		areaPath: frontmatter.area ?? dir,
		promptPath,
		statusPath: path.join(dir, "STATUS.md"),
	};
	if (frontmatter.repo !== undefined) packet.repo = String(frontmatter.repo);
	if (reviewLevel !== undefined) packet.reviewLevel = reviewLevel;
	return packet;
}

// ---------- Dependency-ordered waves ----------

export class CycleError extends Error {
	readonly cycle: string[];
	constructor(cycle: string[]) {
		super(`dependency cycle detected: ${cycle.join(" → ")}`);
		this.name = "CycleError";
		this.cycle = cycle;
	}
}

export class UnknownDependencyError extends Error {
	readonly task: string;
	readonly missing: string;
	constructor(task: string, missing: string) {
		super(`task "${task}" depends on unknown task "${missing}"`);
		this.name = "UnknownDependencyError";
		this.task = task;
		this.missing = missing;
	}
}

/**
 * Topologically sort packets into waves.
 *
 * Each wave is a set of task ids whose dependencies are fully satisfied by
 * earlier waves. Within a wave the order is by packet input order (stable).
 *
 * Throws CycleError on a cycle. Throws UnknownDependencyError if a packet
 * names a dep id that isn't in the input set.
 */
export function topoSort(packets: TaskPacket[]): string[][] {
	const ids = new Set(packets.map((p) => p.id));
	const remainingDeps = new Map<string, Set<string>>();
	const order = new Map<string, number>();

	packets.forEach((p, i) => {
		order.set(p.id, i);
		const deps = new Set(p.deps);
		for (const d of deps) {
			if (!ids.has(d)) throw new UnknownDependencyError(p.id, d);
		}
		remainingDeps.set(p.id, deps);
	});

	const waves: string[][] = [];
	while (remainingDeps.size > 0) {
		const ready: string[] = [];
		for (const [id, deps] of remainingDeps) {
			if (deps.size === 0) ready.push(id);
		}
		if (ready.length === 0) {
			const left = [...remainingDeps.keys()];
			throw new CycleError(findCycle(packets, left));
		}
		ready.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
		waves.push(ready);
		for (const id of ready) {
			remainingDeps.delete(id);
			for (const [, deps] of remainingDeps) deps.delete(id);
		}
	}
	return waves;
}

function findCycle(packets: TaskPacket[], leftIds: string[]): string[] {
	const adj = new Map<string, string[]>();
	const left = new Set(leftIds);
	for (const p of packets) {
		if (!left.has(p.id)) continue;
		adj.set(
			p.id,
			p.deps.filter((d) => left.has(d)),
		);
	}
	// Simple DFS cycle finder.
	const visiting = new Set<string>();
	const path: string[] = [];
	function dfs(node: string): string[] | null {
		if (visiting.has(node)) {
			const idx = path.indexOf(node);
			return idx >= 0 ? [...path.slice(idx), node] : [node];
		}
		visiting.add(node);
		path.push(node);
		for (const n of adj.get(node) ?? []) {
			const found = dfs(n);
			if (found) return found;
		}
		visiting.delete(node);
		path.pop();
		return null;
	}
	for (const id of leftIds) {
		const c = dfs(id);
		if (c) return c;
	}
	return leftIds;
}

// ---------- Lane assignment ----------

/**
 * Round-robin assign tasks in a wave to lanes [0, maxLanes).
 *
 * Returns a map of taskId → lane index.
 */
export function assignLanes(wave: string[], maxLanes: number): Record<string, number> {
	if (maxLanes <= 0) throw new Error("maxLanes must be > 0");
	const out: Record<string, number> = {};
	wave.forEach((id, i) => {
		out[id] = i % maxLanes;
	});
	return out;
}

/**
 * Compute lane assignments across all waves at once. Each wave gets its own
 * round-robin (lanes are reused across waves; isolation is by wall time).
 */
export function assignLanesPerWave(
	waves: string[][],
	maxLanes: number,
): Record<string, number> {
	const merged: Record<string, number> = {};
	for (const w of waves) {
		Object.assign(merged, assignLanes(w, maxLanes));
	}
	return merged;
}

// ---------- v2: polyrepo ----------

export const DEFAULT_REPO_NAME = "default";

export class CrossRepoDependencyError extends Error {
	readonly task: string;
	readonly taskRepo: string;
	readonly dep: string;
	readonly depRepo: string;
	constructor(task: string, taskRepo: string, dep: string, depRepo: string) {
		super(
			`task "${task}" (repo "${taskRepo}") depends on "${dep}" (repo "${depRepo}") — ` +
				"cross-repo deps are not supported in v2; split into separate batches " +
				"or co-locate the tasks in one repo.",
		);
		this.name = "CrossRepoDependencyError";
		this.task = task;
		this.taskRepo = taskRepo;
		this.dep = dep;
		this.depRepo = depRepo;
	}
}

export function repoOf(packet: TaskPacket, defaultRepo: string = DEFAULT_REPO_NAME): string {
	return packet.repo ?? defaultRepo;
}

/**
 * Walk every packet's deps and throw on the first cross-repo dependency.
 * Wave 6 leaf 6a relies on this to keep per-repo DAGs independent.
 *
 * `defaultRepo` is the name used when a packet omits `repo:`. It must match
 * the orchestrator's resolution (typically `config.defaultRepo` or the
 * implicit `"default"` when no v2 config is present).
 */
export function validateNoCrossRepoDeps(
	packets: TaskPacket[],
	defaultRepo: string = DEFAULT_REPO_NAME,
): void {
	const repoById = new Map<string, string>();
	for (const p of packets) repoById.set(p.id, repoOf(p, defaultRepo));
	for (const p of packets) {
		const taskRepo = repoOf(p, defaultRepo);
		for (const d of p.deps) {
			const depRepo = repoById.get(d);
			if (depRepo !== undefined && depRepo !== taskRepo) {
				throw new CrossRepoDependencyError(p.id, taskRepo, d, depRepo);
			}
		}
	}
}

/**
 * Group packets by repo. Each packet's repo is `repoOf(p, defaultRepo)`, so
 * packets without a `repo` frontmatter land in the `defaultRepo` bucket and
 * v1 monorepo batches collapse to a single-entry Map keyed by `defaultRepo`.
 *
 * Iteration order of the returned Map is deterministic: repos are sorted
 * lexicographically (so lane numbers assigned across the partition are
 * reproducible). Empty input yields an empty Map.
 */
export function partitionByRepo(
	packets: TaskPacket[],
	defaultRepo: string = DEFAULT_REPO_NAME,
): Map<string, TaskPacket[]> {
	const byRepo = new Map<string, TaskPacket[]>();
	for (const p of packets) {
		const r = repoOf(p, defaultRepo);
		const list = byRepo.get(r);
		if (list) list.push(p);
		else byRepo.set(r, [p]);
	}
	const sortedKeys = [...byRepo.keys()].sort();
	const sorted = new Map<string, TaskPacket[]>();
	for (const k of sortedKeys) sorted.set(k, byRepo.get(k) as TaskPacket[]);
	return sorted;
}
