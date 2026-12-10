# VM-1066 — Single-master inventory

Research for VM-1066 (Postgres as a second database; several masters behind a load balancer; later HA failover).
This is an evidence inventory of everything in the master (and the node and web sides that talk to it) that assumes
**one master process**, as of `develop` @ `6e156013` (2026-12-10). No code was changed.

Fix categories: **A** leader-only singleton (Postgres advisory lock or lease) · **B** shared event bus (Postgres
LISTEN/NOTIFY, Redis, NATS) · **C** shared file storage (shared volume or S3-compatible store) · **D** connection
ownership with sticky routing / cross-master forwarding · **E** move in-memory state into the DB · **F** nothing needed.
Effort: **S** < half a run · **M** about one run · **L** several runs.

## Headline

- **Single-master is designed in, not accidental.** `MasterLock` (`packages/master/src/lock.ts:54`) holds two lock files
  (`<data>/master.lock`, `<db>.lock`, `packages/master/src/server.ts:212`). Its comment names the reason: "two outbox
  dispatchers, two node registries". SPEC §17.27 (`docs/SPEC.md:4511`) and DECISIONS task 179 (`docs/DECISIONS.md:645`)
  make it the contract. Several DECISIONS entries rely on "one master process" for correctness: idempotency
  (`docs/DECISIONS.md:350`), optimistic concurrency (`:339`), jobs (`:408`) and the event replay (`:301`).
- **About 60 `onReady` hooks in `packages/master/src/app.ts` start once per process.** They start about 35 periodic
  loops (scheduler, gc, backups, polling, sweeps, samplers) and about 12 "the previous process is dead" startup
  recoveries. With N masters every loop runs N times. Worse, every recovery treats the other live masters' work as
  orphaned: for example, a starting master ends every `queued` run as `lost` (`app.ts:2723`).
- **The event bus is in-process.** `EventBus` (`packages/master/src/events/bus.ts:93`) delivers to a `Set` of
  listeners. **47 subscribers** react to events; only **2** of them read the durable outbox with a cursor (pipeline
  triggers and automations, `app.ts:4676`, `app.ts:4994`). On another master the other 45 simply do not see an event.
  Fanning out naively would fire side effects (push, runbooks, merges, retrospectives…) N times.
- **Node connections live in one process's memory** (`NodeService.connections`, `packages/master/src/nodes/service.ts:388`).
  Through them run: 39 request/response calls to nodes (start/stop/steer, files, git merge, logs…), the tunnel
  (terminals, previews, browsers, docker logs), placement (`connected` set, `packages/master/src/runs/placement.ts:137`)
  and per-run secrets (`packages/master/src/runs/dispatch.ts:212`). Active-active needs node ownership plus forwarding.
  This is the largest piece.
- **The data dir holds state that must be shared:** built-in git repos plus `git/tokens.json`, artifacts, transcripts,
  the built-in registry, the TLS CA and server key, `master.key`, the registry token key and native bundles. A shared
  volume (C) is enough for failover. S3 is only worth it for active-active scale.
- **Correctness relies on synchronous SQLite in one process.** Version checks happen in JS before the write
  (`packages/master/src/errors.ts:31`, 31 files). Replay and subscribe happen "in one synchronous step"
  (`packages/master/src/events/ws.ts:163`). Event `seq` is an autoincrement, so with concurrent writers commit order is
  not seq order (`packages/master/src/db/schema.ts:792`). With concurrent Postgres writers the outbox cursors
  (`packages/master/src/events/outbox.ts:139`) and UI resume (`since_seq`) can skip events. This already matters for one
  master on an async Postgres pool.
- **Nodes already behave like failover clients.** They use one master URL, pin the CA, reconnect with 1–30 s backoff
  (`packages/node/src/agent.ts:540`) and replay their transcript spool after reconnecting. Behind an L4
  (TLS-passthrough) load balancer they need no change, provided every master serves the **same** CA and server
  certificate.
- **(c) active/passive is far cheaper than (b) active-active.** The standby can block where the file lock blocks
  today, before `buildApp`, and then run the normal startup, so every "once per process" assumption still holds.
  Estimate: about 4–6 runs on top of Postgres support for (c), versus about 22–30 runs for (b).

## 1. Process startup and the master lock

| What | Where | Holds / does | Breaks with N masters on one Postgres | Fix | Effort |
|---|---|---|---|---|---|
| Single-master lock | `packages/master/src/lock.ts:54`, `server.ts:54`, `server.ts:212` | `master.lock` + `<db>.lock` with pid/host and a 10 s mtime heartbeat; a second master waits 35 s, then exits 2 (`main.ts:40`) | A Postgres URL has no `<db>.lock`, so nothing stops two masters. With a shared data dir the second master refuses to start, which is good for (c) and blocks (b) | A: `pg_advisory_lock` on a dedicated connection; a standby blocks here; losing the connection makes the process exit (fencing) | S–M |
| Migrations at start | `server.ts:61`, `server.ts:75` (`applyDataMigrations`) | Applies drizzle and data migrations; takes a SQLite `VACUUM INTO` backup first (`server.ts:65`) | Two masters migrate at once. A rolling upgrade has old code running on a new schema | A (migrate under the lock); policy: all masters on one version | M |
| Queued runs ended at start (VM-1277) | `app.ts:2718`–`2730` | "Every queued run in the database now is such a run": ends them `lost` | A second master starting kills runs another master just created | A (only on takeover) | S |
| Jobs recovered at start | `packages/master/src/jobs/service.ts:319`–`338` | Every `running` master job is requeued or failed as "interrupted by a master restart" | Steals jobs running on another live master (no owner column) | A, or E (owner + lease per job) | S (A) / M (E) |
| Other startup recoveries | `app.ts:4669` (`pipelineRuns.recover()`), `app.ts:3366` (`failInterruptedLogins`), `app.ts:5805`/`5810` (chat cards `sweepLogins`/`sweepProgress`), `app.ts:5607` (`provisionSessions.restore()`), `app.ts:2032` (`resyncWindows`), `app.ts:3325` (idempotency purge), `app.ts:3369` (`cleanAccountOrder`), `app.ts:3745` (`repairProviderAccess`), `app.ts:884` (`whatsNew.record`), `app.ts:923` (`updateDigest.foldLegacy`) | One-shot repairs that assume nothing else is running | They fail or repeat work another master is doing (logins, pipeline steps, chat cards) | A (run on leader acquisition) | S each |
| Startup git check, local node | `server.ts:152`, `server.ts:160`–`193` | Provider check log; the in-process node (§9) | — | F | — |

