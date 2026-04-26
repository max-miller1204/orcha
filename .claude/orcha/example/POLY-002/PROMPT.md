---
id: POLY-002
slug: poly-b
deps: []
repo: b
---
# Polyrepo example: repo `b`

Used together with POLY-001 to smoke-test orcha's polyrepo dispatch (Wave 6).

The `repo: b` frontmatter routes this task to the `b` entry in
`config.repos`. The orchestrator should add a worktree under
`.claude/orcha/worktrees/b/lane-N/` of the project root and create the
`orcha/<batchId>` branch inside repo `b` (not the project root).

## Done when

- [ ] Worker writes `poly-002.txt` to repo `b` with the line `hello from poly-002`.
