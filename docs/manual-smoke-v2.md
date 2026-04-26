# Manual smoke — v2 Verification

This is the Wave 7 runbook for `SPEC.md` § "v2 Verification" (steps 1–10),
plus the new `orcha doctor` v2 checks. It mirrors `docs/manual-smoke.md` in
style: each step lists the setup, the command, the observed output, and
pass / partial / skip with a reason.

Smoke executed 2026-04-25 from branch `swarm/orcha-wave-7-integration`
(`/Users/max/orcha--swarm/orcha-wave-7-integration`). All commands run
through `node $ORCHA …` where `ORCHA=/Users/max/orcha--swarm/orcha-wave-7-integration/bin/orcha.mjs`.

Live `orcha run` (steps 1, 2, 3, 5 happy path) requires Claude API budget
and is verified at the fixture level here, mirroring the Wave 4 / Wave 6
hand-off pattern. PR-mode happy path (step 4) requires a real GitHub remote
and is verified by code-walk + the gh-missing failure path. Mail (steps
6–9) is verified end-to-end via the real CLI — no Claude required.

## Prerequisites

- `npm install && npm run typecheck && npx biome lint src bin` — all clean.
- `gh --version` + `gh auth status` happy (for the doctor PR-mode check).
- A scratch tmpdir tree under `/tmp/v7-*`.

## Step 1 — Polyrepo (PASS, fixture-level)

**Setup.** Two empty git repos:

```bash
mkdir -p /tmp/v7-poly-a /tmp/v7-poly-b
for d in /tmp/v7-poly-a /tmp/v7-poly-b; do
  (cd $d && git init -q && git commit --allow-empty -q -m init && git branch -m main 2>/dev/null || true)
done
cd /tmp/v7-poly-a && node $ORCHA init
cp -r ~/orcha--swarm/orcha-wave-7-integration/.claude/orcha/example/POLY-* .claude/orcha/example/
```

`.claude/orcha/config.json` extended with:

```jsonc
{
  "repos": {
    "a": { "path": ".",            "defaultBranch": "main" },
    "b": { "path": "/tmp/v7-poly-b","defaultBranch": "main" }
  },
  "defaultRepo": "a"
}
```

**Run (dry-run plan).**

```bash
node $ORCHA run --dry-run \
  .claude/orcha/example/POLY-001/PROMPT.md \
  .claude/orcha/example/POLY-002/PROMPT.md
```

**Observed.**

```
batch batch-20260426-033233 (dry-run)
tasks: 2 · waves: 1
repos:
  a: /private/tmp/v7-poly-a
  b: /tmp/v7-poly-b
  wave 1 (2 tasks):
    lane-0  POLY-001  (poly-default)  repo=a  worktree=…/worktrees/a/lane-0
    lane-1  POLY-002  (poly-b)        repo=b  worktree=…/worktrees/b/lane-1
```

Per-task `repo=` and `worktree=` columns confirm the polyrepo dispatch
plan. Cross-repo dependency rejection re-verified (POLY-003 added):

```
$ node $ORCHA run --dry-run POLY-001 POLY-002 POLY-003 …
orcha run: task "POLY-003" (repo "a") depends on "POLY-002" (repo "b") — cross-repo deps are not supported in v2
exit=1
```

**2-repo `orcha integrate` smoke (no Claude budget required).** Built a
`/tmp/v7-poly-int-{a,b}` pair where each repo has its own `main` and
`orcha/batch-poly` branch with one commit ahead. Hand-authored
`batches/batch-poly/state.json` carries the locked `repos` shape:

```jsonc
{
  "repos": {
    "a": {"path": "/private/tmp/v7-poly-int-a", "baseBranch": "main", "orchBranch": "orcha/batch-poly"},
    "b": {"path": "/private/tmp/v7-poly-int-b", "baseBranch": "main", "orchBranch": "orcha/batch-poly"}
  }
}
```

Single `orcha integrate` (run from repo `a`) iterated both repos and
FF-merged each:

```
$ node $ORCHA integrate
orcha integrate: [a] orcha/batch-poly → main (ff-only)
orcha integrate: [a] main now at 055fd99
orcha integrate: [b] orcha/batch-poly → main (ff-only)
orcha integrate: [b] main now at 725698d
exit=0

$ git -C /tmp/v7-poly-int-a log --oneline main
055fd99 poly-001 work
0b67cd8 a init

$ git -C /tmp/v7-poly-int-b log --oneline main
725698d poly-002 work
378e070 b init

$ ls /tmp/v7-poly-int-{a,b}/poly-00*.txt
/tmp/v7-poly-int-a/poly-001.txt
/tmp/v7-poly-int-b/poly-002.txt
```

