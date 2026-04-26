# AGENTS.md

## Purpose

This is the north star for AI coding agents working on **orcha**.

orcha is a Claude-Code-native multi-agent orchestrator. It builds a task
DAG from `PROMPT.md` packets, fans workers out into per-lane git
worktrees + tmux panes, and folds the results onto a per-batch orch
branch.

When in doubt, optimize for: **determinism, recoverability, clear operator
visibility, and tmux-first UX**.

---

## Project map (what to read first)

### 1) Global orientation
1. [`README.md`](README.md) — user-facing pitch + CLI surface
2. [`docs/architecture.md`](docs/architecture.md) — components, lifecycle, on-disk layout
3. [`SPEC.md`](SPEC.md) — design spec, scope, verification protocol

### 2) If your change is about the orchestration engine
- `src/engine/dag.ts` (frontmatter parse + topo sort + lane assignment)
- `src/engine/orchestrator.ts` (the dispatch loop + worker→reviewer→merger transitions)
- `src/engine/control.ts` (FIFO-backed pause/resume/abort)
- `src/runtime/worker.ts` (`claude -p` invocation + JSON-stream parser)
- `src/runtime/tmux.ts` (pane lifecycle wrappers)
- `src/state/store.ts` (atomic writes, single source of layout truth)

### 3) If your change is about the CLI
- `bin/orcha.mjs` (subcommand dispatcher — **structurally locked**)
- `src/cli/<name>.ts` — every subcommand exports `main(args): Promise<number>`
- `src/cli/_shared/{args,paths}.ts` — tiny zero-dep helpers

### 4) If your change is about the dashboards
- `src/tui/dashboard.tsx` (Ink — exports `runTuiDashboard`)
- `src/web/server.ts` (Express + SSE — exports `runWebDashboard`)
- `src/web/client/` (static HTML/JS)

### 5) If your change is about the agent prompts
- `.claude/agents/orcha-{worker,reviewer,merger,supervisor}.md`
- These are **bundled with the plugin**. `orcha init` copies them into
  the project's `.claude/orcha/agents/`.

### 6) Slash commands
- `.claude/commands/orch.md`, `orch-*.md`, `orcha-settings.md`
- Each shells out to the matching `orcha <subcommand>`.

---

## Locked contracts (do NOT change without a SPEC amendment)

These were fixed in Wave 1. Touching them breaks every wave above.

1. **Type shapes in `src/types.ts`** — `TaskPacket`, `BatchState`,
   `TaskState`, `RoleConfig`, `WorkerEvent`. Spelling, casing, fields:
   all load-bearing.

2. **Env vars** in `ENV_VARS` (`src/types.ts`):
   `ORCHA_BATCH_ID`, `ORCHA_TASK_ID`, `ORCHA_LANE`, `ORCHA_ROLE`,
   `ORCHA_WORKTREE`, `ORCHA_STATUS_PATH`. Renaming any breaks the
   agent prompts.

3. **On-disk layout** under `.claude/orcha/`. Adding new files is fine;
   moving existing ones is not.

4. **Subcommand contract** — `main(args: string[]): Promise<number>` for
   every `src/cli/<name>.ts`. The dispatcher in `bin/orcha.mjs` is also
   locked structurally; do not refactor its lazy-import logic.

5. **Dashboard exports** — `runTuiDashboard` from `src/tui/dashboard.tsx`,
   `runWebDashboard` from `src/web/server.ts`. The dispatcher in
   `src/cli/dashboard.ts` is also locked.

6. **Branch naming** — orch branch is `orcha/<batchId>`; per-lane branches
   are `orcha/<batchId>-lane-<n>`. `orcha integrate` and the orchestrator
   both rely on this string format.

If a bug genuinely requires changing one of these, **stop and surface
it** — that's a spec amendment, not a refactor.

---

## Always do

1. **Read before editing.** Open the corresponding `src/types.ts` shape
   and `src/state/store.ts` helper before touching anything that reads or
   writes on-disk state.
2. **Atomic writes.** Use the helpers in `src/state/store.ts` —
   `writeAtomic` / `writeJson`. Never `fs.writeFile` straight to a
   user-visible state file; concurrent readers will see partial writes.
3. **Append, don't rewrite, `events.ndjson`.** It is the canonical source
   for both dashboards. Never truncate it mid-batch.
4. **Run `orcha doctor` after structural changes.** It is the fastest
   integration smoke we have.
5. **Tmux-gate side-effecting commands.** Anything that calls
   `tmux.splitPane` / `displayPopup` should first call
   `requireTmuxSession()` so the failure mode is the friendly error, not
   an ENOENT from `tmux`.

## Never do

1. **Don't bypass the dispatcher.** Subcommands are loaded by name;
   adding a new one means adding a key to `SUBCOMMANDS` in
   `bin/orcha.mjs` and a matching `src/cli/<name>.ts`.
2. **Don't spawn `claude` directly from CLI files.** Always go through
   `src/runtime/worker.ts` so JSON-stream parsing and event emission stay
   centralised.
3. **Don't write to `worktrees/` from the engine.** Lane-local writes
   happen inside the worktree, by the worker process. The orchestrator
   only `git worktree add`s and reads.
4. **Don't add a new top-level dependency without justification.** orcha
   intentionally avoids a flag parser, a logger framework, and an
   assertion library. Tiny zero-dep helpers go in `src/cli/_shared/`.
5. **Don't `--no-verify` to skip pre-commit hooks.** Fix the underlying
   issue.

---

## Running smoke locally

In this repo:

```bash
npm install && npm run build           # green = build is clean
npx tsc --noEmit                       # green = types are clean
```

Against a scratch project:

```bash
SMOKE=/tmp/orcha-scratch && mkdir -p $SMOKE && cd $SMOKE
git init -q && git commit --allow-empty -m init
node ~/.claude/plugins/orcha/bin/orcha.mjs init
node ~/.claude/plugins/orcha/bin/orcha.mjs doctor          # all green
node ~/.claude/plugins/orcha/bin/orcha.mjs run --dry-run \
    .claude/orcha/example/EXAMPLE-001/PROMPT.md
```

For the live `claude -p` paths, see [`docs/manual-smoke.md`](docs/manual-smoke.md).

---

## Conventions

- **TypeScript.** Strict mode. NodeNext module resolution. Imports use
  `.js` extension even for `.ts` source — `tsx` and `tsc` both honour it.
- **No comments that restate the code.** Only WHY-comments or
  invariant/contract reminders.
- **Atomic commits per logical fix.** The merger pattern: each commit
  message describes the fix, not the smoke step that surfaced it.
- **Error messages are user-facing.** Include the next command the user
  should run.

---

## When the spec is incomplete

If you find a missing requirement, **do not invent one**. Either:

1. Stop and write up the gap in `STATUS.md` (worker pattern), or
2. Open a comment in `SPEC.md` and surface it to the operator.

Inventing scope is the most expensive failure mode in a multi-wave DAG.
