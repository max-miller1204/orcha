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

### v2 additions (opt-in)

- **Polyrepo dispatch.** Tag tasks with `repo: <name>` in PROMPT.md
  frontmatter. orcha builds per-repo worktrees, per-repo `orcha/<batchId>`
  branches, and merges each repo independently. Cross-repo deps rejected at
  parse time. See [docs/polyrepo.md](docs/polyrepo.md).
- **Auto-integrate at terminal.** `integration.mode: ff-only|merge|rebase|pr`
  in `config.json`. Manual mode (default) preserves v1 behavior. PR mode
  pushes the orch branch and opens a GitHub PR via `gh`.
- **Inline `review_step`.** Tasks set `review-level: 1|2|3` in PROMPT.md;
  workers call `orcha review-step` at step boundaries and get a real
  reviewer subprocess verdict (`APPROVE`/`REVISE`/`RETHINK`/`UNAVAILABLE`).
  See [docs/review-step.md](docs/review-step.md).
- **File-based mail.** Six message types between workers + supervisor:
  `info | steer | query | abort | reply | escalate`. Wired into the
  TUI/web dashboards as a Messages panel and an inbox-count column. Opt
  in via `mail.enabled: true`. See [docs/mail.md](docs/mail.md).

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
| `orcha integrate [--batch <id>] [--rebase] [--mode <m>]` | Merge `orcha/<batchId>` into the current branch (`--mode ff-only\|merge\|rebase\|pr` opts into the v2 per-repo path) |
| `orcha review-step --type plan\|code --step <N> [--baseline <SHA>]` | (v2) called by workers — request a mid-task review; prints `APPROVE\|REVISE\|RETHINK\|UNAVAILABLE` |
| `orcha mail send\|check\|history\|broadcast` | (v2) inter-agent mail — see `docs/mail.md` |

## Documentation

- [docs/install.md](docs/install.md) — full install + first-run smoke
- [docs/architecture.md](docs/architecture.md) — components, worker lifecycle, on-disk layout, locked contracts
- [docs/manual-smoke.md](docs/manual-smoke.md) — v1 end-to-end verification commands
- [docs/manual-smoke-v2.md](docs/manual-smoke-v2.md) — v2 verification runbook (polyrepo, auto-integrate, review-step, mail)
- [docs/polyrepo.md](docs/polyrepo.md) — v2 polyrepo configuration + dispatch
- [docs/mail.md](docs/mail.md) — v2 mail system reference
- [docs/review-step.md](docs/review-step.md) — v2 inline `review-step` reference
- [AGENTS.md](AGENTS.md) — convention guide for Claude Code agents working in this repo
- [SPEC.md](SPEC.md) — design spec (waves, scope, verification)

## Status

v1 (stable): single-repo, post-task review only, tmux-required.

v2 (additive, opt-in): polyrepo dispatch, auto-integration modes, inline
`review-step`, file-based mail. Every v2 feature is gated on
`config.json` blocks (`repos`, `integration`, `review`, `mail`) or
PROMPT.md frontmatter (`repo:`, `review-level:`); a v1 config + v1
PROMPT.md still runs the v1 path verbatim.

See `SPEC.md` "v2 Scope" / "Still deferred (v3)" for the explicit
non-features.

## Help / feedback

- `orcha --help` for CLI usage
- See `SPEC.md` for the design rationale
- Issues: open one against this repo
