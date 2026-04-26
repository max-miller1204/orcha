# orcha — Architecture

## Component map

```
┌─ bin/orcha.mjs ──────────── subcommand dispatcher (lazy-imports src/cli/<name>.ts)
│
├─ src/cli/  ────────────────  thin command-line wrappers
│   ├─ init.ts          scaffolds .claude/orcha/
│   ├─ doctor.ts        validates the install
│   ├─ run.ts           parses argv, calls runOrchestrator()
│   ├─ status.ts        pretty-prints batch state
│   ├─ dashboard.ts     dispatches to TUI or web
│   ├─ pause / resume / abort  control-FIFO writers
│   └─ integrate.ts     ff/rebase orcha/<batchId> into current branch
│
├─ src/engine/ ──────────────  pure orchestration logic
│   ├─ dag.ts           PROMPT.md frontmatter parse + topo sort + lane assignment
│   ├─ control.ts       FIFO-backed pause/resume/abort channel
│   └─ orchestrator.ts  the dispatch loop (wave-by-wave, worker→reviewer→merger)
│
├─ src/runtime/ ─────────────  side-effecting runtime drivers
│   ├─ tmux.ts          execFile wrappers around the tmux CLI
│   └─ worker.ts        spawns `claude -p --output-format stream-json` per role,
│                       parses JSON events, yields WorkerEvent
│
├─ src/state/store.ts  ──────  atomic JSON read/write + append-only events.ndjson
│                              (single source of on-disk layout truth)
│
├─ src/types.ts ─────────────  the locked Wave 1 contracts (see "Locked contracts" below)
│
├─ src/tui/dashboard.tsx ────  Ink-based status grid; ↑/↓/Enter/q + tmux popup
│
└─ src/web/  ────────────────  Express + SSE web dashboard
    ├─ server.ts        REST + EventSource, polls events.ndjson
    └─ client/          static HTML/JS — DAG view, batch list, live log tail
```

The two dashboards are **read-only** consumers of the on-disk state. They
never call into the engine — they only tail `state.json` and
`events.ndjson`.

## Worker lifecycle

The engine processes one wave at a time. Within a wave, every ready task
runs in parallel. Per-task flow:

```
orchestrator.dispatch(taskId, lane)
  ├─ git worktree add .claude/orcha/worktrees/lane-<n> <orchBranch>-lane-<n>
  ├─ tmux.splitPane({title: "<lane> · <slug>", cmd: claude-p-invocation})
  │     └─ child process: claude -p --output-format stream-json
  │                       --append-system-prompt @.claude/agents/orcha-worker.md
  │                       < PROMPT.md
  ├─ JSON-stream parser tails the child's stdout via FIFO; appends to
  │   batches/<id>/events.ndjson and updates batches/<id>/state.json after
  │   every event.
  ├─ on worker exit: spawn reviewer pane (same pattern, different role prompt).
  ├─ on reviewer APPROVE: spawn merger pane.
  ├─ on merger success: tmux.killPane(...) for each role's pane.
  └─ on any failure: leave the pane open so the operator can attach,
                     mark the task `failed` in state.json, surface in dashboards.
```

The supervisor agent is long-lived and read-only by default — driven by
`/orch` with no args or `/orch-status`. It does not get its own pane unless
the operator opts into one.

## On-disk layout

Everything lives under `<projectRoot>/.claude/orcha/`:

```
.claude/orcha/
├── config.json               OrchaConfig (roles, tmux, web port, tasksRoot)
├── state.json                top-level pointer { currentBatchId, lastBatchIds, updatedAt }
├── agents/                   role prompts copied from the plugin repo at init time
│   ├── orcha-worker.md
│   ├── orcha-reviewer.md
│   ├── orcha-merger.md
│   └── orcha-supervisor.md
├── batches/<batchId>/
│   ├── state.json            BatchState (waves, laneAssignments, taskStates)
│   └── events.ndjson         append-only WorkerEvent log (one JSON per line)
├── worktrees/lane-<n>/       git worktrees per lane (gitignored — never committed)
├── control.fifo              named pipe for pause/resume/abort signals
└── example/EXAMPLE-001/      seed task packet (PROMPT.md + STATUS.md)
```

Writes are atomic: each writer emits to a `<file>.tmp.<pid>.<ts>` sibling
and renames into place. Concurrent readers always see a complete file.