## 2. Periodic loops and timers (each runs once per process today)

All are started from `onReady` hooks in `packages/master/src/app.ts`. With N masters each runs N times. Most are
idempotent DB sweeps; that wastes work but is mostly harmless. Rows marked **!** have side effects that double
(provider API calls, notifications, node commands, runs started).

| Loop | Where (start / impl) | Interval | With N masters | Fix | Effort |
|---|---|---|---|---|---|
| **!** Scheduler (starts runs) | `app.ts:3200`; `packages/master/src/scheduler/service.ts:211` | 15 s + on events | Two passes race on `max_parallel_runs` and one-run-per-project; in-memory `waits`/`stuckSince` (`scheduler/service.ts:187`–`197`) double the inbox reports | A | S |
| Node sweep (unreachable, lost runs, drains) | `app.ts:3576`; `nodes/service.ts:3019`, `:2966`, `:3003` | 10 s | Reads `connected()` from local memory, so a non-owner master treats another master's node as silent (`nodes/service.ts:842`) | A + D (DB ownership) | M |
| **!** Job workers ×3 (main, pipeline, node update) | `app.ts:1724`, `app.ts:1728`, `app.ts:4667`; `jobs/service.ts:319` | timer at next wake-up | The claim is DB-atomic (`jobs/service.ts:423`, CAS in `packages/master/src/db/repositories/jobs.ts:173`), but concurrency is per process and start-up steals jobs (§1) | A (simplest) or E | S / M |
| Daily gc, scheduled backups | `app.ts:1680`–`1688`, `app.ts:1713`–`1721` | 1 h first, then daily / hourly | Enqueues are deduplicated with `reuseActive`; still N timers | A | S |
| **!** Vulnerability scan queue | `app.ts:1843`–`1852` | hourly | Duplicate enqueue attempts (deduplicated by job key) | A | S |
| **!** Integration health, external secret refresh | `app.ts:1175`–`1185` | 60 s / 15 s | N× provider and vault API calls | A | S |
| **!** CI workflow runs poll | `app.ts:1199`; `git/ci-workflow-runs.ts:182` | interval | N× GitHub API rate budget | A | S |
| **!** Per-run MCP token sweep | `app.ts:1251` | 10 min | Duplicate revocations | A | S |
| **!** Provider sync (PRs, issues) | `app.ts:1282`; `git/provider-sync.ts:165` | 30 s tick, `git.poll_minutes` | N× provider calls, racing task imports | A | S |
| **!** Integration poller (cloud git) | `app.ts:1317`; `integrations/git-poll.ts:374` (ETag state at `:359`) | 15 s | N× rate-limited API; ETags split | A | S |
| **!** Remote poller (generic remotes, ls-remote) | `app.ts:3527`; `git/poll.ts:67` (heads at `:57`) | 30 s | Duplicate `repo.pushed` events | A | S |
| TLS cert re-issue check | `app.ts:1326` | daily | Each master issues its own server cert into a shared `tls/` dir | A (issue) + every master reloads | S |
| Outbox dispatcher | `app.ts:1503`; `events/outbox.ts:63` | on commit | Two dispatchers race on one cursor row: double handling (the SPEC names this) | A | S |
| Master and account samplers, DB stats | `app.ts:1614`, `:1655`, `:1659`; `nodes/master-history.ts:67`, `accounts/history.ts:58` | 15 s / 1 min | Master samples have no instance column (`db/schema.ts:1216`); DB stats read the SQLite file and WAL | E (instance id) / A (DB stats); Postgres variant | S |
| Danger-mode expiry | `app.ts:1998` | interval | Idempotent DB write | A | S |
| Inbox auto-resolve and stale sweep | `app.ts:2016`; `inbox/service.ts:193`–`201` | interval | Racing resolves (duplicate events) | A | S |
| Doctor self-test, health watch | `app.ts:3292`, `app.ts:3320`; `doctor/service.ts:261` (report in `<data>/doctor.json`, `doctor/service.ts:62`) | daily / interval | Inbox items raised twice; checks are per host | A (+ per-master checks) | S |
| Task reconcile and review watchdog | `app.ts:3350` | 10 min | In-progress tasks of another master's just-started run could be reset | A | S |
| **!** Docker prune schedule, tool updates, node auto-update | `app.ts:3404`, `app.ts:3500`, `app.ts:5313` | 5 min / interval / 60 s | Duplicate node commands and updates | A | S |
| Orphan tracker | `app.ts:3573`; `nodes/orphans.ts:78` (state `:62`) | interval | Per-connection node calls | A + D | S |
| Project trash, workshop sleep, session wake-ups | `app.ts:3643`, `:3663`, `:3695` | sweep | **!** Wake-ups resume sessions twice; sleep stops runs | A | S |
| Pause-point drain check | `app.ts:4004` | 30 s | Duplicate project actions | A | S |
| Confirmation expiry | `app.ts:4171` | 60 s | Racing expiries | A | S |
| Follow-ups, failure diagnoses | `app.ts:4262`, `app.ts:4286`; `tasks/followups.ts:77` | 5 min / events | **!** Controller messages sent twice | A | S |
| Pipeline jobs, recover, triggers (schedule/window tick) | `app.ts:4667`–`4671`; `pipelines/triggers.ts:238` | tick | **!** Deploys twice | A | S |
| **!** Telegram long poll, Slack Socket Mode | `app.ts:4891`–`4893`; `push/telegram.ts:237` (`getUpdates`), `push/slack.ts:34` | long poll / socket | Telegram answers 409 to a second poller; Slack splits button presses between sockets | A | S |
| Morning digest and push tick | `app.ts:4894` | 60 s | **!** Digests sent twice | A | S |
| **!** Schedules (owner cron schedules, runbooks) | `app.ts:4923`–`4926` | `SCHEDULE_TICK_MS` | Scheduled actions fire twice | A | S |
| Config-as-code sync | `app.ts:4990`; `projects/config-sync.ts:807` (timers `:224`) | 60 s | Duplicate commits and PRs | A | S |
| Registry cleanup, node image prebuild | `app.ts:5106`, `app.ts:5209`–`5212` | 5 min / interval | Dedup by job, but two prebuild passes | A | S |
| Test-machine reaper | `app.ts:5423`; `runs/test-machines.ts:582` | interval | Per connected node | A + D | S |
| Terminal sweeper | `app.ts:5698`; `terminals/service.ts:113` | 30 s | Asks local nodes only | D (each master asks its own nodes) | S |
| Chat request follow-ups | `app.ts:5813`; `runs/chat-requests.ts:910` (`dueTimers` `:154`) | 30 s + timers | **!** Follow-ups fire twice | A | S |
| Controller queue delivery | `app.ts:2988`; `runs/service.ts:2212` | timer | **!** Messages sent twice | A | S |
| **!** Master release check | `app.ts:859`; `updates/release-check.ts:554`; state in `<data>/update-check.json` (`server.ts:140`) | interval | N× GHCR/GitHub calls; with `auto_apply` the master update starts twice (`app.ts:841`) | A | S |
| Graceful-close reaper, WS pings, lock heartbeat | `app.ts:730`, `events/ws.ts:180`, `lock.ts:105` | — | Per process by nature | F | — |

