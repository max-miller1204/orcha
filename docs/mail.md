# orcha — Mail

orcha v2 ships a file-based inter-agent mail system. Workers, the
supervisor, and humans (via `/orch-mail`) can send small typed messages
between sessions in a running batch. The reviewer and merger have no
mailbox — their lifetimes are too short.

Mail is opt-in (`mail.enabled: true` in `config.json`).

## Config

```jsonc
{
  // …
  "mail": { "enabled": true, "broadcastEnabled": true }
}
```

Workers gate mail polling on the orchestrator-set env var
`ORCHA_BATCH_DIR`. v1 batches leave it unset and skip mail entirely.

## Layout

Per batch:

```
.claude/orcha/batches/<batchId>/mailbox/
├── <sessionName>/
│   ├── inbox/           direct messages addressed to this session
│   ├── outbox/          mirror of what this session has sent
│   └── ack/             messages this session has read (atomic move on `mail check`)
├── _broadcast/
│   ├── inbox/           one file per broadcast — every recipient must drain
│   └── ack/<sn>.ndjson  per-recipient broadcast-id log (no re-delivery)
└── events.ndjson        append-only audit log (powers the dashboard Messages panel)
```

`sessionName` is a task id (e.g. `W1`) for workers and the literal
`supervisor` for the supervisor agent.

## Six message types

| Type       | Direction             | Worker reaction                                                  |
|------------|-----------------------|-------------------------------------------------------------------|
| `info`     | anyone → anyone       | log to STATUS.md and continue                                     |
| `steer`    | supervisor → worker   | adjust behavior; record in STATUS.md as `steered: …`              |
| `query`    | anyone → anyone       | reply via `mail send --type reply --reply-to <id>`                |
| `reply`    | anyone → anyone       | only relevant if you sent the original `query`                    |
| `escalate` | worker → supervisor   | surface to the human (dashboard Messages panel + `/orch-mail`)    |
| `abort`    | supervisor → worker   | append `STATUS: failed — aborted by supervisor` and stop          |

Content is capped at 4 KB UTF-8 per message.

## CLI

All four subcommands are wrappers around `src/runtime/mail.ts`. Sender
resolves: `--from` > `$ORCHA_ROLE=supervisor` > `$ORCHA_TASK_ID`. Batch
resolves: `$ORCHA_BATCH_ID` > `state.json:currentBatchId`.

```
orcha mail send       --to <id|_broadcast> --type <type> --content "..."
                      [--from <id>] [--expects-reply] [--reply-to <id>]

orcha mail check      [--task <id>]
                      Drain $ORCHA_TASK_ID's inbox + the broadcast inbox
                      it has not yet ack'd. Prints pending messages as JSON.

orcha mail history    [--task <id>]
                      Read events.ndjson (broadcasts always included
                      when --task is set).

orcha mail broadcast  --content "..." [--type <type>] [--from <id>]
                      Shorthand for `send --to _broadcast`.
```

## Worker contract

`.claude/agents/orcha-worker.md` instructs workers to call
`orcha mail check` after each commit (when `$ORCHA_BATCH_DIR` is set).
Acting on each message:

- `info` → STATUS.md `mail-info: …`, continue.
- `steer` → adjust behavior, record `steered: …`.
- `abort` → `STATUS: failed — aborted by supervisor`, stop.
- `query` → reply via `mail send --type reply --reply-to <id>`.
- `reply` / `escalate` → relevant only if you initiated the thread.

Workers may also raise blockers themselves:

```
orcha mail send --to supervisor --type escalate --content "blocked on …"
```

## Slash command

`/orch-mail` is the supervisor / human surface. It shells out to
`orcha mail` so the same env-resolution rules apply. Typical use:

```
/orch-mail send --to W1 --type steer --content "focus on tests first"
/orch-mail history --task W1
/orch-mail broadcast --content "all-stop until further notice"
```

## Dashboard surface

Both dashboards consume `mailbox/events.ndjson`:

- TUI (`orcha dashboard --tui`): adds an inbox-count column and a
  Messages panel showing recent `message_sent` events.
- Web (`orcha dashboard`): SSE-tails the same file into a live mail
  stream alongside the existing event feed.

## Doctor

When `mail.enabled: true` and there is an active batch
(`state.json:currentBatchId` set), `orcha doctor` adds a
`mailbox dir (active batch)` row. The check is **warn-only** — a missing
mailbox dir is normal until the first `mail send` for the batch creates
it.

## Out of scope (deferred to v3)

- Rate limiting (`rateLimitOk()` is a stub that always returns true).
- `message_replied` / `message_escalated` audit-event types (only
  `message_sent` is currently emitted).
- Cross-batch mail.
