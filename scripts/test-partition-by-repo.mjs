#!/usr/bin/env node
/**
 * Smoke test for `partitionByRepo` (Wave 6 polyrepo leaf).
 *
 * Lives outside `src/` because tsconfig has rootDir: "src" and biome scans
 * `src/**\/*.ts`. Run via `node --import tsx scripts/test-partition-by-repo.mjs`
 * or just `npx tsx scripts/test-partition-by-repo.mjs`.
 *
 * Verifies:
 *   (a) packets with the same `repo` group together
 *   (b) packets without `repo` go to `defaultRepo`
 *   (c) iteration order is sorted by repo key
 *   (d) empty input → empty map
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
	partitionByRepo,
	repoOf,
	DEFAULT_REPO_NAME,
	validateNoCrossRepoDeps,
	CrossRepoDependencyError,
} from "../src/engine/dag.ts";

const mkPacket = (id, repo) => ({
	id,
	slug: id.toLowerCase(),
	deps: [],
	areaPath: `area/${id}`,
	promptPath: `area/${id}/PROMPT.md`,
	statusPath: `area/${id}/STATUS.md`,
	...(repo !== undefined ? { repo } : {}),
});

test("groups packets by their repo field", () => {
	const out = partitionByRepo([
		mkPacket("A1", "a"),
		mkPacket("B1", "b"),
		mkPacket("A2", "a"),
	]);
	assert.deepEqual([...out.keys()], ["a", "b"]);
	assert.deepEqual(
		out.get("a").map((p) => p.id),
		["A1", "A2"],
	);
	assert.deepEqual(
		out.get("b").map((p) => p.id),
		["B1"],
	);
});

test("packets without repo fall into defaultRepo", () => {
	const out = partitionByRepo([
		mkPacket("X1"),
		mkPacket("X2"),
	]);
	assert.deepEqual([...out.keys()], [DEFAULT_REPO_NAME]);
	assert.equal(out.get(DEFAULT_REPO_NAME).length, 2);
});

test("packets without repo land alongside explicit defaultRepo packets", () => {
	const out = partitionByRepo(
		[mkPacket("X1"), mkPacket("X2", "ui"), mkPacket("X3", "core")],
		"core",
	);
	assert.deepEqual([...out.keys()], ["core", "ui"]);
	assert.deepEqual(
		out.get("core").map((p) => p.id),
		["X1", "X3"],
	);
	assert.deepEqual(
		out.get("ui").map((p) => p.id),
		["X2"],
	);
});

test("iteration order is lexicographically sorted by repo key", () => {
	const out = partitionByRepo([
		mkPacket("Z1", "zeta"),
		mkPacket("A1", "alpha"),
		mkPacket("M1", "mid"),
	]);
	assert.deepEqual([...out.keys()], ["alpha", "mid", "zeta"]);
});

test("empty input yields empty map", () => {
	const out = partitionByRepo([]);
	assert.equal(out.size, 0);
});

test("repoOf returns explicit repo or default", () => {
	assert.equal(repoOf(mkPacket("X")), DEFAULT_REPO_NAME);
	assert.equal(repoOf(mkPacket("X"), "core"), "core");
	assert.equal(repoOf(mkPacket("X", "ui"), "core"), "ui");
});

test("validateNoCrossRepoDeps throws on cross-repo dependency", () => {
	const packets = [
		mkPacket("A1", "a"),
		{ ...mkPacket("B1", "b"), deps: ["A1"] },
	];
	assert.throws(
		() => validateNoCrossRepoDeps(packets),
		(err) => err instanceof CrossRepoDependencyError && err.task === "B1" && err.dep === "A1",
	);
});

test("validateNoCrossRepoDeps accepts intra-repo deps", () => {
	const packets = [
		mkPacket("A1", "a"),
		{ ...mkPacket("A2", "a"), deps: ["A1"] },
	];
	assert.doesNotThrow(() => validateNoCrossRepoDeps(packets));
});