## 3. Jobs

| What | Where | Today | Breaks | Fix | Effort |
|---|---|---|---|---|---|
| Claim | `packages/master/src/jobs/service.ts:420`–`437`; `packages/master/src/db/repositories/jobs.ts:173` | `UPDATE … WHERE id AND status IN ('queued')` returning the row | Safe on Postgres (row lock plus a re-checked WHERE) | F | — |
| Wake-up | `jobs/service.ts:208` (`schedule()` after `enqueue`), `:381`–`410` | Timer armed only by local enqueues or a backoff | A job enqueued on master B (`POST /jobs`, backup now) is never seen by the worker on master A when A has no timer armed | B (NOTIFY `jobs`) or a 5–10 s poll | S |
| Concurrency | `jobs/service.ts:105`, `:355` | Per-process limit (1 on the Pi, `pipelines.max_parallel`) | N× the limit | A (one worker), or count in SQL | S / M |
| Cancel a running job | `jobs/service.ts:246`–`270` | Aborts the `AbortController` in `active` (`:95`) | On another master it only marks the row cancelled; the runner keeps going | B (cancel signal) or A + forwarding | S |
| Crash recovery | `jobs/service.ts:319` | Requeues all `running` rows | See §1 | A, or E (`owner`, `lease_until`) | S / M |

## 4. Events, outbox and the UI WebSocket

