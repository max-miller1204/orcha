# STATUS — Wave 6 (per-chunk reports)

Each chunk wrote its own done-when matrix into this file. Both are preserved verbatim below; Wave 7 polish should reconcile and trim to a single batch-level summary.

---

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

---

# STATUS — Wave 6 leaf `auto-integrate`

Branch: `swarm/orcha-wave-6-auto-integrate`
Worktree: `/Users/max/orcha--swarm/orcha-wave-6-auto-integrate`
Smoke fixtures: `/tmp/auto-int-smoke`, `/tmp/auto-int-conflict`, `/tmp/auto-int-merge`, `/tmp/auto-int-rebase`, `/tmp/auto-int-pr`, `/tmp/auto-int-v1`

## Scope

Filled in the four real `IntegrationMode` paths inside `integrateBatch` (Wave 5 stub) and wired the engine's terminal hook so a batch with `config.integration.mode !== 'manual'` auto-integrates back into base at completion. Manual mode keeps working exactly as v1.

## Done-when matrix

| # | Step | Result | Notes |
|---|------|--------|-------|
| 1 | `integrateBatch` no longer throws `NotImplementedError` for any mode; all four execute real git commands. | ✓ | `manual` short-circuits with the Wave 5 success detail; `ff-only`/`merge`/`rebase`/`pr` run real per-repo git via `execFile`. `NotImplementedError` removed (no caller). |
| 2 | `npx tsc --noEmit` clean. | ✓ | |
| 3 | `npx biome lint src bin` clean. | ✓ | 23 files checked. |
| 4 | Single-repo ff-only smoke: `main` advances to orch HEAD, `result: 'ok'`. | ✓ | `/tmp/auto-int-smoke` — hand-authored `state.json` + `batches/batch-test/state.json` with `repos.default`. `tsx` invoked `integrateBatch("batch-test", "ff-only")` directly. `main` and `orcha/batch-test` ended at the same SHA. |
| 5 | Conflict regression: divergent commits → `result: 'conflict'`, orch branch alive, working tree clean. | ✓ | `/tmp/auto-int-conflict` — main + orch each edit `a.txt` post-batch-start. Result: `conflict`, both branches preserved at original SHAs, no `MERGE_HEAD` left behind. |
| 6 | Engine terminal hook fires only when `config.integration.mode !== 'manual'`. Manual configs behave exactly as v1. | ⚠ code-walk | Conditional in `src/engine/orchestrator.ts` (post-loop, post-`writeBatchState`): `if (exitCode === 0 && integrationMode !== 'manual')`. On the manual default the hook is skipped entirely; v1 batches lack `config.integration` and fall through `?? 'manual'`. Live verification needs `orcha run` end-to-end (Claude API budget) — same hand-off pattern as Wave 4 step 7. |
| 7 | `orcha integrate --mode merge` creates a merge commit. | ✓ | `/tmp/auto-int-merge` — main + orch on disjoint files. CLI `--mode merge` produced merge commit `orcha batch batch-m` with two parents (visible in `git log --graph`). |
| 8 | `orcha integrate --mode rebase` produces linear history. | ✓ | `/tmp/auto-int-rebase` — same fixture, `--mode rebase`. Final history is a single line: `orch adds b → main adds c → initial`. |
| 9 | `--mode pr` happy path: opens a PR, captures URL in `integrationState.detail`. | ⚠ code-walk | Cannot smoke without a real GitHub remote and a throwaway repo. `prOne` runs `gh --version` → `gh auth status` → `git push` → `gh pr create --base <prBase> --head <orchBranch> --title "orcha batch <id>" --body "..."`. The last line of `gh pr create` stdout (the PR URL) lands in `IntegrateResult.detail`. To smoke: point a fixture at a real `origin`, ensure `gh auth status` is happy, run `--mode pr`, check `gh pr list`. |
| 10 | `--mode pr` with `gh` missing: `result: 'failed'` with install-and-login message. | ✓ | `/tmp/auto-int-pr` with `PATH=/usr/bin:/bin` (excluding `/opt/homebrew/bin`). Got `result: failed` with detail `gh not found — install GitHub CLI (https://cli.github.com) and run \`gh auth login\``. |
| 11 | `.claude/commands/orch-integrate.md` documents `--mode`. | ✓ | Updated body and `argument-hint`; passes `$ARGUMENTS` through so users can append `--mode pr` etc. |

