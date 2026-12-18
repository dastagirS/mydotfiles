# Pi RPC message board

Delegation bound to one parent Pi session. Loading the extension registers tools and commands but starts no coordinator or workers. The first `subagent` call or `/board status` initializes the board in the session's working directory and records the binding; later calls, reloads, and resumes reuse it. Delegate through the `subagent` skill and tool only after agreeing on task design.

## Architecture

```text
parent Pi extension ── authenticated local HTTP ── detached coordinator
       ↑ pushed availability                         ├─ SQLite FIFO inbox
       │ explicit claim / acknowledgement            └─ worker RPC stdin/stdout
       └──────────── upward-only worker reports ──────────────┘
```

The coordinator owns and drains each worker's RPC pipes. Delegation returns a handle immediately. Worker posts persist before availability notifications. Those notifications update a passive agent summary rail, not the model conversation.

## Automatic initialization and live delivery

There is no manual initialization, delivery toggle, pause, or stop. The first board use creates the coordinator; report delivery is live from then on. Starting a brand-new session does not create a board. Resuming or reloading an existing binding reconnects it automatically and restores live delivery.

`/board status` remains a human shortcut; `/board agents` opens the roster. There are no initialization, pause, reconnect, or stop commands.

A single, non-focus-capturing summary row sits above the editor. It remains visible when quiet as `agents` plus aggregate state counts, or `idle` when no worker state is known. A lost connection reconnects in the background without a warning state; reports remain durable meanwhile. Counts replace agent names, so up to 32 retained indicators never add summary rows. Error/interruption/decision counts take priority on narrow terminals; truncation is explicit. The native footer, token/context/cost display and My PA status remain untouched.

Counts use Pi's native animated loader for starting/working/stopping, amber `!` for decisions, green `✓` for agents with results awaiting review, red `×` for failure, `?` for interrupted control, and muted `·`/`−` for idle/stopped work with retained reports. Counts describe agent indicators, not total report bodies, physical live-worker inventory, or task success. Acknowledged idle results disappear; deferred unanswered decisions remain visible. Reports queue while the parent is disconnected.

Human `/board agents` opens a focused, on-demand roster using the public native custom-UI overlay. It never automatically opens or initializes a board. Stable creation-order names (`agent1`, `agent2`, …) are sorted with failures/interrupted control/decisions first, then working/results/retained idle work. At most six agent rows are visible; use Up/Down, PageUp/PageDown, Home/End to scroll and Esc or `q` to close. Smaller terminals reduce the viewport or show the compact summary; counts and rows fit available width. Closing restores editor focus without changing unsent input; unrelated dialogs remain intact.

State arrives as bounded passive metadata in existing availability pushes. Rendering and roster inspection do not read report bodies, lease/acknowledge reports, call the model, or poll. The spinner is local UI animation only and stops while blocked, hidden, disconnected, or disposed. RPC/print mode keeps normal tools/status commands; native component factories are not rendered there, and `/board agents` safely directs unsupported clients to `/board status`.

A coordinator already running older code cannot push per-agent metadata. Its queued-report aggregate is shown without inventing worker states (`agent metadata unavailable` when there are no reports); full rows arrive after an explicit coordinator restart when its workers are safely handled. Loading the extension never automatically restarts a live coordinator. To pick up changed native `.ts` helpers reliably, restart only the parent Pi process and resume the same session (`pi --continue`); `/reload` can retain cached helpers. This UI revision needs no coordinator/worker restart.

Pending counts travel in availability notifications. A coordinator still running older code is supported through an event-driven status read; no restart, timer polling, or model call is required to update the label. A dropped subscription reconnects with bounded backoff and a fresh consumer identity; queued reports are not deleted.

While connected and live, the parent receives up to three event notifications per batch through compact visible Pi custom messages with `triggerTurn: true` and steering delivery. Each `board-updates` line carries harness metadata (`eventId`, worker id, revision, kind, source, bounded `summaryPreview`, `summaryTruncated`, bounded answer preview) and never the full report body. Previews are capped at 240 characters and remain untrusted data; full details stay in SQLite and behind `subagent` action `read` with the exact `eventId`. Idle parents wake; busy parents receive notifications at Pi's safe steering boundaries; a long blocking parent tool still delays reasoning. The coordinator records a durable notification ledger when it leases a live batch. Released claims, reloads with a fresh consumer, and coordinator restarts do not re-inject already-notified events, so an unacknowledged error or startup failure cannot loop notifications. Reports remain pending and inspectable until acknowledged. New events still deliver, and a failed Pi injection clears the ledger entry and re-queues the batch without automatically retrying in a loop. Explicit `retry` clears suppression and retry counters for unleased pending reports.