The orch branch is named `orcha/<batchId>`. Per-lane branches are
`orcha/<batchId>-lane-<n>`. `orcha integrate` only touches the orch
branch — it never re-attaches lane branches.

## Locked Wave 1 contracts

These are load-bearing. Changing any of them requires a SPEC amendment, not
a refactor.

### Type shapes (`src/types.ts`)

- `TaskPacket { id, slug, deps[], areaPath, promptPath, statusPath }`
- `BatchState { id, createdAt, waves[], laneAssignments, taskStates }`
- `TaskState { id, role, state, lane, paneId?, lastEvent?, lastEventAt? }`
  with `role ∈ {worker, reviewer, merger}` and `state ∈ {pending, running, thinking, blocked, review, merge, done, failed}`.
- `RoleConfig { model: string|"inherit", thinking: "off"|"low"|"medium"|"high" }`
- `WorkerEvent` discriminated union: `start | thinking | tool_use | tool_result | message | status_update | exit | error`.

### Env vars passed to every spawned role

Defined in `ENV_VARS` (`src/types.ts`):

```
ORCHA_BATCH_ID, ORCHA_TASK_ID, ORCHA_LANE, ORCHA_ROLE,
ORCHA_WORKTREE, ORCHA_STATUS_PATH
```

Agent prompts and the orchestrator both refer to these by name.

### CLI subcommand contract

Every `src/cli/<name>.ts` exports `main(args: string[]): Promise<number>`.
The dispatcher in `bin/orcha.mjs` lazy-imports them and is structurally
locked — chunks must respect the dispatcher's per-name lookup.

### Dashboard exports

- `runTuiDashboard(args: string[]): Promise<number>` from `src/tui/dashboard.tsx`
- `runWebDashboard(args: string[]): Promise<number>` from `src/web/server.ts`

`src/cli/dashboard.ts` is a stable forwarder; the dashboards do not call
back into the engine.

## Configuration

Default `config.json` (written by `orcha init`):

```json
{
  "tasksRoot": "orcha-tasks",
  "roles": {
    "worker":     { "model": "inherit", "thinking": "high" },
    "reviewer":   { "model": "inherit", "thinking": "high" },
    "merger":     { "model": "inherit", "thinking": "off"  },
    "supervisor": { "model": "inherit", "thinking": "high" }
  },
  "tmux": { "dashboardWindow": "orcha", "popupSize": "90%" },
  "web":  { "port": 8099 }
}
```

`"inherit"` resolves at run time to the parent Claude Code session's bound
model. `/orcha-settings` is the TUI editor; the first run nudges the user
to set the reviewer to a different model than the worker.

## v2 components (additive)

v2 keeps every v1 contract intact and layers four opt-in features on
top. Every v2 path is gated either on a config block (`repos`,
`integration`, `mail`, `review`) or on a PROMPT.md frontmatter field
(`repo:`, `review-level:`); v1 batches don't see them.

### Polyrepo dispatch

- `src/engine/dag.ts` — `partitionByRepo`, `repoOf`, and
  `validateNoCrossRepoDeps` group packets by `frontmatter.repo`
  (defaulting to `config.defaultRepo`) and reject cross-repo deps at
  parse time.
- `src/engine/orchestrator.ts` — builds per-repo topo waves, zips them
  into global waves position-wise (lane numbers stay global), creates
  the `orcha/<batchId>` branch in every repo before any worktree adds,
  and threads `ORCHA_REPO` into every spawned role's env.
- `src/state/store.ts` — `laneWorktreeDirForRepo(projectRoot, repoName, lane)`
  puts worktrees at `.claude/orcha/worktrees/<repoName>/lane-<n>/`.
- `BatchState.repos: Record<string, {path, baseBranch, orchBranch}>` is
  always populated — even for the implicit-default v1 case — so
  consumers (`integrate`, terminal hook, dashboards) read one shape.

See [polyrepo.md](polyrepo.md) for the operator-facing reference.

### Auto-integration

`src/engine/integrate.ts` exports a single `integrateBatch(batchId, mode, opts)`
that backs both:

- the manual CLI `orcha integrate --mode <m>`, and
- the engine's terminal hook in `runOrchestrator` (fires when
  `config.integration.mode !== 'manual'` and the batch exited 0).

Five modes:

| Mode      | Per-repo action                                                              |
|-----------|------------------------------------------------------------------------------|
| `manual`  | no-op success; user runs `orcha integrate` themselves                        |
| `ff-only` | `git checkout <baseBranch> && git merge --ff-only <orchBranch>`              |
| `merge`   | `git checkout <baseBranch> && git merge --no-ff -m "orcha batch <id>" …`     |
| `rebase`  | `git checkout <orchBranch> && git rebase <baseBranch>` (linear history)      |
| `pr`      | `git push <remote> <orchBranch> && gh pr create --base <prBase> …`           |

A failure (or conflict) in any per-repo step preserves the orch branch
and surfaces in `state.integrationState = { mode, attemptedAt, result, detail }`.
The user can recover with `orcha integrate --mode <m>` manually.

### Inline review_step

`src/engine/review.ts` + `src/cli/review-step.ts`:

- Worker calls `orcha review-step --type plan|code --step <N> [--baseline <SHA>]`
  (gated on `$ORCHA_REVIEW_LEVEL` ≥ 1 from the worker prompt).
- CLI computes the next review index, updates `**Review Counter:** N` in
  STATUS.md, spawns a reviewer subprocess via `spawnRole({role: 'reviewer'})`
  with a generated user prompt (PROMPT.md + STATUS.md + diff for code reviews).
- Reviewer writes the verdict to
  `.claude/orcha/batches/<id>/reviews/<taskId>-R<NNN>-<type>-step<N>.md`,
  ending with `### Verdict: APPROVE|REVISE|RETHINK`.
- CLI parses the verdict file, prints one of `APPROVE|REVISE|RETHINK|UNAVAILABLE`
  on stdout, exits 0. `UNAVAILABLE` is the safety fallthrough on every
  infrastructure / parse failure.
- One `tool_use` + one `tool_result` event named `review_step` lands in
  `events.ndjson` so the TUI dashboard can render a reviewer sub-row
  during the call.

See [review-step.md](review-step.md) for the operator-facing reference.

### Mail system

`src/runtime/mail.ts` is the file-based primitive layer; `src/cli/mail.ts`
wraps it as `orcha mail send|check|history|broadcast`.

- Layout: `batches/<id>/mailbox/<sessionName>/{inbox,outbox,ack}/` per
  worker + `_broadcast/inbox/` shared + `events.ndjson` audit log.
- Six message types: `info | steer | query | abort | reply | escalate`.
- Reviewer/merger have no mailbox (lifetimes too short).
- Direct messages are atomically renamed `inbox → ack` on `mail check`;
  broadcasts stay in place and per-recipient acks live in
  `_broadcast/ack/<sessionName>.ndjson`.
- Workers poll `orcha mail check` after each commit (gated on
  `$ORCHA_BATCH_DIR`).
- `/orch-mail` slash command and the supervisor agent surface the same
  CLI to humans.
- TUI dashboard adds a Messages panel + inbox-count column; web
  dashboard SSE-tails `mailbox/events.ndjson`.

See [mail.md](mail.md) for the operator-facing reference.

### v2 env vars

Added to `spawnRole` in `src/runtime/worker.ts:buildRoleEnv`. Only
emitted when the orchestrator has values for them — v1 batches leave
them unset and the worker prompt's v2 section stays dormant:

| Env var               | Set when                                           |
|------------------------|---------------------------------------------------|
| `ORCHA_REPO`           | task's `frontmatter.repo` (or `defaultRepo`)       |
| `ORCHA_REVIEW_LEVEL`   | task's `frontmatter.review-level` ≥ 1              |
| `ORCHA_BATCH_DIR`      | always, in v2-aware orchestrator runs              |

## Why this shape (deviations from taskplane)

- **Mail is opt-in, not always-on.** STATUS.md plus the dispatcher's
  event log cover the coordination cases v1 needs; v2 adds a real mail
  system but keeps it gated on `mail.enabled` so simple batches don't
  pay for it.
- **Tmux-required, not optional.** Making it conditional doubles the test
  surface for the project's defining feature.
- **Plugin-first.** Install is `git clone` into `~/.claude/plugins/orcha`;
  Claude Code discovers `.claude/agents/` and `.claude/commands/` from
  there.
- **Cross-repo deps rejected at parse time.** Polyrepo dispatch builds
  *independent* per-repo DAGs and zips them into global waves; there is
  no machinery to wait on a task in another repo. Use separate batches
  if you need cross-repo coordination.