| What | Where | Today | Breaks with N masters | Fix | Effort |
|---|---|---|---|---|---|
| Event bus | `events/bus.ts:93`, `:182`, `:192` | In-process listener `Set`; durable events are appended to `events` (outbox) inside the caller's transaction; delivery after the outermost commit (`:160`) | An event published on A never reaches B's listeners (UI sockets, the 45 non-outbox subscribers) | B | M |
| Cached `lastSeq` | `events/bus.ts:97`, `:115` | Seq of the newest row, cached in the process | Ephemeral events carry a stale seq; outbox `lag()` is wrong | E (read from the DB, or carried on the bus) | S |
| Seq order vs commit order | `db/schema.ts:792` (autoincrement); `events/outbox.ts:139`–`166`; `events/bus.ts:202` | SQLite serialises writers, so seq order equals commit order | Postgres sequences hand out seqs before commit: a reader sees 105 before 104 commits. Cursors and `since_seq` move past 104 and lose it. **Also with one master on an async pool** | Gap-aware cursor ("safe seq" = below the oldest in-flight transaction), or one serialised event writer | M |
| Outbox consumers | `app.ts:1485` (dispatcher), `app.ts:4676` (pipelines), `app.ts:4994` (automations); `drizzle/0004_outbox_cursors.sql` | Durable cursor per consumer in `outbox_cursors` | Two dispatchers share one cursor (double handling) | A — and they are the right home for the 45 side-effect subscribers (below) | S |
| In-process subscribers (45) | `app.ts:862`, `871`, `1116`, `1258`, `1285`, `1499`, `1526`, `1772`, `1804`, `1937`, `2076`, `2489`, `2599`, `2609`, `2734`, `2842`, `2849`, `3197`, `3223`, `3298`, `3489`, `3732`, `4014`, `4062`, `4092`, `4112`, `4153`, `4242`, `4382`, `4677`, `4874`, `4906`, `4912`, `4932`, `4987`, `5418`, `5610`, `5637`, `5706`, `5807`; `push/telegram.ts:87`, `runs/diagnoses.ts:94`, `runs/service.ts:412`, `runs/service.ts:2187`, `tasks/followups.ts:68` | React synchronously to the local process's events: inbox answers (merges, live answers, confirmations, placement fixes, pipeline approvals), `run.ended` (runbooks, MCP tokens, test machines, terminals), web push, retrospectives, budgets, health items, config sync | Events from other masters are missed. If every master receives every event, side effects run N times | Split them: **side effects** become leader-only outbox consumers (A plus outbox); **views/caches** listen on every master (B) | L |
| UI stream `/api/v1/events` | `events/ws.ts:138`–`192`; client `packages/web/src/lib/events.tsx:67` | Per socket: replay `since_seq`, then subscribe "in one synchronous step" (`ws.ts:163`); slow consumers are closed and resume | A UI socket on B misses events published on A. The synchronous replay-then-subscribe has no equivalent with an async driver | B (follower tails `events` by seq plus NOTIFY) and the gap-aware seq | M |
| Ephemeral high-volume events | `events/bus.ts:15` (`run.event`, `run.log`, `node.heartbeat`); published at `nodes/service.ts:2950` (heartbeat) and from transcript ingest (`nodes/service.ts:2620`) | Not stored; live only | A run transcript live view on B gets nothing: the run's node is connected to A | B with a payload channel (Redis/NATS), or D (B subscribes at the owner master) | M |

## 5. Node channel, runs, terminals, previews

| What | Where | Holds | Breaks | Fix | Effort |
|---|---|---|---|---|---|
| Node connections | `nodes/service.ts:388` (`connections`), `:2479` (`attach`, replaces a previous socket), `api/nodes.ts:456` (`/nodes/ws`) | Socket, protocol, pending requests, tunnel per node | A node is connected to one master, so the others cannot reach it. A half-dead old socket on A and a new one on B are both "connected" | D: a DB row `node_id → master_id, epoch`; the old owner drops on epoch change | M |
| Master→node requests | `nodes/service.ts:2067` (`request`); 39 call sites (`startRun` `:1434`, `stopRun` `:1507`, `runInput` `:1556`, `files` `:1652`, `gitMerge` `:1674`, `runPush` `:1603`, …) and 18 direct sends | Promise per request id in `conn.pending` | An API call on B for a node owned by A gets 409 `node_unavailable` | D: forward to the owner (internal HTTP), or route node-bound work to the leader | L |
| Placement | `runs/placement.ts:51`, `:137`; `nodes/service.ts:2062` (`connectedNodeIds`) | `connected` set from local memory | B places runs only on nodes connected to B | E (connected = DB ownership row with a fresh heartbeat) | S |
| Per-node memory | `nodes/service.ts:393`–`399` (`seenAt`, `mismatches`, `offers`, `buildHolds`, `inventories`), `:1042`, `:1864` | Hello time, protocol mismatch, update offers, inventory | Missing on non-owners (node page, update job waiting for an offer) | D (ask the owner) / E (inventory) | S–M |
| Run dispatch state | `runs/dispatch.ts:201`–`222` (`gitEnv`, `gitPrincipal`, `ownSecrets`, `dangerPlans`, `gitQueue`) | Git credentials and secrets per active run, "memory only" | The node's `requestSecrets` after a reconnect to B finds nothing; revocation at run end happens where the run ended | E (encrypted in the DB) or D (dispatch on the owner) | M |
| Run session state | `runs/service.ts:371`–`402` (`queuedInput`, `busy`, `resumedWith`, `inputHistory`, `turnInputs`, `lastPush`, `gitStatusAsked`) | Held messages and turn tracking for interactive sessions | Messages held on A are invisible on B; turn tracking needs `run.event`s from the owner | E (queued input in the DB) + D | M |
| Usage live counters, memory window, salvage | `usage/service.ts:160`; `runs/memory-window.ts:20`; `runs/salvage.ts:64` | Per-run counters from run events | Built on the owner only; reset on a node move (same as a restart today) | D | S |
| Transcript ingest | `nodes/service.ts:2620`; `transcripts/store.ts:65`–`67` (file per run, last-seq cache); `transcripts/service.ts:90` (activity cache, used for wake-ups `app.ts:3674`) | JSONL per run under `<data>/transcripts`; `run.ack` back to the node | After a node moves to B, A's caches are stale and B reads a file A may still append to. Wake-ups on the leader see a stale activity | C + D (only the owner appends; invalidate caches on ownership change) | M |
| Terminals | `terminals/service.ts:102`–`103` (`where`, `workspaces`), `:134` (rebuild from events), `:618` (tunnel); route `api/terminals.ts:94` | Terminal id → node; the attach WebSocket is piped over the node tunnel | Attaching on B to a terminal whose node is on A fails | D (forward the WS to the owner); state is already recoverable from events | M |
| Previews | `api/preview.ts:117`–`119` (`PreviewSessions` tokens/sessions in memory), `:262`, `:333` (tunnel) | Single-use tokens (60 s) and preview sessions (12 h) | A token minted on A is unknown on B; the tunnel is on the owner | E (tokens) + D | S + M |
| Browsers (CDP), docker logs | `browsers/service.ts:29`; `api/browsers.ts:45`; `nodes/docker-actions.ts:117` | Session → node; tunnel streams | As for terminals | D | S |
| Provisioning probes | `nodes/probes.ts:69`–`71`; `api/provision.ts:188` (`/probes/ws`) | Probe sockets and sessions | Same ownership problem as nodes | D | S |
| Lost-node detection | `nodes/service.ts:3003` (`sweepLost`), `NODE_LOST_AFTER_MS` 10 min (`packages/shared/src/schemas/node-protocol.ts:53`) | DB heartbeat plus local `connected()` | Fine if leader-only and `connected` comes from the DB | A + E | S |
| Watchdog settings push | `app.ts:4868`–`4877`; `nodes/service.ts:3043` | Sends settings to locally connected nodes | Each master must push to its own nodes on `config.changed` | B (event to every master) | S |

