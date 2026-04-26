# Installing orcha

orcha ships as a Claude Code plugin plus a Node CLI. There is no npm
publish — install is by clone (or symlink, for development).

## Prerequisites

- macOS or Linux. Windows + WSL works in theory but is unverified.
- **Node ≥ 22** (`engines.node` in `package.json`).
- **tmux** on `$PATH`. orcha hard-errors if `$TMUX` is unset at run time.
- **`claude` CLI** on `$PATH` — orcha shells out to `claude -p` for every
  worker/reviewer/merger/supervisor invocation.
- **git ≥ 2.30** (worktrees are used heavily).

### v2 prerequisites (only if you opt into the v2 features)

- **`gh` CLI** with `gh auth login` — required only when
  `integration.mode` is set to `pr`. `orcha doctor` warns (does not
  error) when `gh` is missing while pr-mode is configured. Other modes
  (`ff-only`, `merge`, `rebase`, `manual`) do not need `gh`.
- **All configured `repos[<name>].path` exist as git working trees** —
  `orcha doctor` errors otherwise (the new `configured repos` check).
- **`mail.enabled: true`** is enough to surface mail in dashboards;
  `orcha doctor` warns when an active batch's mailbox dir is still
  missing (normal until the first `orcha mail send` for the batch).

## Step 1 — clone the plugin

```bash
mkdir -p ~/.claude/plugins
cd ~/.claude/plugins
git clone <repo-url> orcha
cd orcha
```

If you're hacking on orcha locally and already have it elsewhere (e.g.
`~/orcha`), prefer a symlink so edits land instantly:

```bash
ln -s ~/orcha ~/.claude/plugins/orcha
```

## Step 2 — install dependencies and build

```bash
cd ~/.claude/plugins/orcha
npm install
npm run build
```

`npm run build` emits to `dist/`. The CLI dispatcher (`bin/orcha.mjs`)
prefers `dist/cli/<name>.js` and falls back to compiling `src/cli/<name>.ts`
on the fly via `tsx`, so a forgotten build is non-fatal — just slower.

## Step 3 — make `orcha` runnable

The package exposes a `bin` entry, so `npm install -g .` from the repo will
do, but the more common pattern for plugins is to call the entrypoint
directly:

```bash
alias orcha="node ~/.claude/plugins/orcha/bin/orcha.mjs"
```

Add that to your shell rc.

## Step 4 — initialise a project

```bash
cd ~/your-project
orcha init           # creates .claude/orcha/{config.json,state.json,agents/,example/}
orcha doctor         # all required checks should be green
```

A green `orcha doctor` run looks like this (v1 default config):

```
✓ node >= 22                 v22.x
✓ tmux on PATH               tmux 3.x
✓ inside tmux session        $TMUX=...
✓ claude on PATH             ...
✓ git on PATH                git version 2.x
✓ git repository (cwd)       /path/to/your/project
✓ .claude/orcha/config.json  parsed; web.port=8099
✓ example task packet        EXAMPLE-001 (...)
✓ agent prompts              4/4 in .claude/orcha/agents
✓ build artifacts (dist/)    dist/ present at dist/cli/

orcha doctor: all required checks passed
```

The `inside tmux session` check is **warn-only** — orcha will still
scaffold and dry-run outside tmux, but `orcha run` requires `$TMUX` to be
set.

With v2 config blocks present, three extra lines appear:

```
✓ gh CLI (pr mode)           gh version 2.x ... (auth ok)        # only when integration.mode=pr
✓ configured repos           N/N repo paths exist and are git working trees   # only when repos: { … }
✓ mailbox dir (active batch) <relpath> | no active batch | mailbox dir missing for batch <id>  # only when mail.enabled
```

`gh CLI` and `mailbox dir` are warn-only; `configured repos` is required
(an unreachable repo path is a hard error).

## Step 5 — first run

```bash
# inside a tmux session
orcha run --dry-run .claude/orcha/example/EXAMPLE-001/PROMPT.md
```

This prints the planned wave/lane plan without spawning anything. Drop
`--dry-run` to actually dispatch (note: this consumes Claude API credits —
see `docs/manual-smoke.md` for the live verification protocol).

## Troubleshooting

- `orcha: subcommand "<x>" has no implementation module yet` — your tree is
  out of date. `git pull` and re-run `npm run build`.
- `orcha requires an active tmux session ($TMUX is unset)` — start tmux
  first, then re-run inside it.
- `agent prompts: not in project; 4/4 found in plugin repo` — warn-only.
  Run `orcha init --force` to copy them locally so review rendering is
  closer to what the workers see.
- `build artifacts (dist/) missing` — warn-only. Run `npm run build`. The
  dispatcher will fall back to source via `tsx`, but startup is slower.