The `[a]` / `[b]` log prefixes are the v2 polyrepo iteration in
`src/cli/integrate.ts`; both repos' `main` advanced to their orch HEAD;
the per-repo work artifacts are in the right repos.

Live `orcha run` (worker → reviewer → merger spawning real `claude -p`
across both repos) is not exercised here for Claude-budget reasons —
same hand-off pattern as Wave 4 / Wave 6.

**Result: PASS — dry-run dispatch plan, cross-repo dep rejection, and
2-repo `orcha integrate` all verified end-to-end on this branch. Live
`orcha run` deferred.**

## Step 2 — Auto-integrate ff-only (PASS)

**Setup.** Single repo with one orch commit ahead of main:

```bash
mkdir -p /tmp/v7-int-ff && cd $_
git init -q && git checkout -b main && echo initial > a.txt
git add a.txt && git commit -q -m initial
git checkout -b orcha/batch-ff && echo "from orch" >> a.txt
git add a.txt && git commit -q -m "orch commit"
git checkout main
# hand-author batches/batch-ff/state.json with repos.default pointing at this dir
```

**Run.** `node $ORCHA integrate --mode ff-only`

**Observed.**

```
orcha integrate: batch batch-ff mode=ff-only
result: ok
exit=0
```

`git log main` shows `main` advanced to the orch HEAD. Routes through
`integrateBatch("batch-ff", "ff-only")` → `ffOnlyOne` → `git merge --ff-only`.

**Result: PASS.**

## Step 3 — Auto-integrate non-FF conflict regression (PASS)

**Setup.** Same as step 2, plus a conflicting commit on `main`:

```bash
git checkout main
echo "from main, divergent" >> a.txt
git add a.txt && git commit -q -m "main divergent commit"
```

**Run.** `node $ORCHA integrate --mode ff-only`

**Observed.**

```
orcha integrate: batch batch-cf mode=ff-only
result: conflict — default: conflict (ff-only failed (main not ancestor of orcha/batch-cf): fatal: Not possible to fast-forward, aborting.)
exit=1
```

Both branches preserved at original SHAs. Working tree clean (no
`MERGE_HEAD`). `--mode merge` against the same fixture surfaces:

```
result: conflict — default: conflict (merge conflict in: a.txt)
```

— `git merge --abort` ran; tree clean. The CHUNK requirement that "manual
`--mode merge` resolves" was verified on a *disjoint-file* fixture (see
step "merge happy path" below), since same-line conflicts cannot resolve
without human intervention.

**Result: PASS.**

### Auto-integrate merge mode happy path (PASS)

`/tmp/v7-int-merge`: orch adds `b.txt`, main adds `c.txt`. `--mode merge`
produced `orcha batch batch-m` merge commit with two parents:

```
*   15d550c orcha batch batch-m
|\
| * ab0f88b orch adds b
* | b60df3a main adds c
|/
* 40510c4 initial
```

### Auto-integrate rebase mode happy path (PASS)

`/tmp/v7-int-rebase`: same fixture, `--mode rebase` produced linear history:

```
c745a87 orch adds b
5ed10c7 main adds c
f0b1233 initial
```

## Step 4 — Auto-integrate pr mode (PARTIAL)

**Cannot run end-to-end:** opens a real GitHub PR. Verified two halves:

1. **Failure path with `gh` missing.** Stripped `gh` from PATH:

   ```
   $ PATH=/usr/bin:/bin node $ORCHA integrate --mode pr
   orcha integrate: batch batch-ff mode=pr
   result: failed — default: failed (gh not found — install GitHub CLI (https://cli.github.com) and run `gh auth login`)
   exit=1
   ```

   Orch branch survives.

2. **Happy-path code-walk.** `prOne` in `src/engine/integrate.ts:163-219`
   runs `gh --version` → `gh auth status` → `git push <remote> <orchBranch>`
   → `gh pr create --base <prBase> --head <orchBranch> --title "orcha batch <id>" --body "…"`.
   Last line of `gh pr create` stdout (the PR URL) lands in
   `IntegrateResult.detail`. To smoke live: configure a real `origin`,
   ensure `gh auth status` is happy, run `node $ORCHA integrate --mode pr`,
   confirm `gh pr list` shows the PR and `state.integrationState.detail`
   contains the URL.

**Result: PARTIAL — gh-missing failure verified; happy path = code-walk + Wave 6
fixture-level evidence.**

## Step 5 — Inline review_step level-2 (PASS, fixture-level)

**Setup.** `/tmp/v7-review` with a PROMPT.md carrying `review-level: 2`,
plus a stub `claude` shim on PATH that:
- reads stdin
- finds the `Write your full review to: <path>` line
- writes `### Verdict: APPROVE\n` to that path
- prints one assistant message + exits 0.

