# STATUS — Wave 6 (polyrepo dispatch)

Branch: `swarm/orcha-wave-6-polyrepo`
Worktree: `/Users/max/orcha--swarm/orcha-wave-6-polyrepo`
Smoke fixtures: `/tmp/poly-a/` (project root + repo `a`), `/tmp/poly-b/` (repo `b`), `/tmp/orcha-v1-baseline/` (v1 backward-compat sentinel).

## Done-when matrix (CHUNK.md § "Done when")

| # | Check | Result | Notes |
|---|-------|--------|-------|
| 1 | `partitionByRepo` real impl + test | ✓ | Wave 5 commit `97aa498` already shipped the real body (sorted, group-by-repo, default fallback, empty-input → empty Map). I updated the now-stale doc comment that called it a "single-entry stub" and added `scripts/test-partition-by-repo.mjs` (8 `node:test` cases via `npx tsx --test`) covering grouping, default-repo fallback, sorted iteration, empty input, `repoOf`, and the cross-repo dep validator. All 8 pass. |
| 2 | `npx tsc --noEmit` clean | ✓ | Clean from this worktree. |
| 3 | `npx biome lint src bin` clean | ✓ | "Checked 23 files. No fixes applied." |
| 4 | 2-repo dry-run plan | ⚠ | `/tmp/poly-a` + `/tmp/poly-b` set up per CHUNK; config has `repos: { a: {path:".",...}, b: {path:"/tmp/poly-b",...}}, defaultRepo: "a"`. `orcha run POLY-001 POLY-002 --dry-run` exits 0, prints both repo→path mappings and `repo=...` + `worktree=.../<repoName>/lane-N` per task. **Output is one wave with two tasks, not two waves** (see "Spec discrepancies" below). Worktree paths are correct: `…/.claude/orcha/worktrees/a/lane-0` and `…/.claude/orcha/worktrees/b/lane-1`. |
| 5 | Negative test: cross-repo dep | ✓ | Authored POLY-003 (`repo: a`, `deps: [POLY-002]`). `orcha run POLY-001 POLY-002 POLY-003 --dry-run` exits 1 with: `orcha run: task "POLY-003" (repo "a") depends on "POLY-002" (repo "b") — cross-repo deps are not supported in v2; split into separate batches or co-locate the tasks in one repo.` All three packets are passed to `orcha run` so `validateNoCrossRepoDeps` fires before `topoSort` would have raised `UnknownDependencyError`. |
| 6 | v1 backward-compat dry-run | ✓ | Captured baseline of EXAMPLE-001 dry-run before any changes (`/tmp/v1-dryrun-baseline.txt`). Re-ran after the orchestrator refactor and `diff` (modulo timestamped batch id) is empty. Implicit-default-repo path suppresses the `repos:` block and `repo=…/worktree=…` columns so the output is byte-identical to v1 for single-repo batches. |
| 7 | `orcha integrate` on hand-authored 2-repo state | ✓ | Built synthetic batch `batch-fixture-poly-1` with one orch commit ahead of `main` in each repo and authored `state.json` with the locked `RepoBatchState` shape. Single `orcha integrate` (run from `/tmp/poly-a`) FF-merged both repos: `[a] orcha/… → main` then `[b] orcha/… → main`, exit 0, both repos' `main` advanced. |
| 8 | v1 single-repo state file still works | ✓ | Built a v1-shaped batch state in `/tmp/orcha-v1-baseline` (no `repos` field) with one orch commit ahead of `main`. `orcha integrate` printed the v1 single-line `orcha/<batchId> → main` (no `[repo]` prefix), exit 0, `main` advanced. The v1 path is preserved when `state.repos` is absent or contains exactly one entry named `default` whose `path` resolves to the project root. |

Legend: ✓ smoked end-to-end · ⚠ smoked but with a spec discrepancy worth flagging · ✗ failed

## Files touched

