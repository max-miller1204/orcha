# Manual smoke — the live `claude -p` paths

Most of the verification protocol in `SPEC.md` § "Verification" can be
exercised offline against fixture state. A few steps cannot — they spawn
real `claude -p` workers via the orchestrator and consume API budget.
Operators should run these by hand before declaring an install
production-ready.

This document is the script.

## Prerequisites

- A green `orcha doctor` against a fresh project. See [install.md](install.md).
- An active tmux session (`echo $TMUX` should print a non-empty value).
- A funded Claude API key configured for `claude -p` (test with
  `claude -p --output-format stream-json "ping"`).
- A scratch project. Suggested:
  ```bash
  cd /tmp && rm -rf orcha-live && mkdir orcha-live && cd $_
  git init -q && git commit --allow-empty -m init
  orcha init && orcha doctor
  ```

## Step A — single-task end-to-end (SPEC step 7)

```bash
cd /tmp/orcha-live
orcha run .claude/orcha/example/EXAMPLE-001/PROMPT.md
```

**What you should see:**

1. `orcha` creates the orch branch `orcha/<batch-id>` (visible via
   `git branch --list 'orcha/*'`).
2. A new tmux pane opens for the worker. Its title is `lane-0 · example-hello`.
3. Stream events land in
   `.claude/orcha/batches/<batch-id>/events.ndjson` (`tail -f` it from
   another shell).
4. After the worker exits, a reviewer pane appears. After APPROVE, a merger
   pane. Each pane is killed once the role finishes successfully.
5. The summary line prints: `batch <id> → exit 0 (done=1)`.

If any pane stays open, the corresponding task is in `failed` state — the
pane is left up so the operator can `tmux select-pane` and inspect.

## Step B — TUI dashboard against the live batch (SPEC step 8)

In a sibling pane (still inside the same tmux session):

```bash
cd /tmp/orcha-live
orcha dashboard --tui
```

**Confirm:**

- The status grid renders with one row per task.
- ↑/↓ moves the highlighted row.
- Enter on a worker row whose `paneId` is non-empty opens a
  `tmux display-popup` over the live pane. Esc closes the popup; the
  worker keeps running.
- `q` exits the dashboard.

## Step C — role transitions (SPEC step 9)

Watch the dashboard or `tail -f events.ndjson` while step A runs:

- The `role` column for the example task transitions
  `worker → reviewer → merger`.
- The `state` column passes through
  `pending → running → review → merge → done`.

## Step D — web dashboard against the live batch (SPEC step 10)

In another shell:

```bash
cd /tmp/orcha-live
orcha dashboard         # starts Express + SSE on http://localhost:8099
```

Open `http://localhost:8099/` in a browser. Confirm:

- The running batch appears under the batch list.
- The detail view renders the DAG and the SSE stream is live (new events
  appear as the workers progress; you can verify by tailing
  `events.ndjson` in parallel and seeing the same lines surface in the UI).

## Step E — integrate after a real run (SPEC step 11)

After step A finishes:

```bash
cd /tmp/orcha-live
git switch main         # or whichever branch you want to fold the work into
orcha integrate         # defaults to fast-forward of orcha/<latest-batch-id>
```

If your working branch has commits the orch branch doesn't, the FF will
fail with a hint. Re-run with `--rebase` to replay your branch onto the
orch branch:

```bash
orcha integrate --rebase
```

Either way, conflicts are surfaced with a clear remediation message and
the working tree is left clean (no half-applied rebase, no `MERGE_HEAD`).

## Step F — control signals against a live batch

In one pane:

```bash
orcha run <PROMPT.md>...
```

In another:

```bash
orcha pause      # active wave finishes; next wave waits
orcha resume     # picks back up
orcha abort      # cooperative abort; --hard for an immediate kill
```

Confirm `state.json` reflects `paused → running` transitions and that
`abort` leaves the panes intact for forensics.

## What is *not* tested by this document

- Long-horizon multi-task DAGs (>5 waves). The engine's logic is identical
  to the single-task case but throughput and pane-density issues only
  surface at scale.
- Reviewer REVISE/REJECT loops. The example packet's task is too small to
  exercise these reliably without a hand-crafted PROMPT.md.
- Cross-model review. Set `roles.reviewer.model` to a different Claude
  model in `config.json` before step A and compare the resulting verdicts.