## 6. Git, registry and files on the master's disk

| Store | Where | Path / size | Breaks | Fix | Effort |
|---|---|---|---|---|---|
| Built-in git repos | `git/builtin.ts:1`–`15`, `:145`; HTTP at `app.ts:1355` | `<data>/git/repos/<name>.git`; grows with every project (typically 10 MB – GBs) | B cannot serve A's repos; merges and seeding run "as the master" in the bare repo | C (shared POSIX volume; git's ref locks work, NFS needs care). S3 is not an option for bare repos | S (volume) |
| Built-in git tokens | `git/builtin.ts:139` (`tokensCache`), `:553`–`570`; `tokens.json` | `<data>/git/tokens.json`, small | Cached per process: a token issued on A is unknown on B until restart; concurrent rewrites lose tokens | E (table) | S |
| Built-in git write queue | `git/builtin.ts:140` (`queue`) | In-process serialisation of repo writes | Two masters write one bare repo at once | A (writes via the leader), or rely on git locks | S |
| Git read/push proxy grants | `git/read-proxy.ts:128` (`grants`), `:137` (`issue`), `:156` (`issueNode`); issued at `runs/dispatch.ts:1065` | `vgr_`/`vgn_` tokens per run, in memory | A run's clone or push through B gets 401. Already lost on a master restart today | E (hashed grants table) | S |
| Git proxy limiter, SSH bridge | `git/proxy-limiter.ts:67`; `app.ts:1471` (`<data>/ssh-bridge`, per-request key files) | Per-process concurrency; temp files | Limit is per master | F | — |
| Mirror, merge-scan and vuln caches | `app.ts:1862` (`mirror-cache`), `:2806` (`merge-scan-cache`), `:1815`–`1816` (`vuln-scan-cache`, `trivy-cache`), `:3521` (`ssh-poll`), `:1869` (`ssh-mirror`), `:2761` (`ssh-merge`) | Caches that can be rebuilt | Per-master duplicates only | F (local) | — |
| Built-in registry | `registry/builtin/store.ts:1`–`15`; `app.ts:1361` | `<data>/registry` blobs, manifests, `uploads/<uuid>`; GBs (node and run images) | Chunked uploads span requests (`uploads/`), and blobs written on A are missing on B | C (shared volume; S3 possible since content-addressed) | S / M |
| Registry token key | `registry/builtin/auth.ts:47`–`62` | `<data>/registry/token.key`, created on first use | Each master mints its own key: tokens fail across masters | C (shared dir) or E (key in the vault) | S |
| Artifacts | `artifacts/local-store.ts`; `app.ts:1512` | `<data>/artifacts`, up to 100 MiB each (`packages/shared/src/schemas/artifact.ts:37`), gc'd | Uploads on A are invisible on B | C (volume, or an S3 `artifacts` extension: the registry slot exists at `app.ts:1511`) | S / M |
| Transcripts | `server.ts:107`; `transcripts/store.ts:65` | `<data>/transcripts/<run>.jsonl[.gz]`, MBs per run, retention by gc | See §5 | C + D | — |
| Native bundles, nixpkgs index | `env.ts:197`–`199` (`<data>/bundles`); `app.ts:1508` (`<data>/nixpkgs`) | Release bundles (tens of MB); search index (rebuildable) | Bundles must be on every master that serves `self-update` | C / F | S |
| Backups, DB maintenance copies | `backups/service.ts:39`; `app.ts:1530`–`1557`; `backups/snapshot.ts:310` (parts: `master.key`, `tls`, `git`, `artifacts`, `transcripts`) | `<data>/backups`; uses SQLite's online backup and `VACUUM INTO` | Must run once; the Postgres path needs `pg_dump` and the shared file parts | A + Postgres variant | M |
| Master log ring | `server.ts:43`; `observability/master-log.ts:39` | Recent log lines in memory for `GET /system/logs` | Shows one master only | F (label per master), or aggregate | S |

## 7. Keys, secrets and TLS

