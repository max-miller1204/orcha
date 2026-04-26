---
id: POLY-003
slug: poly-cross-repo-dep
deps: [POLY-002]
repo: a
---
# Polyrepo negative example: cross-repo dependency

Used to confirm orcha rejects cross-repo deps at parse time. POLY-003 lives
in repo `a` but depends on POLY-002, which lives in repo `b` — this is
forbidden in v2 (see `validateNoCrossRepoDeps` in `src/engine/dag.ts`).

`orcha run POLY-001 POLY-002 POLY-003 --dry-run` should exit non-zero with a
`CrossRepoDependencyError` message.

## Done when

- [ ] Never runs (it's a negative fixture).
