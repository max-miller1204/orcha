---
id: POLY-001
slug: poly-default
deps: []
---
# Polyrepo example: default repo

Used together with POLY-002 to smoke-test orcha's polyrepo dispatch (Wave 6).

This packet has no `repo:` frontmatter, so it lands in `config.defaultRepo`
(or the implicit `default` repo when none is configured). Pair it with
POLY-002 (which sets `repo: b`) and a 2-repo `config.json` to exercise the
per-repo worktree / per-repo orch-branch path.

## Done when

- [ ] Worker writes `poly-001.txt` to repo `a` with the line `hello from poly-001`.