| What | Where | Holds | Breaks | Fix | Effort |
|---|---|---|---|---|---|
| Vault master key | `server.ts:48`–`52`; `secrets/key.ts:43`, `:82` (generated in `<data>/master.key`) | AES-256 key | A second master with its own generated key cannot decrypt anything | Give every master the same key (`VIBEM_MASTER_KEY_FILE` docker secret, or a shared dir). Refuse to generate a key when the DB already holds secrets | S |
| Redactor's known secrets | `secrets/vault.ts:40` (`registered`), `server.ts:101` (`loadRedactions` at start) | Plain values the logs and events must redact | A secret created on A is not redacted on B until B restarts: **a leak risk** | B (`secret.*` event, then reload on every master) | S |
| External secret cache | `secrets/external.ts:72`–`73` | TTL cache of vault reads | Per master; within TTL | F | — |
| Node TLS CA and server cert | `server.ts:110`–`117`; `tls/node-tls.ts:146`–`178` (`ca.key`, `ca.crt`, `server.key`, `server.crt` in `<data>/tls`); `tls/polyglot.ts:43` (TLS and HTTP on one port) | Nodes pin the CA fingerprint at join | A master with another CA breaks every pin (`ca_mismatch`). Server certs must name the LB address | C (shared `tls/`, issued by the leader) and `VIBEM_PUBLIC_HOSTS` including the LB name | S |
| Owner sessions, API tokens, idempotency rows | `auth/service.ts:17` (`repos.sessions`); `auth/tokens.ts:112`; `db/repositories/idempotency.ts:31` | In the DB | — | F | — |
| Idempotency in-flight guard | `api/register.ts:70`, `:407`–`412` | In-memory set: 409 while the same key is running | The same key retried against B runs twice | E (insert a "pending" row first; unique key) | S |

## 8. In-memory caches, limiters and counters

