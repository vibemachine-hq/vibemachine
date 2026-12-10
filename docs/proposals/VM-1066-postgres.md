# VM-1066 — Postgres as a second database next to SQLite (single box, several masters, HA)

Research run `01M9GCAEXZJWCHRGD9HQQY0FT3`, 2026-12-10. Task: VM-1066 (M9, research, depends on VM-1065).
Tree: `develop` at `6e156013`. No product code was changed.

**Status: approved 2026-12-10** (owner, option a; DECISIONS.md): phase 0a now (VM-1504, VM-1505); phases 0b, 1 and 2
as milestones M24–M26, started when a trigger of §10 fires.

Evidence files (each row has a `file:line`):

- [`docs/research/vm-1066/sqlite-inventory.md`](../research/vm-1066/sqlite-inventory.md): every SQLite-specific spot
  in the data layer, in 12 sections, with the Postgres change and an effort per row.
- [`docs/research/vm-1066/single-master-inventory.md`](../research/vm-1066/single-master-inventory.md): every
  assumption of one master process (startup, about 35 loops, the event bus, node connections, files on disk, keys,
  in-memory state), with a fix category per row.

This document summarises them, weighs the options and proposes a phased plan. The inventories are its appendix: the
"every spot" lists of the acceptance criteria are there, grouped here.

## 1. Question

On 2026-12-06 the owner asked us to look at Postgres later. Both databases stay supported: VibeMachine keeps running
locally on one small box (SQLite, as today) and can also run on many servers (Postgres, several master instances).
The decision should rest on the numbers of the DB health task (VM-1065). The task's five questions:

1. **Data layer:** what is SQLite-specific? Can drizzle keep one schema for both dialects? How do migrations stay in
   sync, and how does CI test both dialects?
2. **Multi-master:** what assumes one master process? What needs leader election, a shared event bus or shared
   storage?
3. **Migration path:** SQLite → Postgres with verification and rollback, and backup/restore for each dialect.
4. **Ops:** supported Postgres versions, a bundled container or an external DB, connection pooling, the extra RAM
   on a Pi master.
5. **Cost:** tasks and milestones for (a) Postgres for one master, (b) several masters behind a load balancer and
   (c) HA failover.

## 2. Current state

### 2.1 What the numbers say (VM-1065, prod master, 2026-12-10)

The project controller took `vibem admin db stats --range 30d` on the prod master (note on VM-1066, 2026-12-10
16:12Z). The slow-statement window covers 12:34Z to 16:12Z, i.e. 3 h 38 min = 13 074 s.

| Measure | Value | What it means |
|---|---|---|
| DB size | 216 MB, WAL 4 MB, 85 free pages | small for SQLite |
| Growth | +17 MB/day over 30 days (≈ 6 GB/year) | `events` +8 MB/day and `entity_history` +4 MB/day are 70 % of it |
| `events` | 50 755 rows, 101 MB, retention **none** (`packages/master/src/dbmaint/stats.ts:59`) | half of the database and the main source of growth, with no cap |
| Writes | 375 write transactions in the sampled minute (≈ 6/s), p50 0.14 ms, p95 0.68 ms, max 120 ms | the single writer is busy well under 1 % of the time: headroom > 100× |
| Lock failures | 0 | no `SQLITE_BUSY` reached a caller |
| Reads | 8 657 in the minute, p95 5 ms | fine |
| Slowest statement | `events` by `run_id` + type prefix + `json_extract`: 19 220×, **1 129 s total**, p95 92 ms | **8.6 % of one core** for the whole window |
| Second slowest | `events` by type prefix: 7 892×, 452 s total, p95 73 ms | another 3.5 % of a core |

The two slowest statements have a cause that is not SQLite. `events` has indexes on `(project_id, seq)` and `type`
only (`packages/master/drizzle/0000_init.sql:60-62`, `packages/master/src/db/schema.ts:810`). Filters on `run_id` and
on a type prefix (`substr(type, 1, n) = 'x.'`, `packages/master/src/db/repositories/system.ts:275`) therefore scan
the 101 MB table. Postgres would scan it just the same. An index on `(run_id, seq)`, a `LIKE 'x.%'` prefix that can
use the `type` index, and a retention for `events` would remove about 12 % of a core and most of the growth, all on
SQLite (tasks in §5, phase 0a).

**Conclusion from the numbers:** SQLite is not a bottleneck and will not be one at this load for years. Performance
is no reason to add Postgres. The reason is the owner's goal of masters on several servers and failover. That decides
the order of the plan: first make the code ready for any async database (useful on its own), then Postgres for one
master, then failover, then several active masters if they are still wanted.

### 2.2 Data layer (full list: `sqlite-inventory.md`)

- **Driver and API:** drizzle 0.45 on better-sqlite3 13, synchronous throughout. `Db = BetterSQLite3Database<Schema>`
  (`packages/master/src/db/database.ts:12`). There are 43 repository files (~375 methods), 1 786 repository call sites
  in 179 non-test files, about 1 000 sync functions in 207 files that touch the DB, and 4 337 repository calls in 350
  test files. Node's Postgres drivers are asynchronous, so all of this turns `async`.