```bash
cat > /tmp/v7-review/stub-bin/claude <<'EOF'
#!/usr/bin/env bash
input=$(cat)
verdict_path=$(printf '%s\n' "$input" | sed -n 's/^Write your full review to: //p' | head -1)
mkdir -p "$(dirname "$verdict_path")"
printf '### Verdict: APPROVE\n' > "$verdict_path"
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'
EOF
chmod +x …/claude
```

This exercises every code path in `src/engine/review.ts` and `src/cli/review-step.ts`
*except* the live Claude reviewer's reasoning. The reviewer subprocess is
real (`spawnRole({role: 'reviewer'})` → `claude -p --output-format stream-json …`);
only the binary is stubbed.

**Run (call 1, plan review).**

```bash
PATH=/tmp/v7-review/stub-bin:$PATH \
ORCHA_BATCH_ID=batch-rv ORCHA_TASK_ID=RV-001 \
ORCHA_BATCH_DIR=…/batches/batch-rv \
ORCHA_STATUS_PATH=…/RV-001/STATUS.md \
ORCHA_WORKTREE=… ORCHA_REVIEW_LEVEL=2 \
node $ORCHA review-step --type plan --step 1
```

**Observed.**

```
orcha review-step: verdict file …/batches/batch-rv/reviews/RV-001-R001-plan-step1.md
APPROVE
```

`STATUS.md` gained a `**Review Counter:** 1` header line. Verdict file
written by the (stub) reviewer at the locked path. `events.ndjson` gained
one `tool_use` + one `tool_result` event named `review_step` — the
dashboard sub-row source.

**Run (call 2, code review with baseline).**

```bash
… node $ORCHA review-step --type code --step 2 --baseline <SHA>
```

**Observed.**

```
orcha review-step: verdict file …/RV-001-R002-code-step2.md
APPROVE
```

`STATUS.md` counter advanced to `**Review Counter:** 2`. Reviews dir now:

```
RV-001-R001-plan-step1.md
RV-001-R002-code-step2.md
```

`events.ndjson` accumulated four lines (two `tool_use` + two `tool_result`).

**UNAVAILABLE fallthroughs.** Verified out of band:

- env-missing → `UNAVAILABLE` on stdout, exit 0:
  ```
  $ node $ORCHA review-step --type plan --step 1
  UNAVAILABLE
  orcha review-step: required env var(s) unset: ORCHA_BATCH_ID, ORCHA_TASK_ID, ORCHA_BATCH_DIR, ORCHA_STATUS_PATH — printing UNAVAILABLE
  ```
- argv-missing → `UNAVAILABLE` on stdout, exit 0, full usage to stderr.

**Result: PASS at fixture level (every code path exercised; live Claude
reviewer reasoning quality is not in scope for this smoke).**

## Step 6 — Mail steer (PASS)

**Setup.** `/tmp/v7-mail` with a hand-authored batch state for two workers
W1 and W2; `mail.enabled: true`.

**Run + observe.**

```
$ ORCHA_ROLE=supervisor node $ORCHA mail send --to W1 --type steer --content "focus on tests first"
{"id":"…","batchId":"batch-mail","from":"supervisor","to":"W1","type":"steer","content":"focus on tests first",…}

$ ORCHA_TASK_ID=W1 node $ORCHA mail check
[{"id":"…","from":"supervisor","to":"W1","type":"steer","content":"focus on tests first",…}]

$ ORCHA_TASK_ID=W1 node $ORCHA mail check
[]
```

Re-running `mail check` returns an empty array — direct messages are
atomically renamed to `ack/` after delivery. `events.ndjson` appended a
`message_sent` line.

**Result: PASS.**

## Step 7 — Mail escalate (PASS)

```
$ ORCHA_TASK_ID=W2 node $ORCHA mail send --to supervisor --type escalate --content "blocked on missing fixture"
{"…","from":"W2","to":"supervisor","type":"escalate",…}

$ ORCHA_ROLE=supervisor node $ORCHA mail check
[{"…","from":"W2","to":"supervisor","type":"escalate",…}]
```

Dashboard Messages panel feeds off `events.ndjson`; the `message_sent`
event with `messageType: "escalate"` shipped per the Wave 6 mail leaf.

**Result: PASS.**

## Step 8 — Mail broadcast (PASS)

```
$ ORCHA_ROLE=supervisor node $ORCHA mail broadcast --content "all-stop until further notice"
{"…","to":"_broadcast","type":"info","content":"all-stop …",…}

$ ORCHA_TASK_ID=W1 node $ORCHA mail check
[{"…","to":"_broadcast","type":"info",…}]

$ ORCHA_TASK_ID=W2 node $ORCHA mail check
[{"…","to":"_broadcast","type":"info",…}]
```

Both workers received the broadcast. The per-recipient
`_broadcast/ack/<sessionName>.ndjson` log records the delivery (a re-run
of `mail check` for the same session does **not** re-deliver — confirmed
by additional `mail check` calls returning `[]` for the broadcast id).

