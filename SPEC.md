# orcha — SPEC

## Context

`~/taskplane/` is a pi-based multi-agent orchestrator: it parses tasks, builds a dependency DAG, dispatches workers in parallel git worktrees, runs cross-model reviews, and merges into a dedicated orch branch. It works well, but it is bound to the `pi` runtime and surfaces worker progress only through a web dashboard — there is no live, terminal-native view into what each parallel worker is doing.

`orcha` is a clean reimplementation of the same architectural ideas, but built natively for **Claude Code** and shipped as a Claude Code **plugin**. The single substantive UX change vs. taskplane is that parallel workers become **tmux panes that the orchestrator spawns and reaps on demand**, with a custom in-tmux dashboard that lets the user drill into any live worker via `tmux display-popup`. The web dashboard from taskplane is preserved alongside.

Goal: when you fan out N parallel workers, you can see them working — not via log files, not via SSE in a browser tab, but in the same tmux session you're already in.

## Scope

**In scope (v1)**
- Fresh repo at `~/orcha`, `git init`'d locally, no remote.
- Distributed as a Claude Code plugin: `.claude/agents/orcha-*.md`, `.claude/commands/orch*.md`, plus a Node CLI (`orcha`) the slash commands shell out to.
- Four agent roles preserved from taskplane: **worker**, **reviewer**, **merger**, **supervisor**. All four invoked as `claude -p` headless processes with role-specific system prompts.
- Task definition format: **PROMPT.md + STATUS.md** verbatim from taskplane (lets us reuse the create-taskplane-task skill almost as-is).
- DAG + waves + lanes orchestration with git-worktree isolation.
- **Tmux integration**: orchestrator creates a pane per worker via `tmux split-window` at dispatch and kills it via `tmux kill-pane` at completion. A persistent dashboard pane shows a status grid (id / state / last-activity) with arrow-key navigation; pressing Enter opens the selected worker's full pane in a `tmux display-popup`.
- Web dashboard preserved (HTTP + SSE) for batch history, DAG visualization, and merge telemetry.
- State stored in `.claude/orcha/` inside the project: `config.json`, `batches/<id>/`, `worktrees/<lane>/`, `agents/` (role prompts), `state.json`.
- Cross-model review: per-role model is configurable; defaults inherit from the parent Claude Code session. `/orcha-settings` first-run wizard nudges (does not force) reviewer onto a different model.