- **Transactions (the core risk):** `MasterDatabase.transaction` (`packages/master/src/db/index.ts:210`) and
  `EventBus.atomic` (`packages/master/src/events/bus.ts:160`, "`fn` must be synchronous") back 158 transaction
  blocks. Inside them services call other services (`packages/master/src/tasks/followups.ts:144-160`,
  `packages/master/src/inbox/service.ts:439`). This is correct only because there is one connection and nothing
  interleaves.
- **Guarantees that come from one synchronous writer:**
  - the test-run task claim (`packages/master/src/tasks/service.ts:402-405`);
  - If-Match (`checkVersion` in JS, `packages/master/src/errors.ts:31`, and an `UPDATE` without `version` in its
    `WHERE`, `packages/master/src/db/repositories/context.ts:37-38`);
  - slug allocation (`packages/master/src/projects/service.ts:247-249`);
  - the single-use join token (`packages/master/src/nodes/service.ts:2355-2358`);
  - the gap-free `events.seq` that outbox cursors read with `seq > cursor` (`packages/master/src/events/outbox.ts:138`).
- **SQLite-only SQL:** about 25 spots in 21 files with raw `sql`:
  - `json_extract`, `json_each` and `json_array_length`;
  - two-argument `max()`, `instr`, `char()` and `typeof`;
  - `LIMIT -1`, `WHERE 1`/`0` and `is_default = 1`;
  - bare columns outside `GROUP BY`, and derived tables without an alias.

  The hot spots are `usage-insights.ts`, `search.ts` and `nodes.ts` under `packages/master/src/db/repositories/`.
- **FTS5:** 4 virtual tables and 7 triggers (`packages/master/drizzle/0011_memory_fts.sql`, `0012_search_fts.sql`,
  `0067_transcripts_fts.sql`). Queries use `bm25` with 5 column weights, `snippet` and `rowid` sub-selects
  (`packages/master/src/db/repositories/search.ts:27-137`).