Live notification is at most once per event until acknowledgement or explicit retry; model execution is still not exactly once. Claiming or notifying does not delete a report. Parent acknowledges after handling or explicitly deferring it; acknowledgement works after a reload using the replacement consumer when the event's notification ledger entry proves delivery. Unanswered decision records remain visible after acknowledgement. Replayed answered events include an answer preview and explicit truncation flag; the complete answer stays in SQLite. Do not answer an already-answered event again. Exhausted delivery attempts stall FIFO instead of silently dropping reports; inspect before explicitly retrying.

## Compact tool output

Both parent `subagent` and worker `board_post` use two compact content lines by default: tool/action, then a short outcome. Status summarizes bounded job/state/pending counts instead of dumping task/path previews. Acknowledgements show report counts; worker posts say queued, not handled. Acceptance/cancellation requests never imply implementation success or process exit. Errors remain visible in red.

Use Pi's native expand toggle (`Ctrl+O` by default, or click the tool row) for full arguments and textual results. Expanded rendering has a 1 Mi-character safety limit with an explicit marker; normal bounded board responses fit in full. Incomplete/malformed/older results fall back to a compact "expand for details" message, not a raw JSON dump. These are display-only renderers: original model results, saved session data, FIFO, delivery timing and explicit controls are unchanged. Reload the parent to load the new TypeScript renderers; running workers do not need to be cancelled.

## Parent interface

Use the parent-only `subagent` skill for the coordination protocol.

| Action | Inputs / behavior |
|---|---|
| `delegate` | `task`, explicit `scope[]`, `acceptance[]`; optional existing `cwd`, `provider`, `model`, `thinking`, `taskKey`, `writeScopes[]`, `outputFormat`, `verificationCommands[]`, `referencePaths[]`; returns `jobId`. |
| `instruct` | Idle `jobId`, new `task`; optional updated `scope[]` / `acceptance[]` and brief fields; increments assignment revision in the same worker conversation. Directory and model settings stay fixed. |
| `read` | Exact event `eventId`; returns the untrusted event body and marks it as untrusted. Does not acknowledge or consume the event. |
| `respond` | Exact decision `eventId` and `answer`; routed to its originating worker/revision. Native RPC confirmation answers are the strings `"true"` or `"false"`; selections must match an offered option. |
| `ack` | Exact delivered `ids[]`; acknowledges this parent consumer's batch, not task success. |
| `status` | Job/task/path previews, per-job token/turn/elapsed usage, shared tasks with readiness and advisory write-scope overlap warnings, up to 50 current-revision unanswered decision previews, pending count, stalled flag. Full data remains in SQLite. |
| `retry` | Explicitly clears notification suppression and resets retry counters for unleased pending reports. Inspect prior actions first. |
| `steer` | Sends a steering message to a working `jobId` without changing its assignment revision; delivered at Pi's safe steering boundary. |
| `interrupt` | Aborts the current run on a controlled `jobId` while keeping the worker process alive for later `instruct`. |
| `wait` | Waits up to 30 seconds (default 10) for a specific `jobId` state, stage, revision, or event change; returns timeout/status only, never a report body. Use only when blocked on a known worker. |
| `cancel` | Stops one controlled `jobId`; no guessed process IDs, rollback, or workspace deletion. |

Both parent and workers can use the `board_task` tool for a durable shared task DAG: `list`, `get`, `create`, `claim`, `complete`, `release`, `reopen`, and `delete`. Tasks store subject/details, status, owner job ID, `blockedBy` dependencies, advisory `writeScopes`, and revision CAS. Pending/in-progress tasks and active jobs report advisory scope overlap warnings; warnings never block work. Parent can assign `ownerId`; workers can claim/complete/release only as themselves. Normal completion, review, and human approval remain the parent's responsibility. Human shortcuts: `/board agents`, `/board status`.

