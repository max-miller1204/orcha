# orcha — Polyrepo

orcha v2 supports dispatching a single batch across multiple git
repositories. Each task targets exactly one repo via PROMPT.md
frontmatter; orcha builds per-repo worktrees, per-repo `orcha/<batchId>`
branches, and per-repo merges.

This page is the short reference. For the full design see SPEC.md
§ "v2 Design / Polyrepo dispatch".

## Configure repos

`.claude/orcha/config.json`:

```jsonc
{
  // …existing fields…
  "repos": {
    "default": { "path": ".",          "defaultBranch": "main" },
    "api":     { "path": "/abs/api",   "defaultBranch": "main" },
    "web":     { "path": "../web",     "defaultBranch": "develop" }
  },
  "defaultRepo": "default"
}
```

Notes:

- The keys (`default`, `api`, `web`) are repo *names* — they show up in
  worktree paths, dry-run plans, and integrate output as `[name]`.
- `path` may be absolute or relative to the project root.
- `defaultRepo` is what tasks land in when their PROMPT.md omits `repo:`.
  Falls back to the implicit `"default"` if unset.
- Omitting the `repos` block keeps v1 single-repo behavior — the engine
  synthesizes one implicit `default` entry pointing at the project root.

## Tag tasks with `repo:`

```yaml
---
id: API-001
slug: api-add-route
deps: []
repo: api
---
```

Tasks without a `repo:` line resolve to `defaultRepo`. The dry-run plan
prints a `repo=…  worktree=…` column per task whenever the batch spans
more than one repo (or when a single repo is configured under a
non-default name):

```
batch batch-… (dry-run)
tasks: 2 · waves: 1
repos:
  api: /abs/api
  web: /abs/web
  wave 1 (2 tasks):
    lane-0  API-001  (api-add-route)  repo=api  worktree=…/worktrees/api/lane-0
    lane-1  WEB-001  (web-fix-button) repo=web  worktree=…/worktrees/web/lane-1
```

## What gets created per repo

Per repo `R` in the batch:

- `.claude/orcha/worktrees/<R>/lane-<n>/` — one git worktree per lane the
  repo participates in. Created via `git worktree add` against the
  repo's path.
- `orcha/<batchId>` — one orch branch *inside* the repo (not the project
  root). Lane branches are `orcha/<batchId>-lane-<n>`.
- `batchState.repos[R]` — `{ path, baseBranch, orchBranch }`. `baseBranch`
  is captured from the repo's `HEAD` symbolic-ref at batch start; a
  detached HEAD is rejected with an actionable message.

The batch-level `state.json` always carries the `repos` block — even for
the implicit-default v1 case — so `orcha integrate`, the auto-integrate
hook, and the dashboards all read one shape.

## Cross-repo deps are rejected

If task `T1` in repo `a` declares `deps: [T2]` and `T2` lives in repo
`b`, the parser throws at `orcha run` time:

```
$ orcha run …
orcha run: task "T1" (repo "a") depends on "T2" (repo "b") — cross-repo
deps are not supported in v2; split into separate batches or co-locate
the tasks in one repo.
exit=1
```

This is intentional: v2 builds independent per-repo DAGs, then zips them
into global waves position-wise. There is no machinery to wait on a task
in another repo.

If you actually need cross-repo coordination, run them as separate
batches and chain them via your job runner, or co-locate the work in a
monorepo.

## Integrate per repo

`orcha integrate` (no flag) iterates `batchState.repos` and runs the
default fast-forward in each. With `--mode <m>`, `integrateBatch`
iterates the same map. Per-repo log lines are prefixed `[<repoName>]`:

```
$ orcha integrate
orcha integrate: [api] orcha/batch-… → main (ff-only)
orcha integrate: [api] main now at 12abcd
orcha integrate: [web] orcha/batch-… → develop (ff-only)
orcha integrate: [web] develop now at 34cdef
```

A failure in any repo returns a non-zero exit but does not block the
others — failed repos' orch branches survive for manual recovery.

## Doctor

`orcha doctor` adds one extra check when `repos` is non-empty: each
repo's `path` must exist and pass `git rev-parse --git-dir`. This is a
required check; the offending repo name is named in the output.

## Out of scope

- Cross-repo deps (rejected at parse time).
- Orchestrating a partial subset of repos at run time. Each invocation
  runs every task you pass; the partition is implicit (per
  `frontmatter.repo`).
- Mixed default-branch logic per task. `defaultBranch` is per repo.