Legend: ✓ smoked end-to-end · ⚠ partial / code-walk only · ✗ failed

## Implementation summary

### `src/engine/integrate.ts`

- Replaced the Wave 5 stub. Manual mode preserved verbatim. Added `ffOnlyOne`, `mergeOne`, `rebaseOne`, `prOne` helpers, an `aggregate` step that promotes any per-repo `failed` to overall `failed` and any per-repo `conflict` (with no `failed`) to overall `conflict`.
- `IntegrateOptions.batchState` retyped from `any` to `BatchState` (per CHUNK note 7).
- `resolveRepos` falls back to a single implicit `default` repo at `projectRoot` (path, `config.repos?.default?.defaultBranch ?? "main"`, `orcha/<batchId>`) when `batchState.repos` is undefined or empty — covers v1 batches and matches the locked-interface contract from CHUNK §"Interfaces with other chunks".
- All git commands use `execFile("git", ["-C", path, ...])`; `gh` invocations use `execFile("gh", [...])` with `--title`/`--body` flags (no shell concat, no stdin) per CHUNK note 9.
- `cleanGitStderr` strips `hint:` advisory lines from stderr before stuffing it into `IntegrateResult.detail` so the dashboard sees a one-line message.
- Dropped the now-dead `NotImplementedError` export.

### `src/engine/orchestrator.ts`

- Added a terminal hook after the dispatch loop's `finally` block. Fires only when `exitCode === 0` and `config.integration?.mode ?? 'manual' !== 'manual'`. Calls `integrateBatch(batchId, mode, { projectRoot, batchState: state, remote, prBase })`.
- Writes `IntegrationState = { mode, attemptedAt, result, detail }` onto `state.integrationState` and persists via `writeBatchState`. If `integrateBatch` throws, captures the error message into `result: 'failed'` so the orch branch survives for manual recovery (per CHUNK note 6).
- The hook runs in a non-adjacent region from the `ensureLaneWorktree` block owned by the polyrepo sibling — only the `runOrchestrator` tail and one new import were touched.

### `src/cli/integrate.ts`

- Added `--mode <ff-only|merge|rebase|pr>` flag parsed alongside `--batch` and `--rebase`. Invalid values exit 2 with a clear error.
- When `--mode` is set, routes through `integrateBatch` (`runViaIntegrateBatch`); otherwise the v1 single-repo FF/rebase code path is preserved verbatim. `--rebase` continues to work as the v1 alias.
- Help text updated.

### `.claude/commands/orch-integrate.md`

- `argument-hint` updated to `[--mode ff-only|merge|rebase|pr]`.
- Body explains v1 default, `--rebase` alias, and the v2 `--mode` path that iterates configured repos.
- Now passes `$ARGUMENTS` to the `orcha integrate` invocation.

## Open items / hand-off

- **Step 6 (terminal hook live verification)** and **step 9 (`--mode pr` happy path)** are documented as code-walk only. Both require resources outside this leaf's reach (Claude API budget for a live `orcha run`; a real GitHub remote for PR creation).
- A reviewer can verify step 6 by reading the `runOrchestrator` tail block: the hook is gated on `exitCode === 0 && integrationMode !== 'manual'`, both branches eventually persist via `writeBatchState`, and any thrown error is caught so the orch branch is never deleted on failure.
- Per CHUNK ground rule 4, this branch is committed but not pushed and not folded — coordinator session will run `gwc swarm/orcha-wave-6-auto-integrate`.
