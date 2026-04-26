# orcha — Inline review_step

orcha v2 lets workers request mid-task reviews instead of waiting for
the post-task reviewer. Workers call `orcha review-step` at step
boundaries when their PROMPT.md frontmatter sets a non-zero
`review-level`; orcha spawns a real reviewer subprocess in the same
worktree and returns a verdict.

This is opt-in per task. v1 batches and `review-level: 0` tasks behave
exactly as before — one post-task reviewer pane after the worker exits.

## When to set `review-level`

Set it in the task's PROMPT.md frontmatter:

```yaml
---
id: T1
slug: my-task
deps: []
review-level: 2
---
```

| Level | Trigger                                                                | Use when                                                              |
|-------|-------------------------------------------------------------------------|-----------------------------------------------------------------------|
| 0     | (default) post-task review only                                         | small / mechanical tasks where mid-task review is overhead            |
| 1     | plan review after the initial STATUS.md planning block                  | tasks where the plan can go wrong but the code is straightforward     |
| 2     | plan review + code review after each commit (with `--baseline <SHA>`)   | normal medium-risk tasks                                              |
| 3     | levels 1 + 2, plus a final code review of the full diff before STATUS: done | high-risk / refactor / API-shape tasks                                |

The default is `config.review.defaultLevel` (or `0`).

## What `orcha review-step` does

```
orcha review-step --type plan|code --step <N> [--baseline <sha>]
```

1. Reads PROMPT.md (next to STATUS.md) and STATUS.md.
2. For `--type code`, captures `git diff <baseline>..HEAD` from the
   worker's worktree.
3. Computes the next review index `N` (1-based, scoped to the task).
4. Updates the worker's STATUS.md header to `**Review Counter:** N`.
5. Spawns a reviewer subprocess via `spawnRole({role: 'reviewer'})` —
   same `claude -p` invocation the post-task reviewer uses, just with a
   review-step-specific user prompt.
6. The reviewer writes the full review to
   `.claude/orcha/batches/<batchId>/reviews/<taskId>-R<NNN>-<type>-step<N>.md`,
   ending with `### Verdict: APPROVE` (or `REVISE` / `RETHINK`).
7. orcha parses the file, prints the verdict word on stdout, and exits 0.
8. Emits one `tool_use` + one `tool_result` event named `review_step`
   into `events.ndjson` so the TUI dashboard renders a reviewer sub-row.

## Verdict semantics

| Verdict       | Worker's reaction                                                      |
|---------------|-------------------------------------------------------------------------|
| `APPROVE`     | Continue.                                                               |
| `REVISE`      | Read the verdict file (path on stderr), apply feedback, re-run with the same `--step`. |
| `RETHINK`     | Back up to planning: append a new STATUS.md block, retry from the top. |
| `UNAVAILABLE` | Append `noted: review unavailable, proceeding without` to STATUS.md and continue. |

`UNAVAILABLE` is the safety fallthrough — emitted on missing env vars,
argv misuse, an unparseable verdict file, or any infrastructure failure
the worker cannot recover from on its own. Exit code is **always 0**:
workers parse stdout, not exit code.

## Required env

The orchestrator sets these when spawning a worker; `orcha review-step`
checks them at startup:

| Env var               | Purpose                                              |
|------------------------|-----------------------------------------------------|
| `ORCHA_BATCH_ID`       | locate the batch's reviews dir                       |
| `ORCHA_TASK_ID`        | counter scoping + verdict-file naming                |
| `ORCHA_BATCH_DIR`      | resolve project root                                 |
| `ORCHA_STATUS_PATH`    | absolute path to the worker's STATUS.md              |
| `ORCHA_WORKTREE`       | (optional) git diff cwd; defaults to `process.cwd()`|
| `ORCHA_REVIEW_LEVEL`   | gate in the worker prompt — present + ≥1 means call this CLI |

Any missing required var ⇒ stdout `UNAVAILABLE`, stderr names the
missing names, exit 0.

## File layout

```
.claude/orcha/batches/<batchId>/
├── reviews/
│   ├── <taskId>-R001-plan-step1.md
│   ├── <taskId>-R002-code-step2.md
│   └── …
├── events.ndjson                  ← tool_use/tool_result events for the dashboard
└── state.json
```

Verdict files persist for the life of the batch — they're the audit
trail. The dashboard sub-row reads `events.ndjson` (cheap append-only
log); the verdict file is for post-hoc inspection by humans.

## Smoke

`docs/manual-smoke-v2.md` § "Step 5" walks a fixture-level smoke that
exercises every code path here using a stub `claude` shim. To smoke live,
set `ORCHA_REVIEW_LEVEL=2` on a real worker and watch the reviewer pane
appear briefly, then disappear, between commits.