A logical task defaults to the hash of its normalized assignment. Repeated delegation of that same assignment returns its existing handle even under a fresh tool-call ID. Use a distinct explicit `taskKey` only for an intentionally separate execution; reusing a key for different assignment data is rejected. An existing interrupted/cancelled task is not silently relaunched. New logical attempts need an explicitly distinct key.

## Worker interface and normal Pi behavior

Workers get `board_post({kind, summary, details?, artifacts?, outcome?, diagnostic?, verification?, eventId?})`, with kinds `progress`, `needs_decision`, `result`, `failed`. `verification` entries supply `{criterion, status: passed|failed|not_run, command?, evidence?, artifact?}`; `outcome` is `completed|partial|failed|aborted|max-tokens|refusal`. Workers also get `board_task` with the same shared task operations as the parent, with ownership bound to the worker capability. Identity and recipient come from the worker capability, not model parameters. Worker credentials cannot consume the parent inbox, reply to another worker, or invoke managed delegation. Duplicate report IDs reconcile identical reports and reject changed content.

Workers retain normal Pi settings, model/auth resources, tools, skills, built-in/configured extensions, native MCP, project instructions, custom `SYSTEM.md`, and normal `APPEND_SYSTEM.md` discovery. The `subagent` skill alone is filtered from the worker resource loader and prompt. Role/reporting instructions are appended persistently, and each run refreshes its current assignment in the system prompt. Native extension UI decisions are forwarded to the parent, never auto-approved. Native project-trust policy is respected; an untrusted project must be trusted explicitly before delegation unless existing Pi policy already grants trust.

Worker `enabledModels` configuration is resolved through the installed public `resolveModelScopeWithDiagnostics` SDK API, preserving the resolved session scope. Scope warnings retain only known diagnostic codes, not raw patterns or messages.

Bootstrap failures emit one `startup_failed` event, with a bounded, allowlisted phase, error type, safe error code when available, and a private stderr path; the job stage remains `startup_failed` after process exit and no duplicate `exited` event is emitted for that same failure. Prompt/command rejection remains `rpc_error`. Private startup stderr includes phase/type/code and a fixed safe reason where known; raw exception messages/stacks and arbitrary configuration values are deliberately not logged. An accepted delegation handle does not mean RPC startup or task execution succeeded.

Workers ask asynchronously: post a decision request, then finish the turn or continue independent approved work. The parent response resumes/steers them over RPC. Prompt acceptance and `agent_settled` are not proof of successful work.

**Not a sandbox:** normal shell/filesystem access remains. The managed coordinator rejects worker delegation and peer addressing, but cannot prevent independent agent spawning, credential-file access, or arbitrary networking through unrestricted shell. Role instructions prohibit agent spawning. Scope declarations do not lock files; shared-directory whole-file writes can lose updates. Arrange separate workspaces or explicit handoffs separately; this extension never runs Rift or creates/deletes workspaces. Messages join the normal model context; do not post secrets or raw sensitive output.

## Persistence and lifecycle

State lives under `getAgentDir()/boards/<parent-session-id>/`:

- `config.json`, `endpoint.json`: private ownership/capability and connection metadata.
- `board.sqlite` and SQLite WAL files: assignments, durable reports, shared tasks, per-job usage, command identities, acknowledgements, answers.
- `workers/<jobId>/worker.json`, `instructions.md`, `sessions/*.jsonl`, `stderr.log`: private worker bootstrap, role instructions, normal Pi transcripts and bounded diagnostics.
- `service.log`: coordinator startup diagnostics.

Parent reload/exit disconnects its subscription, not the workers. Session binding entries restore ownership and live delivery on resume/reload; a dropped subscription reconnects automatically without a manual command. Other sessions and forks do not automatically inherit it. A coordinator crash loses RPC control; restart retains reports, clears abandoned inbox leases, and marks prior workers interrupted. It does not reattach guessed PIDs or replay tasks. Inspect actual artifacts before deciding on a new attempt. Cancelling cannot undo completed edits or other side effects.

Defaults in `protocol.ts`: three reports per batch, three delivery attempts, 240-character notification summary preview, 60 reports per worker/minute, 1,000 coordinator requests/minute, 64 KiB command bodies and worker stderr, 512 KiB client responses, 16 MiB buffered worker RPC output. There is no cumulative job limit, no live-worker concurrency cap, and no event/command retention cap; workers remain controlled until cancelled or exited. A coordinator with no live workers exits after five minutes without a parent consumer. These are bounds, not automatic retries or scheduling guarantees; no automatic pruning is performed.

