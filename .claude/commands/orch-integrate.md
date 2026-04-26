---
description: Manually merge the orch branch into the working branch
allowed-tools: Bash(orcha:*)
argument-hint: "[--mode ff-only|merge|rebase|pr]"
---

Run `orcha integrate $ARGUMENTS`.

With no flag: fast-forward orch into the currently checked-out branch (v1 path).
With `--rebase`: rebase the working branch onto orch (v1 alias).
With `--mode <ff-only|merge|rebase|pr>`: route through the v2 `integrateBatch`
path that iterates configured repos in `batchState.repos`, checks out each
repo's configured `baseBranch` (or `orchBranch` for `rebase`), and folds in
`orcha/<batchId>`. `--mode pr` pushes the orch branch and opens a PR via `gh`.

!orcha integrate $ARGUMENTS
