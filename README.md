# orcha

Claude-Code-native multi-agent task orchestrator. Fan out N parallel workers,
**watch each one work in its own tmux pane**, and drill in via
`tmux display-popup` without leaving your terminal.

orcha builds dependency-aware task DAGs from `PROMPT.md` packets, dispatches
worker / reviewer / merger agents in parallel git worktrees, and persists
batch state under `.claude/orcha/`. A web dashboard tags along for DAG
visualisation and SSE-driven activity feeds.

## Why orcha

- **In-tmux dashboard.** A persistent pane shows the live status grid; arrow
  keys navigate, Enter pops up the chosen worker's pane in `display-popup`,
  Esc returns. No log files, no browser tab.
- **Git-worktree isolation per lane.** Each parallel worker edits its own
  checkout — no merge conflicts mid-run.
- **Cross-model review.** Worker, reviewer, merger, and supervisor are
  separately configurable; first-run wizard nudges reviewer onto a different
  model than the worker.
- **Plain files for state.** `state.json`, `events.ndjson`, and `STATUS.md`
  per task. Easy to tail, easy to diff, easy to resume.

## Quickstart (30 seconds)

```bash
cd ~                                # any project root
git init -q && git commit --allow-empty -m init   # if it isn't a repo yet
orcha init                          # scaffold .claude/orcha/
orcha doctor                        # green run = ready
orcha run --dry-run .claude/orcha/example/EXAMPLE-001/PROMPT.md
```

Inside a tmux session, `orcha run <PROMPT.md>` will spawn workers in
sibling panes. From another shell, `orcha dashboard` boots the web view at
`http://localhost:8099`.

## Install

See [docs/install.md](docs/install.md) for the full plugin setup. The short
version: clone this repo into `~/.claude/plugins/orcha`, then
`npm install && npm run build` inside it.

## CLI

| Subcommand | Purpose |
|------------|---------|
| `orcha init` | Scaffold `.claude/orcha/{config.json,state.json,agents/,example/}` |
| `orcha doctor` | Validate the install (tmux, claude, git, config, build artifacts) |
| `orcha run [--dry-run] <PROMPT.md>...` | Build the DAG, dispatch workers, write batch state |
| `orcha status [--batch <id>]` | Print active batch wave/lane progress |
| `orcha dashboard [--tui]` | Web (default) or in-tmux Ink dashboard |
| `orcha pause` / `resume` / `abort` | Send control signals to the active batch |
| `orcha integrate [--batch <id>] [--rebase]` | Merge `orcha/<batchId>` into the current branch |

## Documentation

- [docs/install.md](docs/install.md) — full install + first-run smoke
- [docs/architecture.md](docs/architecture.md) — components, worker lifecycle, on-disk layout, locked contracts
- [docs/manual-smoke.md](docs/manual-smoke.md) — end-to-end verification commands for the live `claude -p` paths
- [AGENTS.md](AGENTS.md) — convention guide for Claude Code agents working in this repo
- [SPEC.md](SPEC.md) — design spec (waves, scope, verification)

## Status

v1 — single-repo, post-task review only, tmux-required. See `SPEC.md`
"Out of scope" for the explicit non-features.

## Help / feedback

- `orcha --help` for CLI usage
- See `SPEC.md` for the design rationale
- Issues: open one against this repo