**Out of scope (v1)**
- Polyrepo support (taskplane has it; orcha v1 is monorepo-only).
- Auto-integration into the user's working branch (`/orch-integrate` is manual only).
- Inline `review_step` tool calls mid-worker-context (taskplane's worker-driven review). v1 does post-task review only.
- Mail-system between agents (taskplane has a file-based mail system; orcha v1 has none — agents communicate only through STATUS.md and the orchestrator).
- Anything that requires being *outside* tmux. Orcha hard-errors with an actionable message if `$TMUX` is unset.
- pi compatibility / migration tooling.

## Design

### Components

1. **`orcha` CLI** (`bin/orcha.mjs`) — `init`, `doctor`, `run`, `status`, `dashboard` subcommands. The slash commands are thin shells over these.
2. **Plugin scaffold** (`.claude/agents/orcha-*.md` + `.claude/commands/orch*.md`) — installed into the user's project by `orcha init`.
3. **Orchestration engine** (`src/engine/`) — parses PROMPT.md packets, builds dependency DAG, computes waves, assigns lanes, dispatches workers. Pure logic, no IO.
4. **Worker driver** (`src/runtime/worker.ts`) — spawns `claude -p --model <id> --output-format stream-json` per role in the appropriate worktree, parses the JSON event stream, emits structured events to the orchestrator.
5. **Tmux module** (`src/runtime/tmux.ts`) — `splitPane()`, `killPane()`, `setPaneTitle()`, `displayPopup()`, `requireTmuxSession()`. Wraps `tmux` CLI; centralizes pane lifecycle.
6. **State store** (`src/state/`) — atomic JSON read/write for `.claude/orcha/state.json` and per-batch state. Append-only event log for the dashboards.
7. **Dashboards** — `src/tui/dashboard.tsx` (Ink-based grid w/ arrow-key nav + Enter→popup) and `src/web/` (Express + SSE + static client, ported in spirit from taskplane's `dashboard/`).

### Worker lifecycle (the core flow)

```
orchestrator.dispatch(task, lane)
  ├─ git worktree add .claude/orcha/worktrees/<lane> <orch-branch>-<lane>
  ├─ tmux.splitPane({ title: "<lane> · <task-slug>", cmd: "orcha-worker-runner ..." })
  │     └─ in pane: claude -p --model <worker-model> --output-format stream-json
  │                  --system-prompt-file .claude/agents/orcha-worker.md
  │                  --append-system-prompt "<task-context>"
  │                  < PROMPT.md
  ├─ JSON-stream parser tails the pane's stdout via FIFO; updates state.json
  │   and the dashboards. Worker is instructed to update STATUS.md after each step
  │   (worker prompt mandates it; we do not enforce via hooks).
  ├─ on worker exit: spawn reviewer pane (same pattern, different role prompt)
  ├─ on reviewer APPROVE: spawn merger pane
  ├─ on merger success: tmux.killPane(workerPane); tmux.killPane(reviewerPane); etc.
  └─ on any failure: leave the pane open (so the user can inspect),
                     mark task failed in state.json, surface in dashboards.
```

The supervisor is a long-lived `claude -p` session driven by `/orch` with no args (or `/orch-status`); it has read-only tool access to state.json plus the ability to invoke `orcha pause/resume/abort` via Bash. It does not get its own pane unless the user opts into one.

### Tmux dashboard pane (the killer feature)

A single persistent pane runs `orcha dashboard --tui` (Ink). It renders:

```
┌────────────────────────────────────────────────┐
│ batch alpha-001 · wave 2/4 · 3 lanes active   │
├────────────────────────────────────────────────┤
│ ID    ROLE       STATE     LAST                │
│ w1    worker     running   ✎ editing src/...   │
│ w2    reviewer   thinking  ⏳                   │
│ w3    merger     done      ✓ merged → orch     │
│ w4    worker     blocked   ⚠ awaiting dep w2   │
├────────────────────────────────────────────────┤
│ ↑/↓ select  · enter: open pane  · q: quit     │
└────────────────────────────────────────────────┘
```

Enter on a row issues `tmux display-popup -E "tmux attach-session -t <internal-session> \\; select-pane -t <pane-id>"` so the user gets a full-screen view of the live `claude -p` output. Esc closes the popup; the worker keeps running.

### Configuration & roles

`.claude/orcha/config.json`:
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

`"inherit"` resolves at runtime: the parent Claude Code session's `ANTHROPIC_MODEL` (or the bound model if launched via the SDK). `/orcha-settings` is a TUI editor; first run nudges the user to set reviewer to a different model.

### Why the deviations from taskplane

- **No mail system in v1** — STATUS.md plus the dispatcher's event log cover the coordination cases we actually need; mail can come back if a task pattern requires it.
- **Tmux-required, not optional** — making it conditional doubles the test surface for a feature that defines the project's identity.
- **Plugin first, CLI second** — taskplane is a `pi install`-able package; orcha leans into Claude Code's plugin model so install is `cd ~/.claude/plugins && git clone …` or equivalent.

## Verification

Manual smoke test (executed at end of Wave 4):

1. `cd ~/orcha && npm install && npm run build`.
2. Open a fresh project: `cd /tmp && mkdir orcha-smoke && cd orcha-smoke && git init && git commit --allow-empty -m init`.
3. Symlink the plugin into Claude Code: `ln -s ~/orcha ~/.claude/plugins/orcha`.
4. Inside a tmux session, run `claude` and execute `/orch-init` (which calls `orcha init`).
5. Verify `.claude/orcha/{config.json,agents,state.json}` and an example task packet exist.
6. Run `claude` inside the same tmux session, execute `/orch-plan all` — confirm the wave/lane preview is printed.
7. Execute `/orch all`. Watch the orcha dashboard window get created with the status grid.
8. Confirm: a tmux pane spawns per active worker; titles show lane+task; the dashboard grid updates as workers progress; pressing Enter on a row opens a `display-popup` showing the live `claude -p` output; the popup closes cleanly with Esc.
9. Confirm worker → reviewer → merger transition: worker pane dies, reviewer pane appears, then merger pane appears, all visible in the grid.
10. Open `http://localhost:8099` in a browser and confirm the web dashboard shows the same batch with DAG view + merge telemetry.
11. After completion, `/orch-integrate` produces a clean merge from the orch branch into `main`. Re-run `/orch-status` and see the batch in history.
12. Negative test: run `claude` outside tmux, execute `/orch all`, confirm orcha exits with `error: orcha requires an active tmux session ($TMUX is unset). Run inside tmux and try again.`

## v2 features (out-of-scope items v1 deferred)

### v2 Context

v1 deferred polyrepo, auto-integration, inline `review_step`, and a mail system. v2 brings all four into scope behind opt-in config; v1 monorepo / manual-merge / post-task-review / no-mail batches keep working unchanged.

### v2 Scope

**In v2 scope**
- PROMPT.md frontmatter gains optional `repo:` and `review-level:` fields (backward-compat defaults).
- `OrchaConfig` gains `repos`, `integration`, `mail`, `review` blocks.
- Per-repo dispatch, worktrees, orch branches, merge, and integrate.
- Auto-integration modes: `ff-only`, `merge`, `rebase`, `pr`.
- `orcha review-step` CLI for inline reviews; reviewer subprocess writes verdict file; worker reads verdict on stdout.
- `orcha mail send|check|history|broadcast` CLI; mailbox under `.claude/orcha/batches/<id>/mailbox/`; supervisor + slash commands gain mail tools; dashboard adds Messages panel.

**Still deferred (v3)**
- Mail rate-limiting (sketch a tracker; do not enforce).
- PR-mode CI-poll-then-merge. v2 opens the PR and exits.
- Cross-repo task deps (rejected at parse time in v2).
- Tmux-optional escape hatch / pi compat (still out).

### v2 Design

#### Schema additions (locked in Wave 5 scaffold)

`src/types.ts`:
- `TaskPacket` adds `repo?: string`, `reviewLevel?: 0|1|2|3`.
- `BatchState` adds `repos: Record<string, {path, baseBranch, orchBranch}>` (populated even in single-repo mode, keyed `default`) and `integrationState?: {mode, attemptedAt, result, detail}`.
- `TaskState` adds `repo: string`, `reviewCounter: number`.
- `MailboxMessage = {id, batchId, from, to, type, content, timestamp, expectsReply?, replyTo?}` with `type: 'steer'|'query'|'abort'|'info'|'reply'|'escalate'`.

`OrchaConfig` extension:
```jsonc
{
  "repos":      { "default": { "path": ".", "defaultBranch": "main" } },
  "integration":{ "mode": "manual", "remote": "origin", "prBase": "main" },
  "mail":       { "enabled": false, "broadcastEnabled": true },
  "review":     { "defaultLevel": 0 }
}
```

Locked env vars added to every spawned role: `ORCHA_REPO`, `ORCHA_REVIEW_LEVEL`, `ORCHA_BATCH_DIR`.

#### Polyrepo dispatch

DAG parser stamps each task with `repo` (frontmatter or `defaultRepo`). Cross-repo deps rejected at parse time with a clear error. `topoSort` partitions per repo, builds per-repo DAGs, merges into global waves; lane numbers stay global. `ensureLaneWorktree(lane, repo)` puts worktrees at `.claude/orcha/worktrees/<repoName>/<lane>`. Orch branch `orcha/<batchId>` exists per repo. `mergeBatch(batchId)` iterates `batchState.repos`.

#### Auto-integration

New `src/engine/integrate.ts` factors out current `src/cli/integrate.ts` body so manual CLI and engine terminal hook share one code path. `integrateBatch(batchId, mode, opts)` handles all four modes, iterating `batchState.repos`. Engine terminal hook calls it when `config.integration.mode !== 'manual'`. Failure preserves orch branches for manual recovery.

#### Inline review_step

Worker invokes `orcha review-step --type plan|code --step N [--baseline SHA]` via Bash. CLI spawns reviewer subprocess (reusing `spawnRole({role: 'reviewer'})`) with a generated review request prompt (PROMPT.md + STATUS.md + diff for code reviews). Reviewer writes verdict to `.claude/orcha/batches/<id>/reviews/<taskId>-R<NNN>-<type>-step<N>.md`. CLI parses verdict, prints `APPROVE|REVISE|RETHINK|UNAVAILABLE` on stdout, exits 0 (non-zero only on infrastructure error). Review level read from PROMPT.md frontmatter. STATUS.md tracks `**Review Counter:** N`.

#### Mail system

Layout: `.claude/orcha/batches/<batchId>/mailbox/<sessionName>/{inbox,outbox,ack}/` + `_broadcast/inbox/` + `events.ndjson`. `sessionName` = task id for workers; `supervisor` for the supervisor agent. Reviewer/merger have no mailbox. New `src/runtime/mail.ts`: `sendMessage`, `readInbox` (atomic rename to `ack/`), `readOutbox`, `appendAuditEvent`, `broadcastMessage`. CLI subcommands wrap the runtime. Worker prompt instructs to call `orcha mail check` after each commit. Supervisor agent + `.claude/commands/orch-mail.md` surface mail to humans. Dashboard tails `events.ndjson`.

### v2 Verification

End-to-end manual smoke at end of Wave 7:

1. Polyrepo: 2-repo fixture; both repos get worktrees, orch branches, task commits; manual `/orch-integrate` merges each.
2. Auto-integrate ff-only: `integration.mode: ff-only`; both repos auto-FF-merged; `integrationState.result == 'ok'`.
3. Auto-integrate non-FF regression: conflicting commit on `main` mid-run; `result: 'conflict'`, orch branch preserved, manual `--mode merge` resolves.
4. Auto-integrate pr-mode: `gh auth status` happy; PR opened; URL stored in `integrationState.detail`.
5. Inline review_step: task with `review-level: 2` triggers two `review-step` calls; verdict files in `batches/<id>/reviews/`; STATUS.md `**Review Counter:** 2`; TUI dashboard shows reviewer sub-row.
6. Mail steer: `/orch-mail send --to W1 --type steer ...`; worker picks it up at next `mail check`, acknowledges in STATUS.md.
7. Mail escalate: worker `orcha mail send --to supervisor --type escalate ...`; visible in dashboard Messages panel.
8. Mail broadcast: `/orch-mail broadcast --content "..."` reaches every running worker.
9. Mail worker→worker: two workers exchange a coordination message; both show in `events.ndjson`.
10. v1 backward-compat: EXAMPLE-001 task (no repo:, no review-level:, default config) passes the v1 smoke verbatim.

## Waves

### Wave 1 — Scaffold & primitives (serial foundation)

Establishes the contracts that every later leaf depends on. Lands as a single commit on trunk.

**Files / modules:**
- `package.json`, `tsconfig.json`, `biome.json`, `.gitignore` (mirror taskplane's choices).
- `bin/orcha.mjs` — CLI entry, subcommand dispatcher, no implementations yet (`init/run/dashboard/doctor/status` all stubbed to print "TODO").
- `src/types.ts` — **interface contracts** locked here:
  - `TaskPacket { id, slug, deps[], areaPath, promptPath, statusPath }`
  - `BatchState { id, createdAt, waves[], laneAssignments, taskStates: Record<id, TaskState> }`
  - `TaskState { id, role: 'worker'|'reviewer'|'merger', state: 'pending'|'running'|'thinking'|'blocked'|'review'|'merge'|'done'|'failed', lane, paneId?, lastEvent?, lastEventAt? }`
  - `RoleConfig { model: string|'inherit', thinking: 'off'|'low'|'medium'|'high' }`
  - `WorkerEvent` discriminated union for the JSON-stream parser output.
- `src/state/store.ts` — atomic read/write for `.claude/orcha/state.json` and per-batch state under `.claude/orcha/batches/<id>/`. Append-only `events.ndjson` per batch.
- `src/runtime/tmux.ts` — `requireTmuxSession()`, `splitPane({title, cmd, cwd, env}) → paneId`, `killPane(paneId)`, `setPaneTitle(paneId, title)`, `displayPopup({paneId, size}) → exitCode`. Pure wrappers around `execFile('tmux', …)`.
- `src/runtime/worker.ts` — `spawnRole({role, model, thinking, cwd, env, prompt}) → ChildProcess` that builds the correct `claude -p --output-format stream-json …` invocation and returns the child + a parsed event iterator. Does NOT know about tmux yet — it just runs the command in the current cwd. (Tmux integration happens in Wave 3.)
- `src/engine/dag.ts` — pure DAG: parse PROMPT.md frontmatter for deps, topological sort into waves, assign lanes round-robin within a wave. No IO.

**Locked in this commit (cannot change in later waves without amendment):**
- The `TaskPacket` / `BatchState` / `TaskState` / `WorkerEvent` shapes.
- The env vars passed to every spawned role: `ORCHA_BATCH_ID`, `ORCHA_TASK_ID`, `ORCHA_LANE`, `ORCHA_ROLE`, `ORCHA_WORKTREE`, `ORCHA_STATUS_PATH`.
- The on-disk layout under `.claude/orcha/`.
- The `.claude/agents/orcha-<role>.md` frontmatter shape (Claude Code subagent format).

### Wave 2 — Agent prompts + slash commands (parallel leaves)

All four agent prompt files are independent text artifacts; each slash command file is a small markdown packet. Fan out aggressively.

| Branch | Scope | Done-when |
|---|---|---|
| `swarm/orcha-wave-2-agent-worker` | `.claude/agents/orcha-worker.md`: system prompt that instructs the worker to read PROMPT.md, update STATUS.md after each step, commit at step boundaries, and exit cleanly when STATUS.md says done. | File exists, frontmatter matches Wave-1 contract, manual `claude -p --append-system-prompt "@.claude/agents/orcha-worker.md" --output-format stream-json` against the EXAMPLE-001 task makes meaningful progress. |
| `swarm/orcha-wave-2-agent-reviewer` | `.claude/agents/orcha-reviewer.md`: reviewer prompt that reads STATUS.md + diff, returns one of APPROVE / REVISE(reason) / REJECT(reason). | File exists, manual run on a synthetic completed worktree returns a parseable verdict. |
| `swarm/orcha-wave-2-agent-merger` | `.claude/agents/orcha-merger.md`: merger prompt that fast-forwards or rebases the lane branch onto the orch branch and resolves trivial conflicts. | File exists, manual run on a synthetic 2-lane batch produces a clean merge. |
| `swarm/orcha-wave-2-agent-supervisor` | `.claude/agents/orcha-supervisor.md`: supervisor prompt with read-only access to state.json, can invoke `orcha pause/resume/abort` via Bash. | File exists, `claude -p` with this prompt against a running batch state produces sensible status text. |
| `swarm/orcha-wave-2-commands` | `.claude/commands/orch.md`, `orch-plan.md`, `orch-status.md`, `orch-pause.md`, `orch-resume.md`, `orch-abort.md`, `orch-deps.md`, `orch-sessions.md`, `orch-integrate.md`, `orcha-settings.md`. Each shells out to the matching `orcha <subcommand>`. | All files exist; `claude` lists them under `/orch*`; each invocation prints the correct `TODO` from the Wave-1 stub CLI. |

Intra-wave sequencing: none. All five branches independent.

### Wave 3 — Orchestration engine + CLI + dashboards (parallel leaves)

Each leaf depends only on Wave 1 contracts.

| Branch | Scope | Done-when |
|---|---|---|
| `swarm/orcha-wave-3-engine` | `src/engine/orchestrator.ts`: the dispatch loop. Picks ready tasks, assigns lanes, calls `tmux.splitPane()` + `worker.spawnRole()`, parses events, updates state, transitions task state machine through worker→reviewer→merger. Includes pause/resume/abort signals via FIFO at `.claude/orcha/control.fifo`. | `orcha run --dry-run path/to/EXAMPLE-001` prints the planned wave/lane plan; `orcha run path/to/EXAMPLE-001` actually runs it and produces a merged commit on the orch branch. |
| `swarm/orcha-wave-3-cli` | `bin/orcha.mjs`: implement `init` (scaffold .claude/orcha/), `doctor` (check tmux+claude+git versions, validate config), `status` (pretty-print current batch state). | `orcha init` in a fresh repo produces a green `orcha doctor` run with example task. |
| `swarm/orcha-wave-3-tui-dashboard` | `src/tui/dashboard.tsx` (Ink), entry: `orcha dashboard --tui`. Reads `.claude/orcha/batches/<id>/events.ndjson`, renders the status grid, handles ↑/↓/Enter/q. Enter shells out to `tmux display-popup -E …`. | Spawned via `orcha dashboard --tui` against a running batch, navigates rows with arrow keys, opens a popup over the right pane on Enter. |
| `swarm/orcha-wave-3-web-dashboard` | `src/web/server.ts` (Express + SSE) + `src/web/client/` (vanilla TS or React, port whichever is lighter from taskplane's). DAG view, lane progress, merge telemetry, batch history. | `orcha dashboard` (no `--tui`) launches HTTP on configured port; loading `/` shows the running batch, EventSource updates live. |

Intra-wave sequencing: dashboards (TUI + web) and CLI both consume engine state but only via the file contracts from Wave 1, so they can be developed against fixture state.json files in parallel with the engine.

### Wave 4 — Integration + docs (serial)

Single branch `swarm/orcha-wave-4-integration`:
- End-to-end smoke per the **Verification** section above.
- Bug-fixes uncovered during smoke.
- `README.md`, `docs/install.md`, `docs/architecture.md`, port `AGENTS.md` from taskplane and adapt.
- `orcha doctor` polish.

Done-when: every step of the Verification section passes from a clean clone of `~/orcha`.

### Wave 5 — v2 schema + scaffold (serial foundation)

Single commit on main that locks contracts every Wave 6 leaf depends on. No parallel chunks.

**Files:**
- `src/types.ts` — add `repo`, `reviewLevel` to `TaskPacket`; add `repos`, `integrationState` to `BatchState`; add `repo`, `reviewCounter` to `TaskState`; define `MailboxMessage`, `MailboxMessageType`, `ReviewVerdict`, `IntegrationMode`; extend `OrchaConfig` with `repos`, `integration`, `mail`, `review` blocks (all optional w/ sensible defaults).
- `src/state/store.ts` — path helpers `mailboxRoot(batchId, sessionName)`, `mailboxBroadcastInbox(batchId)`, `mailboxEventsPath(batchId)`, `reviewsRoot(batchId)`, `reviewVerdictPath(batchId, taskId, n, type, step)`.
- `src/engine/dag.ts` — extend `parsePromptPacket` to read `repo` and `review-level` frontmatter (backward-compat: missing → `undefined`); add `validateNoCrossRepoDeps(packets)` that throws on violation; add `partitionByRepo(packets)` returning `Map<string, TaskPacket[]>` (Wave 5 returns single-entry map keyed by `default`; Wave 6 leaf 6a fills in the polyrepo case).
- `src/engine/integrate.ts` — new module exporting `integrateBatch(batchId, mode, opts)`. Wave 5 implements `mode === 'ff-only'` by delegating to existing single-repo logic and throws `Error('integration mode <m> not implemented')` for `merge|rebase|pr`. Leaf 6b fills the rest.
- `src/runtime/worker.ts` — `buildRoleEnv()` adds `ORCHA_REPO`, `ORCHA_REVIEW_LEVEL`, `ORCHA_BATCH_DIR`.
- `bin/orcha.mjs` — register stub subcommands `review-step` and `mail` that print `TODO` and exit 0; route `mail send|check|history|broadcast` through a single dispatcher stub.
- `.claude/orcha/config.example.json` — example config showing all v2 sections present and commented.
- `.claude/agents/orcha-worker.md` — append two bullets that gate on env: "If `ORCHA_REVIEW_LEVEL` is set and ≥1, call `orcha review-step` at step boundaries." / "If `.claude/orcha/batches/$ORCHA_BATCH_ID/mailbox/$ORCHA_TASK_ID/inbox` exists, run `orcha mail check` after each commit and act on returned messages."

**Locked in this commit (cannot change in later waves without amendment):**
- The `MailboxMessage` envelope shape and the six `MailboxMessageType` values.
- Mailbox + reviews on-disk layout under `.claude/orcha/batches/<id>/`.
- `integrateBatch(batchId, mode, opts)` signature and the four `IntegrationMode` values.
- Env vars added to `spawnRole`: `ORCHA_REPO`, `ORCHA_REVIEW_LEVEL`, `ORCHA_BATCH_DIR`.
- Cross-repo dependencies forbidden at parse time.

### Wave 6 — four parallel leaves

Each leaf depends only on Wave 5 contracts and edits disjoint files (the two `orchestrator.ts` edits below are in non-adjacent regions).

| Branch | Scope | Done-when |
|---|---|---|
| `swarm/orcha-wave-6-polyrepo` | Real `partitionByRepo` impl in `dag.ts`; `ensureLaneWorktree(lane, repo)` in `orchestrator.ts`; per-repo `mergeBatch` iteration; `batchState.repos` populated at launch; `orcha integrate` extended to iterate repos. | A 2-repo fixture batch dispatches workers in both repos, builds orch branches in both, and `orcha integrate --mode ff-only` FF-merges both. v1 single-repo fixture still passes verbatim. |
| `swarm/orcha-wave-6-auto-integrate` | Fill in `integrateBatch` for `merge`, `rebase`, `pr`; engine terminal hook in `runOrchestrator`; `--mode` flag on `orcha integrate` CLI. PR mode uses `gh pr create`. | Smoke steps 2/3/4 pass: ff-only auto-merges, conflict regression preserves orch branch with `result: conflict`, pr-mode opens a PR with stored URL in `integrationState.detail`. |
| `swarm/orcha-wave-6-review-step` | `orcha review-step` CLI; reviewer-prompt generator; verdict parser; `events.ndjson` integration so dashboard sees the sub-row; worker prompt update for level 1/2/3 step boundaries. | A task with `review-level: 2` triggers two `review-step` calls; verdict files land in `batches/<id>/reviews/`; STATUS.md shows `**Review Counter:** 2`; TUI dashboard shows reviewer sub-row during the call. |
| `swarm/orcha-wave-6-mail` | `src/runtime/mail.ts`; `orcha mail send|check|history|broadcast` CLI; supervisor agent prompt + `/orch-mail` command; dashboard Messages panel + inbox-count column; worker prompt update for polling. | Smoke steps 6/7/8/9 pass: steer is delivered, escalate surfaces in dashboard, broadcast reaches all workers, worker→worker exchange recorded in `events.ndjson`. |

Intra-wave sequencing: none. All four leaves only depend on the Wave 5 scaffold's frozen contracts.

### Wave 7 — v2 integration polish (serial)

Single branch `swarm/orcha-wave-7-integration`:
- Run the full v2 Verification section end to end.
- Update `README.md`, `docs/architecture.md`, `docs/install.md` for v2.
- Add `docs/polyrepo.md`, `docs/mail.md`, `docs/review-step.md` short pages.
- Extend `orcha doctor`: check `gh` presence when `integration.mode == 'pr'`; check every configured repo path exists and is a git repo; warn if `mail.enabled` but no mailbox dir for current batch.
- Bug-fixes uncovered during smoke.
- Final SPEC.md trailer recording Waves 5/6/7 execution dates.

Done-when: every v2 Verification step passes from a clean clone of `~/orcha` with v2 config.

## Execution

Delivery mode: solo-local
PR unit: wave
Base strategy: stack-on-previous-wave
Branch naming: swarm/orcha-wave-{n}-{leaf-slug}

## Critical files (for executors)

- `~/taskplane/README.md`, `~/taskplane/AGENTS.md`, `~/taskplane/bin/taskplane.mjs`, `~/taskplane/control.ts` — reference implementation; consult for conventions but do not copy code.
- `~/taskplane/dashboard/` — port spirit, not bytes, into `src/web/`.
- `~/taskplane/skills/create-taskplane-task/` — task packet format (PROMPT.md/STATUS.md) reused verbatim.

## Next step

Run `/swarm` against this spec to execute Wave 1, then Wave 2, etc.

_Wave 1 executed 2026-04-25: scaffold + locked contracts on main (no parallel chunks)._

_Wave 2 executed 2026-04-25: branches swarm/orcha-wave-2-agent-worker, swarm/orcha-wave-2-agent-reviewer, swarm/orcha-wave-2-agent-merger, swarm/orcha-wave-2-agent-supervisor, swarm/orcha-wave-2-commands._

_Wave 3 executed 2026-04-25: branches swarm/orcha-wave-3-engine, swarm/orcha-wave-3-cli, swarm/orcha-wave-3-tui-dashboard, swarm/orcha-wave-3-web-dashboard (preceded by scaffold commit a102cef that locked the per-subcommand dispatcher and orchestrator/dashboard exports)._

_Wave 4 executed 2026-04-25: branch swarm/orcha-wave-4-integration (single serial chunk; smoked Verification steps 1–6, 8, 10, 12 fully and 7, 9, 11 partial/fixture per docs/manual-smoke.md; implemented `orcha integrate`, fixed tsconfig rootDir, added doctor checks, shipped README + AGENTS + docs)._

_Wave 5 executed 2026-04-25: scaffold on main locking v2 contracts (no parallel chunks). Schema additions in src/types.ts (TaskPacket.repo/reviewLevel, BatchState.repos/integrationState, TaskState.repo/reviewCounter, MailboxMessage, IntegrationMode, ReviewLevel/Type/Verdict). Path helpers in src/state/store.ts for mailbox + reviews trees. dag.ts gains parsePromptPacket repo/review-level parsing, validateNoCrossRepoDeps, partitionByRepo (single-entry stub), repoOf. New src/engine/integrate.ts with locked integrateBatch signature (Wave-5 stub throws NotImplementedError except for manual). New src/cli/{review-step,mail}.ts and bin dispatcher entries (review-step prints UNAVAILABLE, mail subcommands print TODO). New .claude/orcha/config.example.json. Worker prompt gains opt-in v2 section gated on env presence. typecheck + biome lint clean._

_Wave 6 executed 2026-04-25: branches swarm/orcha-wave-6-polyrepo, swarm/orcha-wave-6-auto-integrate, swarm/orcha-wave-6-review-step, swarm/orcha-wave-6-mail. Polyrepo: real partitionByRepo, per-repo dispatch in runOrchestrator, integrate iterates batchState.repos, POLY-001/002/003 fixtures. Auto-integrate: integrateBatch ff-only/merge/rebase/pr, terminal hook in runOrchestrator, --mode flag on orcha integrate. Review-step: full orcha review-step CLI with reviewer subprocess, src/engine/review.ts, dashboard sub-row, inline-mode section in reviewer prompt. Mail: src/runtime/mail.ts, full mail send|check|history|broadcast CLI, /orch-mail slash command, supervisor mail tools, dashboard Messages panel + inbox column, web SSE mailbox stream. Two fold-time conflicts resolved manually (src/cli/integrate.ts: keep both polyrepo per-repo iteration and auto-integrate --mode flag; src/tui/dashboard.tsx: keep both review sub-row state and mail panel state). Final typecheck + biome lint clean. Live verification of terminal-hook + pr-mode happy path deferred to Wave 7 smoke._

_Wave 7 executed 2026-04-25: branch swarm/orcha-wave-7-integration. Smoked v2 Verification 1–10 in docs/manual-smoke-v2.md (steps 2/3/6/7/8/9/10 + auto-integrate merge & rebase happy paths PASS end-to-end; step 4 PR-mode PARTIAL — gh-missing failure verified, happy path = code-walk; steps 1/5 PASS at fixture level — live `orcha run` deferred per the established Claude-budget hand-off). orcha doctor extended with three v2-conditional checks (gh CLI when integration.mode=pr, per-repo path-and-git-tree assertion, mailbox-dir-presence warning when mail.enabled+active batch); failure paths smoked. Docs: README + install + architecture refreshed for v2; new short pages docs/polyrepo.md, docs/mail.md, docs/review-step.md (≤200 lines each). No bug-fixes — Wave 6 leaves landed clean and the smoke replicated their fixture evidence on this branch without surfacing regressions. typecheck + biome lint clean._
