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

## Why this shape (deviations from taskplane)

- **No mail system in v1.** STATUS.md plus the dispatcher's event log cover
  the coordination cases v1 actually needs.
- **Tmux-required, not optional.** Making it conditional doubles the test
  surface for the project's defining feature.
- **Plugin-first.** Install is `git clone` into `~/.claude/plugins/orcha`;
  Claude Code discovers `.claude/agents/` and `.claude/commands/` from
  there.