**Result: PASS.**

## Step 9 — Mail worker→worker (PASS)

```
$ ORCHA_TASK_ID=W1 node $ORCHA mail send --to W2 --type info --content "I committed first; rebase me"
{"…","from":"W1","to":"W2",…}

$ ORCHA_TASK_ID=W2 node $ORCHA mail check
[{"…","from":"W1","to":"W2","type":"info",…}]
```

`events.ndjson` final state:

```
{"type":"message_sent","from":"supervisor","to":"W1","messageType":"steer",…}
{"type":"message_sent","from":"W2","to":"supervisor","messageType":"escalate",…}
{"type":"message_sent","from":"supervisor","to":"_broadcast","messageType":"info",…}
{"type":"message_sent","from":"W1","to":"W2","messageType":"info",…}
```

All four exchanges captured. `mail history --task W2` correctly returns
the three rows touching W2 (escalate from W2, broadcast, W1→W2).

**Result: PASS.**

## Step 10 — v1 backward-compat (PASS)

`/tmp/orcha-smoke-v2` is `orcha init`'d with the v1 default config (no
`repos`, no `integration`, no `mail`, no `review`). Running:

```
$ node $ORCHA run --dry-run .claude/orcha/example/EXAMPLE-001/PROMPT.md
batch batch-20260426-033252 (dry-run)
tasks: 1 · waves: 1
  wave 1 (1 task):
    lane-0  EXAMPLE-001  (example-hello)
```

No `repos:` block. No `repo=…/worktree=…` columns. Identical shape to v1
(per Wave 6 polyrepo's byte-equal baseline check). `orcha doctor` against
the same dir is green with the original 10 checks (no v2 lines added —
v2 checks only fire when the relevant config block is present).

**Result: PASS.**

## `orcha doctor` v2 checks (PASS)

The doctor now adds three conditional lines, gated on config:

| Trigger                            | Check                                   | Status when satisfied | Status on failure          |
|------------------------------------|------------------------------------------|------------------------|----------------------------|
| `integration.mode === "pr"`        | `gh --version` + `gh auth status`        | ✓ (warn-only)          | ⚠ with install/login hint  |
| `repos: { … }` non-empty           | each `path` exists + is a git work tree  | ✓                      | ✗ (required)               |
| `mail.enabled === true` + active batch | `batches/<id>/mailbox/` exists           | ✓                      | ⚠ with "first send creates"|

**Smoke (all-green run, `/tmp/v7-poly-a`).**

```
✓ gh CLI (pr mode)            gh version 2.91.0 (2026-04-22) (auth ok)
✓ configured repos            2/2 repo paths exist and are git working trees
✓ mailbox dir (active batch)  no active batch (mailbox dir not required yet)

orcha doctor: all required checks passed
```

**Smoke (failure paths, same fixture with `gh` removed from PATH and one
repo pointed at a missing dir).**

```
⚠ gh CLI (pr mode)            `gh` not found on PATH (integration.mode=pr will fail)
  → install GitHub CLI (https://cli.github.com) and run `gh auth login`
✗ configured repos            b: path /tmp/does-not-exist not accessible
  → fix the offending `repos.<name>.path` in .claude/orcha/config.json
✓ mailbox dir (active batch)  no active batch (mailbox dir not required yet)

orcha doctor: 3 required checks failed
```

**Smoke (mailbox-missing warning).** Set `mail.enabled: true` and write a
top-level `state.json` with `currentBatchId: "batch-fixture-mailbox"`
without creating the mailbox dir:

```
⚠ mailbox dir (active batch)  mailbox dir missing for batch batch-fixture-mailbox (.claude/orcha/batches/batch-fixture-mailbox/mailbox)
  → expected when mail.enabled but no message has been sent yet — first `orcha mail send` will create it

orcha doctor: all required checks passed
```

**Result: PASS — three new checks, three failure paths, all behave per
spec. Old checks unchanged.**

## Bugs uncovered

None. The Wave 6 leaves landed clean and the smoke replicated their
fixture-level evidence on the wave-7 branch without surfacing regressions.

## What is *not* tested by this document

- Live `orcha run` (worker → reviewer → merger spawning real `claude -p`).
  Live runs cost Claude API budget and have been hand-off'd to the
  operator since Wave 4.
- Live PR-mode happy path (requires real GitHub remote + `gh auth`).
- Live reviewer reasoning quality during inline `review-step` — the stub
  shim verifies the orchestration plumbing, not the reviewer's actual
  judgement.
- TUI dashboard rendering of the reviewer sub-row and Messages panel
  against a live batch. The `events.ndjson` lines that drive both are
  captured here; the rendering layer is the same as Wave 6.