## Updating an existing installation

### Legacy task-key schema repair

Opening a board now validates its schema and atomically upgrades the pre-task-key `jobs` table. The migration and schema-version stamp share one SQLite transaction; failed/interrupted copies do not publish a partial table. Job IDs, original row order, capability hashes, raw assignment data, revisions/states, and all reports/answers/leases/commands remain unchanged by migration. Normal coordinator restart recovery may subsequently release abandoned leases/mark lost workers interrupted, as before; it never relaunches historical work.

Logical keys use the stored assignment parsed and serialized through the existing SHA-256 convention. For identical legacy definitions, the newest original row owns the canonical key; older duplicates retain their records under distinct `legacy_<SHA-256-of-job-ID>` keys. Original pre-revision instructions are not reconstructed. Current task-key databases keep their existing keys. Named-column insertion works regardless of physical column order. Unsupported/future schemas, excessive legacy row/assignment sizes, custom jobs indexes/triggers, or foreign-key dependents refuse safely rather than dropping history. Concurrent journal-mode negotiation has a small bounded retry before any data writes; HTTP/task operations are not automatically retried.

A running coordinator does not hot-load this repair. In the **affected parent session**, inspect/finish/cancel any needed workers, then restart Pi and resume that same parent in a new process. Its restored binding opens the same database and applies migration. Do not delete/reset the board or create a new parent merely to bypass the error. No live coordinator or user database is restarted/migrated by the tests.

SQLite request failures now return sanitized schema/storage/recovery guidance and write only fixed diagnostic text plus numeric SQLite codes to `service.log`, capped at the existing 64 KiB diagnostic budget. If logging fails or is full, the response explicitly says so instead of claiming a diagnostic was saved. Request bodies, task text, capabilities and raw SQLite exception messages are not logged.


The bootstrap fix applies to newly launched workers. A coordinator already running in memory does not hot-load the improved startup-failure classification; loading that reporting change requires an explicit coordinator restart. Do not restart a board with needed live workers merely to refresh diagnostics. Existing failed jobs and reports are not rewritten, and no application worker is automatically retried. An intentional new attempt needs a distinct task key as described above.

## Typecheck

The coordinator, worker, store, protocol, client, types, and migration fixture are strict-checked with the TypeScript install already present in `web-tools`:

```sh
agent/extensions/web-tools/node_modules/.bin/tsc -p agent/extensions/message-board/tsconfig.json
```

This does not install dependencies. Test files run under Node's type stripping and are not included in the strict gate.

## Compatibility and verification

Previously tested with Pi **1.4.0**, Node **26.11.1**; worker bootstrap integration was retested on Pi **1.10.0** with Node **26.15.0**. Worker bootstrapping deliberately uses installed Pi internals to retain its normal built-in extensions and RPC runtime; rerun integration tests when upgrading Pi. No new dependencies are installed.

```sh
node --test agent/extensions/message-board/*.test.ts agent/extensions/god/tests.test.ts
```

Tests use disposable agent directories, project trust, local model/MCP HTTP fixtures, and real Pi RPC processes. They exercise startup with omitted, empty, nonempty, and unmatched `enabledModels`, actual session scope preservation, sanitized scope warnings, bootstrap failure classification and private-cause redaction, notification-ledger suppression across release/reload/restart and explicit retry, normal capability/prompt inheritance, parent-only skill exclusion, upward-only identities, duplicate launches, asynchronous decisions, automatic parent wakeups/acknowledgements, lazy initialization without model calls, reload restoring live delivery with a retained worker and revised assignment, coordinator crash recovery, native confirmation routing, cancellation, FIFO/retry bounds, configuration privacy, bounded status output, a 32-agent constant-height rail, six-row scrolling/resizing, native main/fullscreen widget/dialog focus, unknown legacy metadata, and passive roster inspection. Failed fixtures are retained for inspection; successful fixtures are removed. They do not use live model providers or existing user sessions. Model adherence to scope, verification discipline, notification policy, and the no-spawning prompt is not established by a scripted fixture.