- **Types:**
  - ~119 JSON text columns and 30 booleans stored as integers;
  - 110 ISO-text timestamps (string-sorted; 55 JS comparisons on them);
  - 41 `real` columns (drizzle's pg `real` is float4);
  - byte/token counters that overflow int4;
  - `count(*)` comes back as a string from node-postgres.
- **Operations:** 12 non-test files import better-sqlite3 directly:
  - `VACUUM INTO` copies (`packages/master/src/db/database.ts:267-291`) and online `.backup()`
    (`packages/master/src/backups/snapshot.ts:150-159`);
  - `integrity_check`;
  - `dbstat` and WAL statistics (`packages/master/src/dbmaint/stats.ts:201-252`);
  - a SQL console guarded by a PRAGMA allowlist (`packages/master/src/dbmaint/sql-guard.ts`).
- **Migrations:** 128 SQLite migrations, applied by our own hash-matching migrator
  (`packages/master/src/db/database.ts:99-199`, DECISIONS 2026-12-02 VM-455). There is one schema file with 70
  `sqliteTable`s (`packages/master/src/db/schema.ts`).

### 2.3 One master process (full list: `single-master-inventory.md`)

- **The lock:** one master is a contract, not an accident. `MasterLock` (`packages/master/src/lock.ts:54`) holds
  `<data>/master.lock` and `<db>.lock` (SPEC §17.27, task 179). A Postgres URL has no `<db>.lock`, so the lock would
  no longer stop a second master.
- **Startup:** about 60 `onReady` hooks in `packages/master/src/app.ts` start about 35 periodic loops and about 12
  recoveries that assume the previous process is dead. For example, every `queued` run ends `lost` (`app.ts:2718-2730`)
  and every `running` job is requeued (`packages/master/src/jobs/service.ts:319`).
- **The event bus is in-process** (`packages/master/src/events/bus.ts:93`). 47 subscribers; only 2 use the durable
  outbox. The UI stream replays and subscribes "in one synchronous step" (`packages/master/src/events/ws.ts:163`).
- **Node connections live in one process's memory** (`packages/master/src/nodes/service.ts:388`). So do 39
  master→node request types, the tunnel (terminals, previews, CDP, docker logs), placement
  (`packages/master/src/runs/placement.ts:137`) and per-run git secrets (`packages/master/src/runs/dispatch.ts:201-222`).
- **On the local disk:**
  - built-in git repos and `tokens.json`, the registry and its `token.key`;
  - artifacts and transcripts;
  - `tls/` (the CA every node pins), `master.key` (the vault) and bundles.
- **In-memory state that would split across masters:**
  - git read-proxy grants (`packages/master/src/git/read-proxy.ts:128`) and the idempotency in-flight guard;
  - the login limiter and guard counters;
  - webhook dedup and preview tokens;
  - the redactor's secret set (`packages/master/src/secrets/vault.ts:40`) — a **leak risk** if it goes stale.
- **Nodes already behave like failover clients:** one URL, a CA pin, reconnect with 1–30 s backoff
  (`packages/node/src/agent.ts:540`), and spool replay.

## 3. Options

### 3.1 Data layer: how to support two databases

| Option | What | For | Against |
|---|---|---|---|
| **D1. One async data layer, two drivers** (recommended) | Convert the master to `async` repositories on SQLite first, behind a transaction context (AsyncLocalStorage); then add a node-postgres driver | One code path; the conversion merges in behaviour-preserving steps on SQLite; tests stay one suite | The largest piece of work (~25–30 runs); SQLite needs a process-wide write mutex for async transactions |
| D2. Keep SQLite sync, write a second async PG repository layer | Two implementations of ~375 methods | SQLite untouched | Every feature is written twice forever; services still sync → cannot call the PG layer; not viable |
| D3. Sync bridge to Postgres (worker thread + `Atomics.wait`) | Keep sync API, block on network round trips | Smallest code change | Blocks the event loop on every query; a 1 ms LAN round trip × 1 000s of calls per minute stalls the UI and node channel; not recommended |
| D4. Postgres only (drop SQLite; a bundled server or embedded PGlite on the small box) | One dialect | No dual schema, no dual CI | Contradicts the owner's "both stay supported"; a Postgres server on every Pi install; PGlite is single connection (GitHub `electric-sql/pglite`), so it gives no multi-master |
| D5. Another ORM/query builder (Kysely, Prisma) | Rewrite of the data layer | Some have dialect-neutral builders | All of D1's async work plus a rewrite; new dependencies; no gain |

**Async SQLite with a write mutex:** better-sqlite3 refuses promise-returning transaction functions. Also, any
`await` inside `BEGIN … COMMIT` on the one connection lets other requests' statements run inside the open
transaction. The async SQLite path therefore needs three things:

1. a process-wide async mutex around write transactions, with reads outside a transaction running freely;
2. a rule (and a test-mode assertion) that no network I/O happens inside a transaction;
3. the active transaction per async context, so that nested calls reuse it as a savepoint.

At today's 6 writes/s with p95 0.68 ms, a mutex costs nothing measurable.

### 3.2 Schema and migrations

drizzle 0.45 has no dialect-neutral table builder: `sqlite-core` and `pg-core` tables are separate objects. As of
2026-11-20 the 1.0 line is at RC 6 and still has per-dialect core modules (orm.drizzle.team/docs/latest-releases).

| Option | For | Against |
|---|---|---|
| **S1. Twin schema files + a strict parity test** (recommended) | `schema.ts` (SQLite) and `schema.pg.ts` (Postgres), plus a gate test comparing both through drizzle's `getTableConfig`: tables, columns, logical type, nullability, defaults, PK/unique/FK, indexes | Plain drizzle; each dialect gets its natural types (`jsonb`, `boolean`, `bigint`, `doublePrecision`); drift fails the gate | Every schema change is written twice (a few lines) |
| S2. One neutral definition (an in-repo DSL) generating both schema files | One source | A code generator to maintain; drizzle-kit still diffs per dialect; harder to read |
| S3. Hand-written PG DDL only, no pg-core schema | Little upfront work | Repositories need a typed schema per dialect anyway; no drizzle-kit diffing |

**Migrations:** Postgres starts from a **baseline**: the current schema generated by drizzle-kit
(`dialect: 'postgresql'`) into `packages/master/drizzle-pg/`, plus hand-written FTS DDL. It does not replay the 128
SQLite migrations. After that, every schema change ships **a pair**: one migration in each journal, same index, same
tag, in the same commit. Both are applied by the existing hash-matching migrator, which works unchanged on Postgres
(DDL is transactional there). Backfills are written per dialect.

### 3.3 Multi-master: what each mode needs

| Need | (c) Active/passive failover | (b) Several active masters |
|---|---|---|
| Leader election (Postgres session advisory lock on a dedicated connection, held "until explicitly released or the session ends", PostgreSQL docs §13.3.5) | The whole process is the leader: the standby blocks before `buildApp`, where the file lock blocks today | Every `onReady` hook classified as per-process, leader-only or side effect, and made start/stop-able on a change of leader |
| Shared event bus | Not needed (one active process) | `LISTEN/NOTIFY` carrying only a `seq` (payload < 8 000 bytes; delivered at commit, in commit order, PostgreSQL docs NOTIFY). Followers tail `events` by seq. Ephemeral `run.event`/heartbeats are forwarded from the owner master |
| Gap-aware event seq | **Needed with any async Postgres pool**: sequences are assigned at insert, not at commit, so `seq > cursor` can skip an event for good | Same |
| Node connections | Nodes reconnect to the new active master (no change) | A node-ownership row plus cross-master forwarding of 39 request types and the tunnels — or route `/nodes/ws` and all node-bound work to the leader |
| Shared files | A shared volume for the data dir parts below | Same; S3-compatible storage is optional for registry/artifacts |
| In-memory state into the DB | Nothing (state is rebuilt at start, as after a restart today) | Grants, held input, dispatch secrets, limiters, dedup, idempotency in-flight, preview tokens, drafts, built-in git tokens |
| Event bus alternative: Redis/NATS | Not needed | Only if `run.event` volume outgrows NOTIFY-pointer + forwarding; a new service on the Pi otherwise — not recommended |

Shared storage (both modes):

- **Must be shared** (a POSIX volume; bare git repos cannot live in S3):
  - `<data>/git` (repos and `tokens.json`);
  - `<data>/registry` and its `token.key`;
  - `<data>/artifacts` and `<data>/transcripts`;
  - `<data>/tls`, which must be identical so the nodes' CA pin holds;
  - `<data>/bundles`.
- **Same value on every master:** `master.key`, delivered as a secret file.
- **Must not be shared:** the local node's data and spool.
- **Can stay per master:** caches.

### 3.4 HA without Postgres?

Litestream (Apache-2.0) streams the SQLite WAL to a file or object store for disaster recovery
(github.com/benbjohnson/litestream). It gives a restore point, not a second live master. A cold standby restored from
it would lose the last seconds and need a manual switch. It is a cheap DR option for single-box installs and is noted
here, but it does not meet the multi-server goal.

## 4. Recommendation

**Adopt D1 + S1 and build in this order:**

| Phase | Content |
|---|---|
| 0a | The SQLite quick wins the numbers show |
| 0b | The async data layer on SQLite |
| 1 | Postgres for one master |
| 2 | Active/passive failover |
| 3 | Several active masters, only if the owner still wants it after phase 2, preferably in the "node work on the leader" variant |

Keep SQLite the default for single-box installs; Postgres is opt-in (`VIBEM_DATABASE_URL`).

Why:

1. **The numbers:** SQLite has more than 100× write headroom. The only hot spot is a missing index that Postgres
   would share, so the quick wins come first and pay off immediately.
2. **Phase 0b is required for any Postgres and is safe on its own:** it is behaviour-preserving on SQLite, merges
   domain by domain, and fixes latent read-check-write races once code awaits.
3. **Failover before active-active:** the task lists multi-master before HA. Failover (c) costs about 4–6 runs on top
   of phase 1, because the standby simply starts like a restarted master: nodes reconnect and replay, the UI resumes,
   and startup recovers orphans. Several active masters (b) cost about 22–30 runs (15–20 in the "node work on the
   leader" variant) and touch almost every subsystem. For a single-owner system whose heavy work runs on the nodes, (c)
   gives the availability. (b) only adds API throughput, which the master does not need. Owner question Q1.
4. **One logical dump format** for Postgres backups and for the SQLite↔Postgres migration tool keeps one tested code
   path. It needs no `pg_dump` matching the server's major version in the image (`pg_dump` "cannot dump from
   PostgreSQL servers newer than its own major version", PostgreSQL docs pg_dump), and it allows a rollback to SQLite
   after cutover. See §6.

## 5. Phased plan

Effort is in run-sized tasks (one agent run of a few hours). Each step ships on its own and keeps the gate green.

### Phase 0a — SQLite quick wins (2 tasks, now)

| Step | What | Tasks | Risk |
|---|---|---|---|
| 0a.1 | `events` indexes `(run_id, seq)` and `(task_id, seq)`; the type-prefix filter as an escaped `LIKE 'x.%'` that uses `events_type_idx`; check the two slowest statements again with `vibem admin db stats` | 1 | low (one migration; index build on 101 MB takes seconds) |
| 0a.2 | A retention setting for `events` (the activity log, today `none`, `packages/master/src/dbmaint/stats.ts:59`), deleted by the daily gc, with audit-relevant types kept longer if the owner wants | 1 | low; owner question Q4 on the default |

### Phase 0b — async data layer on SQLite (milestone "Async data layer", ~28–34 tasks)

| Step | What | Tasks | Risk |
|---|---|---|---|
| 0b.1 | Async DB facade: `RepoContext.db()` from AsyncLocalStorage (current tx, else the connection), async `transaction` with savepoints for nested calls, the SQLite write mutex, async `EventBus.atomic` with pending events per async context, a test-mode assertion "query outside the active transaction" and "network call inside a transaction" | 2–3 | **high:** gets the semantics of 158 transaction blocks right; mitigated by the assertions and by converting one domain at a time |
| 0b.2 | Repositories to the `await` style (drizzle's SQLite builders are thenable, so this lands on SQLite) and `async` methods | 4 | medium: mechanical, large diff; merge conflicts with feature work |
| 0b.3 | Services, routes, scheduler, jobs and events to async, one domain per task (runs, tasks, projects, nodes, git, inbox, api, integrations, accounts, the rest) | 12–16 | medium: sync callers in getters, `Array.filter` predicates and event listeners need restructuring; ordering of awaited side effects |
| 0b.4 | Tests to async (codemod `repos.a.b(` → `await repos.a.b(` + fixes), the seed script, e2e fixtures | 6–8 | low |
| 0b.5 | Concurrency hardening, which is needed once code awaits even on SQLite: If-Match in the `WHERE` (`version = $v`, 0 rows → 409) across the 16 `checkVersion` sites, the test-run claim as a CAS update, unique-violation retries (slugs, node names), the join token deleted with a row-count check, an idempotency "pending" row instead of the in-memory guard | 3 | medium |

Phase 0b runs as a lane of its own. It touches most of `packages/master/src`, so it collides with feature work. It is
best done domain by domain with short-lived branches, one domain per run.

### Phase 1 — Postgres for one master (milestone "Postgres for one master", ~20–25 tasks)

| Step | What | Tasks | Risk |
|---|---|---|---|
| 1.1 | `schema.pg.ts` twin + parity test, the PG baseline in `drizzle-pg/`, dual `db:generate` configs, the migrator on PG, `migrations-check.mjs` for two journals and the "pair" rule | 3 | medium: type mapping traps (float4, int4, collation) caught by the parity test |
| 1.2 | Dialect helpers for raw SQL (`jsonGet`, `jsonEach`, `greatest`, `strpos`, booleans, no-limit, aggregate casts) and porting the ~25 SQLite-only spots; a lint rule refusing SQLite functions in raw SQL outside `db/dialect/` | 2 | low |
| 1.3 | Driver and config: `VIBEM_DATABASE_URL` (password from a secret file), a `pg.Pool`, `application_name`, `statement_timeout`, a retry of `40001`/`40P01`; the master lock as a session advisory lock for PG URLs | 2 | low |
| 1.4 | Gap-aware event seq: outbox cursors, `since_seq` and `lastSeq` read only up to a safe watermark (below the oldest in-flight transaction), or a serialised event writer (transaction-level advisory lock in `events.append`); tests with concurrent writers | 1–2 | **high:** a wrong watermark silently drops events for pipelines, automations and the UI |
| 1.5 | FTS on PG: generated `tsvector` columns + GIN, the `simple` configuration, `unaccent`; a query builder from the same words; `ts_rank_cd` with 4 weight classes; `ts_headline`; transcript text table; search tests re-baselined | 2–3 | medium: ranking differs from bm25 (key and title share weight A) |
| 1.6 | dbmaint, stats, health, timing, doctor and SQL console on PG (`pg_database_size`, `pg_total_relation_size`, `pg_stat_*`; `BEGIN READ ONLY` guard); dialect-optional fields in `packages/shared/src/schemas/db-stats.ts:96-118` and the web Database card | 3 | low |
| 1.7 | Logical dump/restore (§6) as the PG backup and `vibem-master db migrate` (both directions) with verification; backup/restore ITs per dialect | 3 | medium |
| 1.8 | Test infra and CI for two dialects (§7) | 2–3 | medium: CI time |
| 1.9 | Compose profile `postgres`, native install docs, `docs/OPERATIONS.md`, SPEC §17.27/API/DECISIONS entries (rule 8) | 1–2 | low |

### Phase 2 — active/passive failover (milestone "Master failover", ~4–6 tasks)

| Step | What | Tasks | Risk |
|---|---|---|---|
| 2.1 | Standby mode: the advisory lock with no wait limit; the process exits when the lock connection drops (fencing); `/api/v1/health` reports `standby` (LB/keepalived target); the leader epoch logged | 1 | medium: a partitioned old leader must stop at once (TCP keepalive, `idle_session_timeout` on the server side) |
| 2.2 | Shared data dir contract: shared volume layout, identical `master.key`/`tls/`/`registry/token.key`; refuse to generate a vault key or CA when the DB already holds secrets or nodes; local node data and spool off the share; LB names in the cert SANs | 1–2 | medium: a second generated CA would break every node's pin |
| 2.3 | HA compose profile: two masters, Postgres, an L4 TLS-passthrough LB or a VIP; docs | 1 | low |
| 2.4 | Failover IT (`scripts/ha-it.sh`): kill the active master mid-run; the standby takes over; the run continues after the node reconnects; UI resume; no duplicate jobs or pushes | 1–2 | medium |

Expected failover time: lock loss detection (≈ 10–30 s) plus startup (seconds) plus the nodes' reconnect backoff (≤ 30 s),
so about 30–60 s. That is in line with a master upgrade today.

**HA of Postgres itself** (streaming replication, Patroni, a managed service) stays the operator's choice and is
outside VibeMachine's scope. VibeMachine needs one writable URL. Phase 2 makes the masters redundant, not the
database.

### Phase 3 — several active masters (deferred; ~22–30 tasks, ~15–20 with "node work on the leader")

The list is in `single-master-inventory.md` "Effort estimate (b)":

- split `app.ts` into per-process, leader and side-effect services;
- a NOTIFY + tail event bus;
- 45 subscribers moved to leader outbox consumers or per-master views;
- jobs with owner/lease and NOTIFY wake-ups;
- node ownership and forwarding;
- per-run state, limiters and dedup in the DB;
- optimistic concurrency in SQL (done in 0b.5);
- per-master observability;
- rolling-upgrade rules;
- a multi-master IT harness.

**Variant that cuts a third:** route `/api/v1/nodes/ws`, `/probes/ws` and node-bound API calls and tunnels to the
leader, and let followers serve the UI and plain REST. Revisit after phase 2 has run for a while. This is not filed as
tasks now.

### Totals

| Mode | Phases | Tasks |
|---|---|---|
| (a) Postgres for one master | 0a + 0b + 1 | 2 + 28–34 + 20–25 ≈ **50–60** |
| (c) HA failover | + 2 | + 4–6 ≈ **55–65** |
| (b) several active masters | + 3 | + 22–30 (15–20 in the leader variant) ≈ **75–95** |

The lasting cost after phase 1 is that every schema change is written twice and the master suite runs on two
dialects.

## 6. Migration, backup and restore

### 6.1 One logical dump format

A dialect-neutral dump is one JSONL file per table: rows read through the drizzle schema, so values are in app types.
It also carries a manifest: schema version (migration count/tag of both journals, kept in step by the pair rule), row
counts, per-table checksums and the source dialect.

- **Reading:** Postgres reads in one `REPEATABLE READ READ ONLY` transaction, i.e. a consistent snapshot. SQLite
  reads from an online `.backup()` copy, as today.
- **Writing:** both dialects write through the same code. Tables are loaded in FK order inside one transaction, and
  identity sequences are reset to `max + 1` on PG. Generated `tsvector` columns rebuild themselves; the SQLite FTS
  tables are refilled by their triggers.

It is used for: PG backups (the DB part of the existing snapshot; `packages/master/src/backups/snapshot.ts`), restore
into either dialect, and the SQLite↔Postgres migration. SQLite backups keep their file copy (fast, proven).
`pg_dump -Fc` stays documented as the operator's own tool, with its version rule.

### 6.2 SQLite → Postgres procedure (`vibem-master db migrate --to <url>`)

1. **Check (no changes; master may run):** `--check` connects and verifies:
   - the server version is supported (§8);
   - the target database is empty, uses UTF-8 and `LC_COLLATE C` (or `COLLATE "C"` per column), and `unaccent` is
     available;
   - SQLite `integrity_check` passes, and both sides are at the same schema version.

   It also prints the row counts and an estimated time.
2. **Stop the master.** Nodes keep their sessions running and buffer their messages during the stop (SPEC §17.27), as
   in an upgrade.
3. **Back up:** a full backup as today. The SQLite file is opened read-only for the copy and is never written.
4. **Copy:**
   - create the PG schema from the baseline + pair migrations at the same version;
   - load table by table in FK order in one transaction, converting 0/1 → `boolean`, JSON text → `jsonb` (validated),
     `real` → `double precision`;
   - a row PG refuses (SQLite's loose typing; the inventory §12) aborts the copy with the table, the primary key and
     the reason. No silent coercion.
5. **Verify** (`migrate-report.json`):
   - per table, the row count and an order-independent checksum over the canonical JSON of every row, read back
     through the PG schema and compared with the source;
   - sequence values above the maximum ids;
   - smoke reads: a task by key, a search hit, the newest event `seq`.
6. **Switch:** set `VIBEM_DATABASE_URL`, start the master and run the doctor's DB check. The SQLite file gets a
   `migrated_to` marker row first, so a master started on it by mistake refuses to run without `--force`. The file is
   then kept as `vibemachine.db.migrated-<UTC>` (read-only).

### 6.3 Rollback

- **Before the switch, or if verification fails:** nothing changed. Drop the target database and start on SQLite.
- **After the switch, keeping new data:** stop the master, run `vibem-master db migrate --from <url> --to
  sqlite:<new file>` (the same tool reversed, with the same verification), clear `VIBEM_DATABASE_URL` and start.
- **After the switch, discarding new data (PG data suspected bad):** start on the kept SQLite file without the marker
  (`--force`). The report states the newest `seq` at the cutover, so the loss is known.
- **Files are untouched:** git repos, artifacts, transcripts and keys are not part of the migration, so a rollback
  concerns only the database.

### 6.4 Backup and restore per dialect

| | SQLite (unchanged) | Postgres |
|---|---|---|
| Full backup | online `.backup()` + scrub (`packages/master/src/backups/snapshot.ts:150-159`) and the file parts | logical dump (snapshot transaction, `idempotency_keys` excluded) and the same file parts |
| Before migrations | `VACUUM INTO` copy, newest 5 (`packages/master/src/db/database.ts:267-291`) | DDL is transactional (a failed batch rolls back); a logical dump before data-changing migrations |
| Restore | `vibem-master restore`, master stopped, file replaced | `vibem-master restore` into an empty (or `--force`-cleared) database through the dump loader |
| Cross-dialect | `db migrate` in either direction | same |
| Operator tools | file copy, Litestream (DR) | `pg_dump`/`pg_restore`, the provider's PITR |

## 7. Testing both dialects and keeping migrations in sync

1. **Every gate (unchanged cost, no service):** the unit suite on SQLite as today. On top of it:
   - **schema parity test:** `getTableConfig` of both schema files compared table by table;
   - **migration pair check** in `scripts/migrations-check.mjs`: a change to either schema file needs a change to the
     other and a new entry with the same index and tag in both journals; `drizzle-kit check` per dialect;
   - **dialect lint:** no SQLite-only functions in raw `sql` outside `packages/master/src/db/dialect/`.

   This keeps the gate within the 8 GB board's budget.
2. **Postgres suite (`VIBEM_TEST_DB=postgres`):** the master package's tests against a `vibem-test-postgres` service
   from the it-services kit (light, ≤ 384 MB, a test port, CLAUDE.md "Integration test kit"). Each vitest worker gets
   its own database created from a migrated template (`CREATE DATABASE … TEMPLATE`). This is the same seam as the
   planned SQLite template DB (`docs/research/UNIT-TEST-AUDIT.md:178`). It runs:
   - in test runs for changes under `packages/master/src/db/**`, `schema*.ts`, `drizzle*/**`, or for tasks labelled
     `db` (the cluster IT rule as the model);
   - in full in the GitHub Nightly (`.github/workflows/nightly.yml`) as a job with a `postgres` service container, on
     the oldest and the newest supported major.
3. **Schema introspection test (both suites):** apply all migrations of a dialect to an empty database and compare the
   introspected result (`PRAGMA table_info` / `information_schema`) with its schema file. This catches a hand-edited
   migration that drifts from the schema.
4. **Round trip (nightly):** seed a SQLite DB (`scripts/seed-ui.mjs`), `db migrate` to PG, then back to SQLite, and
   compare the checksums.
5. **e2e:** on SQLite as today; the `@smoke` subset also against PG in the nightly.
6. **Concurrency tests (PG suite only):** parallel task claims, If-Match races, concurrent event writers against the
   watermark.
7. **Optional, phase 1 spike:** PGlite (Postgres in WASM, Apache-2.0/PostgreSQL licence, single connection;
   github.com/electric-sql/pglite) as a service-free PG engine. With it every gate could run the repository tests on
   both dialects. It is a new dependency, so the spike only measures; concurrency tests still need a real server.

## 8. Ops

- **Versions:** support the PGDG-supported majors at each release, ≥ 15. Today that is 15–19: 19.0 was released
  2026-11-19; 15 is supported until 2027-11-11; 14 reached end of life on 2026-11-12 (postgresql.org/support/versioning).
  CI tests the oldest and the newest. No version-specific feature is needed: generated columns, `jsonb`, GIN and
  `pg_snapshot_xmin` exist in all of them, and derived tables get aliases anyway.
- **Bundled or external:**
  - **SQLite stays the default** for single-box installs (Docker and native).
  - Postgres is opt-in, in two forms:
    - **External:** any managed or self-run server through `VIBEM_DATABASE_URL` with `sslmode=verify-full`. It needs
      `CREATE EXTENSION unaccent` once (or the doc's fallback without accent folding).
    - **Bundled:** a compose profile `postgres` with a `vibem-postgres` service from the official multi-arch image,
      a memory limit, a `vibem-pgdata` volume and the password as a Docker secret. Native installs use the distro's
      or PGDG's package.
  - HA of the database is the operator's (§5 phase 2).
- **Connection pooling:** an in-process `pg.Pool` per master (default 10, configurable) plus one dedicated connection
  for the leader lock; phase 3 adds one for `LISTEN`. A few masters stay far below the default `max_connections` of
  100, so PgBouncer is not needed. If an operator puts PgBouncer in front, the lock and `LISTEN` connections must use
  session pooling: transaction pooling supports neither session-level advisory locks nor `LISTEN`
  (pgbouncer.org/features.html).
- **Extra RAM on a Pi master:** none unless the owner opts in. A bundled Postgres with the defaults (shared_buffers
  128 MB, work_mem 4 MB, maintenance_work_mem 64 MB; PostgreSQL docs §19.4) is estimated at 150–300 MB resident at
  this load. Tuned for a Pi (shared_buffers 64 MB, max_connections 30), it is estimated at ~150 MB. These are
  estimates, to be measured in step 1.9 on the Pi. The master process itself loses SQLite's in-process page cache
  (part of today's master RSS). Recommended `mem_limit`: 512 MB.

## 9. Risks

| Risk | Where | Mitigation |
|---|---|---|
| Lost atomicity when a nested call takes another connection | 158 transaction blocks (`sqlite-inventory.md` §1) | the transaction context through every repository; the test-mode assertion "query outside the active tx"; domain-by-domain conversion |
| Events skipped by outbox cursors / `since_seq` on PG | `packages/master/src/events/outbox.ts:138` | step 1.4 with concurrent-writer tests; a serialised event writer as the simple fallback |
| Long conversion collides with feature work | phase 0b touches most of `packages/master/src` | its own lane, one domain per run, short-lived branches, codemods where possible |
| Search ranking changes on PG | `packages/master/src/db/repositories/search.ts:101-137` | re-baselined search tests; documented difference |
| Schema drift between dialects | two schema files, two journals | the parity test, the pair rule in `migrations-check`, the introspection test |
| A second CA or vault key breaks nodes or secrets in HA | `packages/master/src/tls/node-tls.ts:146-178`, `packages/master/src/secrets/key.ts:43` | step 2.2: refuse to generate when the DB already has nodes or secrets |
| A stale redactor on another master leaks secrets | `packages/master/src/secrets/vault.ts:40` | phase 3 only (one active master in phase 2); a `secret.*` event reload |
| Loose SQLite data refused by PG at migration | `sqlite-inventory.md` §12 | the copy aborts with the row; `db migrate --check` reports type mismatches first |

## 10. Open questions (owner)

The plan is sent as one inbox item. Its options cover:

- **Q1:** order of phases 2 and 3 — failover before several active masters.
- **Q2:** when to start phase 0b — now as a lane, or when a trigger fires. Proposed triggers: the owner wants a
  second server; write p95 > 20 ms for a day; lock failures > 0 on 3 days; DB > 5 GB.
- **Q3:** Postgres opt-in with SQLite the default.
- **Q4:** the default retention of the activity log (`events`): proposed 180 days. The value is part of the 0a.2 task
  and can be changed there.

### Filed (2026-12-10, all in backlog for the owner/controller)

| Step | Task |
|---|---|
| 0a.1 events indexes | VM-1504 (M8) |
| 0a.2 events retention | VM-1505 (M8) |
| 0b.1 async facade | VM-1506 |
| 0b.2 repositories | VM-1507 |
| 0b.3 services by domain (umbrella) | VM-1508 |
| 0b.4 tests codemod | VM-1509 |
| 0b.5 concurrency hardening | VM-1510 |
| 1.1–1.2 schema twin, pair rule, dialect helpers | VM-1511 |
| 1.3–1.6 driver, lock, event seq, FTS, dbmaint | VM-1512 |
| 1.8 test infra and CI | VM-1513 |
| 1.7, 1.9 dump, migrate, backups, compose, docs | VM-1514 |
| 2 failover | VM-1515 |

The tasks are chained by `depends_on` and sit in M9 until the owner answers. Owner item:
`01M9GDABEW1WPEBH8DBREW2Y9P` (group `VM-1066-postgres`). Controller follow-up VM-1516 creates the milestones after the
answer.

## 11. Sources

Inside:

- [`docs/research/vm-1066/sqlite-inventory.md`](../research/vm-1066/sqlite-inventory.md)
- [`docs/research/vm-1066/single-master-inventory.md`](../research/vm-1066/single-master-inventory.md)
- VM-1065 stats: the note on VM-1066 by the project controller, 2026-12-10 16:12Z (`vibem admin db stats --range 30d`
  on prod)
- Code: `packages/master/src/db/database.ts`, `db/index.ts`, `db/schema.ts`, `events/bus.ts`, `events/outbox.ts`,
  `events/ws.ts`, `lock.ts`, `app.ts`, `nodes/service.ts` (lines cited in the text)
- Docs: `docs/SPEC.md` §17.27; `docs/DECISIONS.md` task 6 (DB layer, line 257), task 149 (optimistic concurrency, line
  339), task 151 (outbox, line 352), VM-455 (migrator, line 2117); `docs/research/UNIT-TEST-AUDIT.md:178`

Outside (fetched 2026-12-10):

- PostgreSQL versioning policy (supported 15–19, 19.0 released 2026-11-19, 14 EOL 2026-11-12):
  https://www.postgresql.org/support/versioning/
- PostgreSQL 19 docs, NOTIFY (payload < 8000 bytes, delivery at commit in commit order, 8 GB queue):
  https://www.postgresql.org/docs/current/sql-notify.html
- PostgreSQL 19 docs, explicit locking / advisory locks (session-level held until released or session end):
  https://www.postgresql.org/docs/current/explicit-locking.html
- PostgreSQL 19 docs, resource consumption (shared_buffers 128 MB, work_mem 4 MB, maintenance_work_mem 64 MB
  defaults): https://www.postgresql.org/docs/current/runtime-config-resource.html
- PostgreSQL 19 docs, pg_dump (cannot dump newer servers; consistent concurrent dumps):
  https://www.postgresql.org/docs/current/app-pgdump.html
- PgBouncer features (transaction pooling: no session advisory locks, no LISTEN): https://www.pgbouncer.org/features.html
- Drizzle latest releases (v1.0.0-rc.6, 2026-11-20; per-dialect cores): https://orm.drizzle.team/docs/latest-releases
- PGlite (WASM Postgres, Apache-2.0/PostgreSQL licence, single connection): https://github.com/electric-sql/pglite
- Litestream (SQLite WAL replication for disaster recovery, Apache-2.0): https://github.com/benbjohnson/litestream