| What | Where | Breaks | Fix | Effort |
|---|---|---|---|---|
| Optimistic concurrency (If-Match) | `errors.ts:31` (`checkVersion` in JS); DECISIONS task 149 (`docs/DECISIONS.md:339`); 31 files | Load → check → write is atomic only because better-sqlite3 is synchronous in one process. N writers (or awaits between check and write) lose updates | E (`UPDATE … WHERE version = $v`, check affected rows) | L |
| Login rate limiter | `auth/rate-limit.ts:20` | N× the attempts allowed (5 per 15 min becomes 5·N) | E (table), or sticky by IP | S |
| Guard counters and buckets | `guards/service.ts:83`–`84` | Per-run rate guards are split across masters | E, or D (count on the run's owner) | M |
| Integration ops per-run rate limit | `integrations/ops.ts:311` | Same | E | S |
| Webhook delivery dedup | `webhooks/git.ts:357` (24 h, 10 000 ids) | A redelivery to B is processed again | E (table with TTL) | S |
| Confirmations (waiters, in-flight, replays) | `confirmations/service.ts:121`–`127` | `GET /confirmations/:id?wait=` on B is not woken by an answer on A; executions may run twice | B (wake on `inbox.answered`) + E (claim the execution) | S |
| Runbook "fired" set | `runbooks/service.ts:82` | Fires once per master | A | S |
| Disk, VRAM, thermal and agent-memory monitors | `nodes/disk.ts:53`–`55`, `nodes/vram.ts:42`, `nodes/thermal.ts:56`, `nodes/agent-memory.ts:37` | Fed by the heartbeats of the owner's nodes; warnings may repeat after a node moves | D (owner only) | S |
| Node auto-updater, update monitor | `nodes/auto-updater.ts:59`–`60`; `nodes/updates.ts:98` | Duplicate update attempts | A | S |
| Provider-sync, poll and integration state | `git/provider-sync.ts:157`–`159`; `git/poll.ts:57`–`58`; `integrations/git-poll.ts:359`–`362` | Duplicate work and ETags (see §2) | A | S |
| Duplicate-task drafts | `tasks/duplicates.ts:103` (module-level `DRAFTS`) | A draft created on A cannot be confirmed on B | E | S |
| Config, guard and allow-all resolution caches | `auth/allow-all.ts:151`; `guards/service.ts:96`; `git/providers.ts:81` | Keyed by the row `version` read from the DB on each use, so they stay coherent | F | — |
| Provider token caches, Jira/Plane lookups, `tools/latest.ts:33`, `db/timing.ts:115`, `observability/metrics.ts:103` | `git/github-app.ts:99`, `integrations/tracker-jira.ts:205`, `integrations/tracker-plane.ts:180` | Per-process caches and metrics | F (metrics get a master label) | — |

## 9. The in-process local node

| What | Where | Today | With N masters | Fix | Effort |
|---|---|---|---|---|---|
| `master+node` | `server.ts:160`–`193`; `nodes/local.ts:1`–`5`, `:117` (`localNodeName` from the host name) | Joins itself over loopback with a fresh token at every start; node data in `<data>/node`, spool `<data>/spool` | Each master is its own node (distinct host names) and owns its loopback connection, which fits D. Node data and spool must **not** be on the shared volume (`VIBEM_NODE_DATA`, `VIBEM_NODE_SPOOL_DIR`) | F + documentation | S |
| Danger mode's default host | `server.ts:192` (`setMasterNode`) | "The master's own node" | Ambiguous with N masters: the leader's node | A | S |

## 10. Node, CLI and web sides

| What | Where | Today | Behind a load balancer | Fix | Effort |
|---|---|---|---|---|---|
| One master URL | `packages/node/src/main.ts:298`, `:549` (`runMasterUrl` = `cfg.master`); `packages/node/src/capabilities.ts:307` (`VIBEM_API` for runs) | Node and run sessions use the URL from join | Point it at the LB (or a VIP/DNS name) | F | — |
| CA pin | `packages/node/src/join.ts:137` (`pinMasterCa`); `packages/node/src/main.ts:136`; `packages/node/src/runs.ts:563` (cert names, cached 10 min, `packages/node/src/master-tls.ts:59`) | The fingerprint is checked at join; the TLS of every connection is checked against the CA | The LB must **pass TLS through** (L4). Every master must serve the same CA and the same server cert, with the LB name in the SANs | C (shared `tls/`) + LB configuration | S |
| Reconnect | `packages/node/src/agent.ts:540` (1 s doubling to 30 s, ±20 %), `:1626`; the spool replays after every reconnect (`agent.ts:212`, `:431` re-sends an unconfirmed `run.exit`) | A master restart already looks like this | Works for failover. A WS is sticky for its lifetime by nature, and the next connect can land on any master | F | — |
| Master-down watchdog | `packages/node/src/main.ts:40`, `:79` | Alerts when the master stays unreachable | Unchanged; failover time must stay below its threshold | F | — |
| Web UI | `packages/web/src/lib/events.tsx:67`; `packages/web/src/lib/update.ts:302` | Reconnects with `since_seq`, re-checks the version after a reconnect | Fine with (c). For (b) it needs §4's cross-master stream; cookie sessions are in the DB, so no stickiness is needed for REST | B | — |
| CLI | `vibem` over REST, `Idempotency-Key` per call (`api/vibem-mcp.ts:93`) | Stateless | Fine, apart from the idempotency in-flight guard (§7) | E | — |

## What multi-master needs

### Leader election (A): the singletons

One Postgres advisory lock (or a lease row with `holder, epoch, expires_at`) decides the leader. It is held on a
dedicated connection; when that connection breaks, the process stops leader work at once (better: exits), so a
partitioned old leader cannot keep acting. Leader-only work:

- **Startup recoveries** (§1): queued runs → lost, the jobs requeue, pipeline `recover`, interrupted logins, chat cards,
  provision sessions, account window resync, idempotency purge, account order, provider-access repair, what's-new
  record, update-digest fold, migrations and data migrations.
- **Loops** (§2): scheduler, node sweep and lost detection, the three job workers, gc and backup timers, vuln-scan
  queue, integration health and secret refresh, CI runs poll, MCP token sweep, provider sync, integration poller,
  remote poller, TLS issue, outbox dispatcher, DB stats, danger expiry, inbox auto-resolve, doctor and health watch,
  task reconcile, prune, tool updates, node auto-update, orphans, trash, workshop sleep, session wake-ups, pause-point
  drains, confirmation expiry, follow-ups, diagnoses, pipeline triggers, Telegram poll and Slack socket, morning
  digest, schedules, config sync, registry cleanup, image prebuild, test-machine reaper, chat follow-ups,
  controller-queue delivery, release check.
- **Side-effect subscribers** (§4): move them to `OutboxDispatcher` consumers (a durable cursor, leader-only).
  Today 2 of 47 subscribers work that way.

`app.ts` mixes the three kinds of work (per process, leader, side effect) in one 6 000-line function. For (c) that does
not matter: the whole process is the leader. For (b) every `onReady` hook has to be classified and made
start/stop-able on leadership change. That refactor is the main cost of A in (b).

### Event bus (B): what must fan out

- **Volume:** 22 WebSocket event types (`packages/shared/src/schemas/event.ts:7`) and about 229 distinct activity
  types are published from the master. Durable events are rows in `events`: a follower can tail them by seq and
  NOTIFY only needs the seq (Postgres NOTIFY payloads are limited to 8 000 bytes). Rate: tens per minute when quiet,
  bursts in merges and imports.
- **Ephemeral events have no row:**
  - `node.heartbeat`: one per node every 10 s (`NODE_HEARTBEAT_INTERVAL_MS`, `packages/shared/src/schemas/node-protocol.ts:46`).
  - `run.event`: one per transcript batch per active run, several per second while an agent streams; batches can
    exceed 8 KB.
  - `run.log`.

  Options: (a) Redis/NATS pub/sub for them; (b) NOTIFY a pointer, with B reading the transcript file (C) since the
  owner wrote it; (c) B subscribes at the owner master for the runs its sockets watch. For a Pi-sized system, (b) or
  (c) avoids a new service.
- **Must reach every master:** UI streams, the redactor's secret set, watchdog and mount settings to the nodes each
  master owns, job cancel, confirmation waiters, transcript and activity cache invalidation, scheduler and job
  wake-ups (for latency only; the 15 s tick covers correctness).
- **Precondition with any Postgres:** seq is not commit order. Outbox cursors and `since_seq` need a gap-aware
  watermark, or event rows need one serialised writer. This is needed even for (c) if the driver uses a pool.

### Connection ownership (D) and cross-master forwarding

- **Nodes:** a `node_connections(node_id, master_id, epoch, since)` row written at `hello`. Placement and `connected()`
  read it, with the DB heartbeat as liveness. A master that sees a newer epoch closes its socket. The 39 request
  types, the run start (with its in-memory secrets), steering and input, terminals, previews, browsers, docker logs
  and probes are either forwarded to the owner over an internal authenticated HTTP/WS hop, or the owner itself does
  the dispatch: the leader enqueues and the owner acts.
- **Simpler alternative for (b):** route `/api/v1/nodes/ws` and `/probes/ws` only to the leader, with a
  leader-only health check as the LB backend for those paths. All node-bound work then lives in one process, and
  followers forward node-bound API calls and tunnel WebSockets (terminal attach, preview hosts, CDP) to the leader.
  The followers then only serve the UI and plain REST, which reduces (b) to "(c) plus stateless read/write
  replicas".
- **UI WebSockets** need no stickiness once B exists. The tunnel streams (terminal attach, preview, CDP) need D:
  they end at the node's owner.

### Shared file storage (C)

| Store | Path | Typical size | Shared volume | Object store |
|---|---|---|---|---|
| Built-in git repos and tokens | `<data>/git/repos`, `<data>/git/tokens.json` | MBs–GBs | required (bare repos) | no |
| Built-in registry | `<data>/registry` (+ `token.key`) | GBs | yes | possible (content-addressed) |
| Artifacts | `<data>/artifacts` | up to 100 MiB each | yes | yes (store interface exists) |
| Transcripts | `<data>/transcripts` | MBs per run | yes | needs an append-friendly design |
| TLS CA and server cert | `<data>/tls` | KBs | yes (or in the vault/DB) | — |
| Vault key | `<data>/master.key` or `VIBEM_MASTER_KEY_FILE` | 32 B | secret/file on each host | — |
| Native bundles | `<data>/bundles` | tens of MB | yes | yes |
| Backups | `<data>/backups` | DB size × 5 + data parts | leader only | yes |
| Caches (mirror, merge-scan, vuln, trivy, nixpkgs, ssh-*) | `<data>/…` | MBs–GBs | not needed (per master) | — |
| Local node data and spool | `<data>/node`, `<data>/spool` | — | **must not** be shared | — |

### What can stay as is (F)

Job claims (CAS update), cookie sessions, API tokens, idempotency rows, config and guard resolution caches (keyed
by version), provider token caches, the SSH bridge and git proxy limiter, rebuildable caches, the WS ping and close
reaper, the node's reconnect, spool replay and CA pin logic, the web client's `since_seq` resume, and the CLI.

## Effort estimate (one task ≈ one agent run of a few hours)

Postgres support itself (an async repository layer replacing better-sqlite3's synchronous transactions, dialect
migrations, `pg_dump` backups, the DB-stats and maintenance variants) is **not** counted below; it is the
precondition for both.

### (c) Active/passive HA failover: about 4–6 tasks

Today's architecture already treats the master as "one process; a restart is normal": nodes reconnect and replay,
the UI resumes, and startup recovers orphans. A standby that blocks before `buildApp` until it holds the lock, then
starts normally, therefore inherits all of that for free. None of §2–§8 needs changing.

1. Postgres leader lock replacing `MasterLock` for Postgres URLs. Session advisory lock on a dedicated connection;
   the standby waits with no wait limit; the process exits when the lock connection drops; `/health` reports
   `standby` (LB/keepalived target); a fencing epoch is logged. **M**
2. Gap-aware event seq (outbox cursors, `since_seq`, `lastSeq`) for an async pool. Needed by Postgres anyway. **M**
3. Shared data dir contract: the shared volume layout; `master.key`, `tls/` and `registry/token.key` identical on both;
   local node data and spool kept off the share; refuse to generate a new vault key or CA when the DB already has
   secrets or nodes; LB names in the server cert SANs. **S–M**
4. Compose/install HA profile: two masters, Postgres, an L4 TLS-passthrough LB (HAProxy/Caddy L4) or a VIP; health
   checks; docs (SPEC §17.27, DECISIONS, rule 8). **M**
5. Failover IT (`scripts/ha-it.sh`): kill the active master mid-run; the standby takes over; the run continues after
   the node reconnects; UI resume; no duplicate jobs or pushes. **M**
6. (Optional) fencing checks on the riskiest writes (job claims, run start) against the lease epoch. **S**

Expected failover time: lock loss detection (TCP keepalive or lease expiry, about 10–30 s) plus startup (seconds)
plus the nodes' reconnect backoff (at most 30 s), so about 30–60 s, in line with what a master upgrade costs today.

### (b) Several active masters behind a load balancer: about 22–30 tasks

Everything in (c), plus:

| Work | Tasks |
|---|---|
| Split `app.ts` startup into per-process / leader / side-effect services with start/stop on leadership change | 3–4 |
| Cross-master event bus (NOTIFY plus tail for durable events; a channel for `run.event`/heartbeats) and the UI stream on followers | 2–3 |
| Move the 45 in-process subscribers into leader outbox consumers or per-master views | 2–3 |
| Jobs across masters: owner and lease columns, NOTIFY wake-up, cross-master cancel | 1–2 |
| Node ownership table, placement from the DB, forwarding of node requests and tunnels (terminals, previews, CDP, logs, probes), or "nodes on the leader" routing | 3–5 |
| Per-run state into the DB: dispatch secrets, held input, read-proxy grants, preview tokens | 2 |
| In-memory limiters and dedup into the DB: login throttle, guards, ops limits, webhook deliveries, idempotency in-flight, confirmations, duplicate-task drafts, built-in git tokens | 2 |
| Optimistic concurrency in SQL (`WHERE version = …`) across 31 files | 2 |
| Redactor and caches kept coherent across masters (secrets, transcripts activity) | 1 |
| Per-master observability (instance column on samples, log ring and metrics labels) | 1 |
| Rolling upgrades with mixed versions (migration gate, protocol rules) | 1–2 |
| Multi-master IT harness, race and chaos tests | 2–3 |

**Recommendation:** build (c) first. A single-owner, Pi-sized system gains little throughput from (b): the master is
mostly idle orchestration, and the heavy work runs on the nodes. If (b) is ever needed, the "nodes and all background
work on the leader, followers serve UI/REST and forward node-bound calls" variant removes most of the D work and
about a third of the estimate.