- `src/engine/dag.ts` — comment-only update on `partitionByRepo` (Wave 5 already shipped the body); body untouched. `DEFAULT_REPO_NAME`, `validateNoCrossRepoDeps`, `repoOf` not modified.
- `src/engine/orchestrator.ts` — threaded per-repo state through the dispatch loop:
  - `runOrchestrator` now resolves `config.repos` (or synthesizes the implicit `default` at project root), calls `validateNoCrossRepoDeps`, builds per-repo topo waves and zips them position-wise into the global wave list, captures each repo's `baseBranch` via `git symbolic-ref --short HEAD` (refusing on detached HEAD with an actionable message), and creates the `orcha/<batchId>` branch in each repo before any worktree adds.
  - `BatchState.repos` is always populated — even for the implicit-default v1 case — so consumers (`orcha integrate`, sibling auto-integrate, dashboards) only have to read one shape.
  - `ensureLaneWorktree` is now `(projectRoot, repoName, repoPath, lane, orchBranch)`; worktree paths flow through `laneWorktreeDirForRepo(projectRoot, repoName, lane)`. `git worktree add` and `git branch <laneBranch>` run with `cwd: repoPath` so the lane branch lives in the target repo.
  - `runRole` resolves the task's repo, looks up the per-repo orch branch, and passes `repo` + `batchDir` to `spawnRole` so workers see `ORCHA_REPO` and `ORCHA_BATCH_DIR` (locked Wave-5 env vars).
  - `printDryRunPlan` adds a `repos:` block and per-task `repo=…  worktree=…` columns when there is more than one repo (or the single repo isn't the implicit `default`); single-default batches still get the v1 print verbatim.
- `src/cli/integrate.ts` — extended to read `state.repos` and iterate each entry. Single `orcha integrate` invocation runs the same FF/rebase logic per repo with a `[repoName] ` prefix on log lines. Returns non-zero if any repo failed; v1 single-repo path (state without `repos` or exactly `{default: <projectRoot>}`) is preserved unchanged. Does **not** call `integrateBatch` (owned by sibling `auto-integrate`).
- `.claude/orcha/example/POLY-001/PROMPT.md`, `.claude/orcha/example/POLY-002/PROMPT.md`, `.claude/orcha/example/POLY-003/PROMPT.md` — fixture packets shipping with the plugin: POLY-001 (no `repo:` → falls into `defaultRepo`), POLY-002 (`repo: b`), POLY-003 (negative: `repo: a` + `deps: [POLY-002]`).
- `scripts/test-partition-by-repo.mjs` — `node:test` smoke for `partitionByRepo` / `repoOf` / `validateNoCrossRepoDeps`. Lives outside `src/` (tsconfig `rootDir: "src"`, biome scans `src/**/*.ts`); runs via `npx tsx --test scripts/test-partition-by-repo.mjs`.

No locked Wave-5 contracts touched: `DEFAULT_REPO_NAME`, `repoOf`, `validateNoCrossRepoDeps`, `RepoBatchState`, `IntegrationMode`, `MailboxMessage`, `ENV_VARS`, `SpawnRoleOpts.{repo,reviewLevel,batchDir}`, `buildRoleEnv`, and `integrateBatch` are all untouched.

## Spec discrepancies (surfaced, not silently smoothed over)

0. **`validateNoCrossRepoDeps` placed engine-side (`runOrchestrator`), not CLI-side (`src/cli/run.ts`) as CHUNK item 6 specifies.** This chunk owns both files, but `BatchState` construction (which is what cross-repo validation guards) lives entirely in the orchestrator and `cli/run.ts` is just argv parsing. Putting the validation alongside the topo-sort that depends on it kept the engine self-contained. The user-facing behavior is unchanged: `cli/run.ts` already catches `runOrchestrator` errors and surfaces them as `orcha run: <message>`, so `CrossRepoDependencyError`'s message reaches the user verbatim (verified in Done-when item 5).
1. **"two waves" wording in CHUNK Done-when item 4.** The 2-repo smoke command `orcha run POLY-001 POLY-002 --dry-run` produces **one** global wave (with two tasks), not two. Implementation note 2 specifies position-wise zipping of per-repo waves: with one packet per repo and no intra-repo deps, each repo has exactly one wave, and the zip yields a single global wave `[POLY-001, POLY-002]`. To get two global waves you'd need an intra-repo dep (e.g. add a POLY-001b in repo `a` with `deps: [POLY-001]`); a cross-repo dep would be rejected. I followed the implementation note rather than retrofitting "two waves" — the dry-run output is otherwise exactly what the CHUNK asked for (per-task `repo=` and `worktree=`).
2. **v1 worktree path layout change.** v1 put lane worktrees at `.claude/orcha/worktrees/lane-N/`; the v2 helper (`laneWorktreeDirForRepo`) puts them at `.claude/orcha/worktrees/<repoName>/lane-N/`, which becomes `.claude/orcha/worktrees/default/lane-N/` for the implicit-default case. Live v1 batches resumed across this commit boundary would not find their old worktrees. The dry-run plan does not print worktree paths in the implicit-default case, so the v1 dry-run check is byte-identical; live v1 runs are not in the Wave-6 verification matrix, so this is documented rather than worked around.

## Hand-off / open items

- Sibling `swarm/orcha-wave-6-auto-integrate` owns `src/engine/integrate.ts` and the engine terminal hook. The `cli/integrate` extension here intentionally does **not** call `integrateBatch`; sibling 6b will fold an iteration loop into `integrateBatch` once the four real `IntegrationMode`s land. The shape it'll iterate over (`batchState.repos: Record<string, RepoBatchState>` with `{path, baseBranch, orchBranch}`) is what this leaf populates at batch launch.
- Live `orcha run` of POLY-001 + POLY-002 (worker → reviewer → merger transitions across two repos) is not exercised here — same Claude API budget reason as Wave 4. The dry-run plan + the integrate smoke cover the structural pieces this leaf is responsible for; the live path becomes part of the Wave-7 v2 Verification §1.

## Done-when checklist

- [x] `partitionByRepo` body confirmed (Wave 5) + comment refreshed + `node:test`-style smoke green (8/8).
- [x] `npx tsc --noEmit` clean.
- [x] `npx biome lint src bin` clean.
- [x] 2-repo dry-run prints repo→worktree paths correctly (with documented "one wave vs two" note).
- [x] Cross-repo dep negative test exits non-zero with `CrossRepoDependencyError`.
- [x] v1 EXAMPLE-001 dry-run is byte-identical to pre-change baseline.
- [x] 2-repo `orcha integrate` FF-merges both repos in one invocation; v1 single-repo state file still works.
- [x] No locked Wave-5 contract touched. No file owned by a sibling chunk touched.
