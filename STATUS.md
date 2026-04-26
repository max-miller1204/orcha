# STATUS — Wave 4 (integration)

Branch: `swarm/orcha-wave-4-integration`
Worktree: `/Users/max/orcha--swarm/orcha-wave-4-integration`
Smoke fixture: `/tmp/orcha-smoke-60893/` (and a couple of synthetic side branches there)

## Verification matrix (SPEC § "Verification")

| # | Step | Result | Notes |
|---|------|--------|-------|
| 1 | `npm install && npm run build` | ✓ | Clean. Then noticed `build` emitted to `dist/src/cli/...`, but the dispatcher in `bin/orcha.mjs` looks for `dist/cli/...`. Added `"rootDir": "src"` to `tsconfig.json`; rebuild now lands at `dist/cli/run.js`. `npx tsc --noEmit` is clean. |
| 2 | Fresh project (`/tmp/orcha-smoke-$$ + git init + empty commit`) | ✓ | `/tmp/orcha-smoke-60893/` |
| 3 | `ln -s ~/orcha ~/.claude/plugins/orcha` | ⚠ | Simulated per CHUNK guidance. Invoked `orcha` via absolute path: `node /Users/max/orcha--swarm/orcha-wave-4-integration/bin/orcha.mjs ...`. No symlink created — would have shadowed any existing user install. |
| 4 | `orcha init` | ✓ | Creates `.claude/orcha/{config.json, state.json, agents/, example/EXAMPLE-001/}`. 4 agent prompts copied from plugin repo. |
| 5 | `orcha doctor` | ✓ | All required checks green after the tsconfig fix. Doctor now also reports node ≥ 22, `dist/` present (warn-only), and inside-tmux (warn-only). 11 lines of output for green run. |
| 6 | `orcha run --dry-run .claude/orcha/example/EXAMPLE-001/PROMPT.md` | ✓ | Prints batch id, wave count, lane assignments. |
| 7 | `orcha run …` (live) | ⚠ | **Not smoked end-to-end** — would consume Claude API credits and the chunk explicitly notes this is OK. Confirmed offline that `runOrchestrator` calls `tmux.requireTmuxSession()`, creates orch branch `orcha/<batchId>`, opens lane worktrees, and emits to `events.ndjson` (verified by code-walk + the synthetic-batch test in step 11). Live protocol documented in `docs/manual-smoke.md` step A. |
| 8 | `orcha dashboard --tui` against running batch | ✓ (against fixture) | Wrote a fixture batch state at `.claude/orcha/batches/batch-fixture/` + pointed `state.json` at it; spun up the TUI under `script` (PTY) and confirmed: status grid renders, header shows `wave 1/2 · 2 lane(s) active`, three rows visible (`w1 worker running`, `w2 reviewer thinking`, `w3 merger done`), color coding correct, footer shows `↑/↓ select · enter: open pane · q: quit`. Live-batch path requires step 7. |
| 9 | Worker → reviewer → merger transitions | ⚠ | Logic verified by code-walk in `src/engine/orchestrator.ts` (the per-task state machine). Cannot exercise live without step 7's API budget. Documented in `docs/manual-smoke.md` step C. |
| 10 | Web dashboard (`orcha dashboard` + http://localhost:8099) | ✓ | Started the server, hit `/` (HTTP 200, 1319 bytes), `/api/state`, `/api/batches`. Verified SSE: opened `/api/batches/batch-fixture/events` with `curl -N`, appended two lines to `events.ndjson`, both lines arrived as `data: {…}` SSE events on the open connection. |
| 11 | `orcha integrate` against synthetic batch | ✓ | New file `src/cli/integrate.ts`. Exercised four paths in the smoke project: (a) `--rebase` after main diverged from `orcha/batch-fixture` — replayed cleanly, `orch-only.txt` ended up on main; (b) default `--ff-only` against `orcha/batch-ff` from a sibling branch — fast-forwarded; (c) `--rebase` against a deliberately-conflicting branch — exit 1, working tree clean (no `REBASE-i` state), remediation hint printed; (d) negative paths: on-orch-branch refusal, missing-batch refusal, dirty-tree refusal. Live-batch integrate requires step 7. |
| 12 | Negative test (`$TMUX` unset → friendly error) | ✓ | `env -u TMUX node bin/orcha.mjs run …` exits 1 with: `orcha run: orcha requires an active tmux session ($TMUX is unset). Start a tmux session and re-run orcha inside it.` Wording is "close to" the SPEC text per CHUNK guidance — left as-is. |

Legend: ✓ smoked end-to-end · ⚠ partial / fixture only / docs hand-off · ✗ failed

## Fixes applied

1. **`tsconfig.json` — set `"rootDir": "src"`.** Without it, `tsc --outDir dist` emitted to `dist/src/cli/...` while the dispatcher in `bin/orcha.mjs` was looking for `dist/cli/...`. After the fix the dispatcher resolves built artifacts on the fast path. Also dropped `bin/**/*.mjs` from `include` since it lives outside `rootDir` and is not compiled.
2. **`src/cli/integrate.ts` — implementation.** Defaults to FF-only against `orcha/<batchId>`. With `--rebase`, replays the working branch onto the orch branch and aborts cleanly on conflict (no half-applied rebase). Refuses to run on the orch branch itself, on a detached HEAD, or with uncommitted changes. Looks up the batch id from `state.json.currentBatchId` (then `lastBatchIds[0]`) when `--batch` is omitted, mirroring `status.ts`.
3. **`src/cli/doctor.ts` — two new checks.** `node >= 22` (required) and `build artifacts (dist/)` (warn-only). Output stays at 11 lines for a green run, well under the ≤20-line CHUNK budget.

No locked Wave 1 contracts were touched. The dispatcher in `bin/orcha.mjs` and the dashboard router in `src/cli/dashboard.ts` are unchanged.

## New files

- `README.md` (root)
- `AGENTS.md` (root)
- `docs/install.md`
- `docs/architecture.md`
- `docs/manual-smoke.md`
- `STATUS.md` (this file)

## Open items / hand-off

- **SPEC steps 7, 9, and the live-batch portion of 11** require Claude API budget. Operators should follow `docs/manual-smoke.md` end-to-end before declaring an install production-ready.
- **Reviewer REVISE / REJECT loops** are not exercised by `EXAMPLE-001` (the task is too small to motivate revision). Hand-craft a richer PROMPT.md to test that path.

## Done-when checklist

- [x] `npm install && npm run build` succeeds.
- [x] `npx tsc --noEmit` is clean.
- [x] `orcha doctor` against the fresh smoke project is fully green.
- [x] `orcha init`, `orcha doctor`, `orcha run --dry-run`, `orcha status`, `orcha dashboard --tui` (fixture), `orcha dashboard` (web — start, fetch /, exit) each smoked end-to-end.
- [x] Live `orcha run` and integrate-after-real-run paths documented as `⚠` with operator hand-off in `docs/manual-smoke.md`.
- [x] Negative test (`$TMUX` unset → friendly error) works.
- [x] `src/cli/integrate.ts` implemented and exercised (rebase + FF + three negative paths).
- [x] `README.md`, `docs/install.md`, `docs/architecture.md`, `AGENTS.md` exist and read well.
- [x] `STATUS.md` records each Verification step's result.
- [x] No `--no-verify` skips. Commits are logical and focused.
