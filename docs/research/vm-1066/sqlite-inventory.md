# VM-1066 — SQLite inventory of the master's data layer

Evidence for "Postgres as a second supported database next to SQLite". Tree: `develop` at `6e156013`. Paths are
repo-relative; counts are from `git grep` over non-test `packages/master/src/**/*.ts` unless a section says otherwise.
Effort: **S** < 1 h, **M** a few hours (about one run), **L** several runs.

## Headline

- **The whole master is written against a synchronous database.** `Db = BetterSQLite3Database<Schema>` and a raw
  `better-sqlite3` handle are the only DB types (`packages/master/src/db/database.ts:12`, `:44`). There is no
  dialect-neutral or async interface. 43 repository files (~375 methods, 6.5k lines) return values directly, and
  **~207 files / ~1,000 sync functions** outside the repositories call them directly (heuristic scan, §1). There are
  1,786 `repos.x.y(` call sites in 179 files and 4,337 more in 350 test files. Every one of them turns async on
  `pg` / `postgres.js`.
- **The core risk is the transaction model.** `MasterDatabase.transaction` (`db/index.ts:179`, `:210`) and
  `EventBus.atomic` (`events/bus.ts:160`) take synchronous callbacks: 158 transaction/atomic blocks and 151 `atomic(`
  calls. Inside them, services call other services (`tasks.create` inside a follow-up's transaction,
  `tasks/followups.ts:153`; `tasks.addNote` inside an inbox transaction, `inbox/service.ts:439`), and repositories open
  their own nested `db.transaction` (8 repos). All of this works only because there is one connection and nothing
  interleaves. On PG this needs a transaction context (AsyncLocalStorage) that every repository uses, or nested calls
  silently take another pool connection. That gives non-atomic writes, or deadlocks against the outer transaction.
- **Several correctness guarantees come from SQLite serialization, not from SQL.** Examples: the test-run task claim
  (`tasks/service.ts:404`: "the choice and the claim are one transaction"), If-Match checks (`checkVersion`,
  `errors.ts:31`, 16 call sites, compared in JS and then `UPDATE … WHERE id = ?`), unique slug allocation
  (`projects/service.ts:248`), the single-use join token (`nodes/service.ts:2355`) and the outbox's gap-free `seq`
  (`schema.ts:792`, read with `seq > cursor` in `events/outbox.ts:138`). Under PG READ COMMITTED these need row locks,
  CAS updates or retries. The outbox needs a fix for commit-order gaps.
- **Raw SQL is concentrated in a few files.** 176 `sql\`` fragments in 21 files. Most are portable (`coalesce`,
  `excluded.`, `count(*)`), but 11 SQLite-only idioms appear: `json_extract` (10), `json_each` (2), `json_array_length`
  (3), 2-arg scalar `max()` (6), `instr`, `char()`, `typeof`, `LIMIT -1` (2), `WHERE 1/0` literals (8),
  `bool = 1`, bare non-grouped columns (`usage-insights.ts:111`). The hot spots are `usage-insights.ts`, `search.ts`
  and `nodes.ts`.
- **Full-text search is FTS5 throughout.** 4 virtual tables, 7 triggers in 3 migrations, `MATCH`, `bm25()` with
  per-column weights, `snippet()`, `rowid` sub-selects and the FTS5 query syntax built in `ftsQuery`. Porting it means a
  separate PG implementation (tsvector + GIN, `ts_rank`, `ts_headline`, prefix `:*`), and ranking and snippets will
  differ.
- **Operations are SQLite file operations.** `VACUUM INTO` (pre-migration copies, dbmaint backups), the online
  `.backup()` API (full backups, data-migration dry runs), `integrity_check`/`quick_check`/`foreign_key_check`,
  `dbstat`, page/freelist/WAL sizes, `SQLITE_BUSY` counting and a SQL console whose guard is a PRAGMA allowlist. These
  are 12 non-test files that import `better-sqlite3` directly. Everything there needs a PG counterpart: `pg_dump`,
  `pg_restore`, `pg_stat_*`, `pg_database_size`.
- **Schema and migrations would be duplicated.** drizzle 0.45 has no dialect-neutral table builder. `schema.ts`
  (70 `sqliteTable`s, 1,885 lines) needs a `pg-core` twin. 128 SQLite migrations (backtick quoting, one table-rebuild
  migration, FTS DDL) need a PG baseline plus a second journal, and every future schema change is generated twice.
- **Type mapping is mostly mechanical, with traps.** ~119 JSON text columns, 30 booleans, 110 ISO-text timestamps and
  41 `real` columns. drizzle's pg `real` is float4, so these need `doublePrecision`. Byte or size `integer`s overflow
  int4. `count(*)` comes back as bigint (a string in node-postgres). Text sort order depends on the collation, so use
  `COLLATE "C"`.
- **Estimate: ~50–60 run-sized tasks** (§Totals). About 30 of them are the sync→async conversion, which is worth doing
  first on SQLite alone, behind an async facade.

## 1. Driver and synchronous API

There is no abstraction to swap: the concrete driver type leaks into the repository context and into 9 files that use
`.sqlite`.

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/src/db/database.ts:6-7`, `:12`, `:42-46` | `better-sqlite3` + `drizzle-orm/better-sqlite3`; `Db = BetterSQLite3Database<Schema>`; `DatabaseHandle.sqlite: Database.Database` | Dialect-switching `openDatabase` (`pg.Pool` + `drizzle-orm/node-postgres`). `Db` becomes a union, or an own async facade type. The raw `sqlite` handle disappears from the public handle. | M |
| `packages/master/src/db/index.ts:105-172`, `:195-213` | `createRepositories(ctx)` with 52 repositories over `ctx.db` (a good seam); `createMasterDatabase` is sync | Async factory (`await` pool connect + migrate). Repositories keep their shape but read `db` from a tx context (below). | M |
| `packages/master/src/db/repositories/context.ts:6-15` | `RepoContext.db: Db`; repositories capture `db` once at construction | Replace with `db()` resolved per call from AsyncLocalStorage (the current tx, else the pool); this is the key enabler for nested transactions. | M |
| `packages/master/src/db/repositories/*.ts` (43 files, ~375 methods) | 374 sync terminals `.get()/.all()/.run()`; 91 `.returning()` in 33 files (mostly `.returning().get()`); 22 raw `db.all/get/run(sql…)` | Every method becomes `async`. `.get()` becomes `(await q)[0]`, `.all()` becomes `await q`, `.run()` becomes `await q`. Raw SQL goes through `db.execute()` (returns `{rows}`). drizzle's sqlite builders are thenable, so the `await` style can land first on SQLite. | L (4 tasks) |
| `.run().changes`: 65 uses in 36 files (e.g. `db/repositories/memory.ts:90`, `idempotency.ts:70`) | affected-row counts from better-sqlite3 `RunResult` | node-postgres `rowCount` (drizzle pg returns the `QueryResult`). Wrap it in a helper `changed(q)`. | S |
| 207 non-repository files, ~1,000 sync functions touching `repos.`/`db.` (top dirs: runs 175, tasks 120, projects 92, nodes 88, git 78, inbox 71, api 64, integrations 52, accounts 46) | services, route handlers, scheduler (`scheduler/service.ts`), jobs, events read repositories synchronously, often in getters and `.map()` callbacks | Async propagation up the call graph; sync callers of those (getters, `Array.filter` predicates, event listeners) need restructuring. 186 of the ~1,200 enclosing functions are already `async`. Transitive callers are not counted. | L (~14 tasks) |
| Direct drizzle outside repositories: `projects/export.ts:87-121`, `projects/import.ts:57`, `projects/template-service.ts`, `projects/config-sync.ts`, `integrations/legacy.ts:549` | `db.select()…get()/all()` on `MasterDatabase.db`; `SQLiteTable` generics | Same conversion; `SQLiteTable` becomes `PgTable` or a generic table type. | M |
| `packages/master/src/events/bus.ts:72-75`, `:160-180` | `atomic(fn: () => T)`: one transaction; events are delivered after the outermost commit; "`fn` must be synchronous" | `atomic(fn: () => Promise<T>)`. The depth/pending bookkeeping must be per async context, not per instance: with interleaving requests a shared `depth` would mix events of concurrent transactions. | M |
| `packages/master/src/db/index.ts:178-179`, `:210` | `transaction: <T>(fn: () => T) => T` = `sqlite.transaction(fn)()`; nested calls become savepoints | Async `transaction` that reuses the context tx (a savepoint via `tx.transaction`) when one is active. On SQLite an async transaction needs a **process-wide write mutex**: better-sqlite3 rejects promise-returning transaction functions, and any `await` inside BEGIN…COMMIT lets other requests' statements run inside the open transaction on the same connection. | L |
| Services calling services inside a transaction: `tasks/followups.ts:144-160` (`this.opts.tasks.create` in `db.transaction`), `inbox/service.ts:439` (`tasks.addNote` in `atomic`), `projects/import.ts:172` (`fill()` over many repositories), `nodes/service.ts:2355-2390` (tokens + nodes + `tokens.create`), `admin.ts:254`, `:285`, `app.ts:1097` (`syncLegacyIntegrations` in one transaction) | correct today because every repository writes on the one connection that holds the open transaction | Each needs the tx context; any repository or service that bypasses it (a captured `db`) breaks atomicity silently on PG. Add a test-mode assertion: "query outside the active tx while a tx is open". | L (part of the above) |
| Transaction pass-through options: `auth/service.ts:19`, `skills/service.ts:40`, `guards/service.ts:75`, `nodes/disk.ts:43`, `nodes/vram.ts:30`, wired in `app.ts:797`, `:814`, `:1494`, `:2129`, `:3534`, `:3547` | `transaction?: <T>(fn: () => T) => T` | Async signature. | S |
| `packages/master/src/db/data-migrations.ts:39`, `:152`, `:245` | data migrations `up(db)` are "synchronous, inside the migration's transaction" | Async `up`; the dry run becomes BEGIN…ROLLBACK on PG (§10). | M |
| `packages/master/src/doctor/local.ts:16`, `:131-140`; `packages/master/src/admin.ts:15`, `:197`, `:321-326` | local doctor and admin CLI open the DB file read-only next to a running master and build repositories on it | Open a PG connection from `VIBEM_DATABASE_URL`; this is simpler (no file and no WAL caveat). | M |
| `scripts/seed-ui.mjs:27-33` (+ ~65 more repository writes) | the e2e seed builds the UI fixture DB synchronously through the repositories | Top-level `await` per call; e2e against PG needs a per-worker database (`e2e/fixtures.ts:199`). | M |

Why not keep the API sync on PG? A synchronous PG bridge (worker thread + `Atomics.wait`) is possible, but it would
block the event loop on every network round trip, so it is not recommended.

## 2. Transactions, locking and single-writer assumptions

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/src/db/database.ts:68` | `busy_timeout = 5000`; no `BEGIN IMMEDIATE`/`behavior` anywhere, and no code retries on `SQLITE_BUSY` (only counted, `db/timing.ts:107-108`) | `statement_timeout`/`lock_timeout`; a retry wrapper for `40001` (serialization) and `40P01` (deadlock) around `transaction`. | M |
| `packages/master/src/tasks/service.ts:402-405` | test-run task choice + claim "atomically" via `db.transaction(() => this.select(...))`: safe only because the transaction is synchronous | `SELECT … FOR UPDATE SKIP LOCKED` on the candidate, or a CAS update (`WHERE status = 'review' AND claimed_by IS NULL`) with a retry. | M |
| `packages/master/src/errors.ts:31-36` + 16 `checkVersion(` sites (`tasks/service.ts:2452`, `automations/service.ts:217`, `config/service.ts:574`, `:806`, `git/providers.ts:335`, `nodes/service.ts:2125`, `pipelines/service.ts:184`, `skills/service.ts:185`, …); `api/register.ts:242` | If-Match: the version is read, compared in JS, then `update … WHERE id = ?` with `version = version + 1` (`db/repositories/context.ts:37-38`); no `version` in the `WHERE` | Lock the row (`FOR UPDATE`) when reading inside the tx, or move the check into the `WHERE` (`AND version = $expected`, 0 rows means 409). 27 tables carry `version`. | M |
| `packages/master/src/db/repositories/tasks.ts:102-110` | task key: `UPDATE projects SET task_counter = task_counter + 1 … RETURNING` in the task-insert transaction | Portable: the row lock serializes concurrent creates per project. | S |
| `packages/master/src/db/repositories/jobs.ts:172-180`; `jobs/service.ts:423-437` | job claim = compare-and-set `transition(id, ['queued'], …)` `UPDATE … WHERE status IN (…) RETURNING` | Portable (the UPDATE re-checks the predicate after a lock wait). `runnable()` + claim per job is fine; `FOR UPDATE SKIP LOCKED` would be optional. | S |
| `packages/master/src/projects/service.ts:247-249` | `uniqueSlug(…, s => projects.getBySlug(s) !== undefined)` then insert, inside a transaction | Concurrent creates can both pick the same slug and the unique index raises `23505`: catch it and retry. Same read-then-insert pattern: `nodes/service.ts:2360` (`getByName` → create), `git-providers.ts:61-72` (`setDefault`). | M |
| `packages/master/src/nodes/service.ts:2355-2358` | join token single-use: `apiTokens.delete(id)` without checking the deleted count | `DELETE … RETURNING`/`rowCount = 1` check, else 401 (two concurrent joins could both pass). | S |
| `packages/master/src/db/schema.ts:792`, `packages/master/src/db/repositories/system.ts:285`, `packages/master/src/events/outbox.ts:138`, `packages/master/src/events/bus.ts:207` | `events.seq` AUTOINCREMENT is the outbox/WS resume cursor (`seq > cursor`) | PG sequences are assigned at insert, not at commit: a later seq can commit first, and a consumer that advances past it skips the earlier one for good. Options: serialize event inserts (an advisory xact lock in `events.append`), or read only up to a "safe" seq (`pg_snapshot_xmin`) / with a short settle lag. | M |
| `packages/master/src/db/repositories/system.ts:587-592`, `idempotency.ts:35-55` | outbox cursors and idempotency keys: upserts `ON CONFLICT DO UPDATE` | Portable. The idempotency get→handle→put race exists today too (no in-flight marker). | S |
| `packages/master/src/server.ts:54`, `:208`; `packages/master/src/lock.ts:1-30` | single master guaranteed by lock files next to the DB file (`<db>.lock`) | With a network DB two masters on two hosts can share one database: add `pg_try_advisory_lock(<const>)` on a dedicated session for the master's lifetime. | S |
| `packages/master/src/scheduler/service.ts:240-252`; `packages/master/src/jobs/service.ts:359` | in-process guards (`this.running` promise, `this.active`) around read-then-start passes | Still valid with one master (above). Note that more awaits inside a pass widen the windows in which events change state. | S |
| `packages/master/src/dbmaint/service.ts:276`, `:305-309` | admin SQL write in a transaction; dry run = run and throw to roll back | Same on PG (`BEGIN; …; ROLLBACK`), via a dedicated client. | S |

## 3. PRAGMAs, connection setup and maintenance

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/src/db/database.ts:62-69` | `journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`, `synchronous = NORMAL`; files chmod 0600 incl. `-wal`/`-shm` (`:56-65`) | PG: none of these (FKs are always enforced). Pool size, `application_name`, `statement_timeout`, TLS options and a connection URL from env/secret instead. | S |
| `packages/master/src/db/database.ts:169-197`, `:202-210` | migrations batch with `foreign_keys = OFF` and a `PRAGMA foreign_key_check` diff (VM-1269) | Not needed on PG (no rebuild migrations); drop it on the PG path. | S |
| `packages/master/src/db/scrub.ts:13-26` | `secure_delete = ON`, `DELETE FROM idempotency_keys`, `VACUUM` on a backup copy | `pg_dump --exclude-table-data=idempotency_keys`. | S |
| `packages/master/src/dbmaint/sql-guard.ts:1-180`; `packages/master/src/dbmaint/service.ts:216-236` | SQL console guard: PRAGMA allowlist, refuses ATTACH/VACUUM/transaction control, uses better-sqlite3 `stmt.readonly`/`reader` | A PG guard: run reads in `BEGIN READ ONLY`, refuse `SET`/`COPY`/`DO`/`CREATE EXTENSION`/transaction control/multiple statements; column names from the result `fields`. | M |
| `packages/master/src/dbmaint/service.ts:113-114`, `:126-134`; `packages/master/src/doctor/live.ts:39-46`; `packages/master/src/backups/snapshot.ts:342` | `VACUUM INTO` copies, `integrity_check`, `quick_check`, `foreign_key_check` | No integrity pragma: `amcheck` (an extension) or drop the check on PG; copies via `pg_dump` (§10). | M |
| No `wal_checkpoint`, `incremental_vacuum` or `optimize` calls anywhere | — | Autovacuum covers it; optionally surface `pg_stat_user_tables.n_dead_tup`. | — |

## 4. Raw SQL fragments with SQLite-only syntax

Portable and unchanged: `coalesce`, `CASE`, `excluded.<col>` in upserts, `count(*)`, `min()`, `substr`, `||`,
`lag() OVER`, `version + 1`.

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/src/db/repositories/jobs.ts:102`, `tasks.ts:275` | `.limit(x ?? -1)` (SQLite: no limit) | Omit `.limit()` when there is none (PG rejects a negative LIMIT). | S |
| `packages/master/src/db/repositories/runs.ts:166` | `sum(json_extract(usage, '$.input'))` | `sum((usage->>'input')::numeric)` (jsonb) or a dialect helper `jsonNum(col, path)`. | S |
| `packages/master/src/db/repositories/system.ts:287` | `coalesce(json_extract(data,'$.change'),'')` | `data->>'change'`. | S |
| `packages/master/src/db/repositories/system.ts:275`, `:283` | `substr(type,1,n) = 'x.'` prefix tests | Portable; `LIKE 'x.%'` (escaped) would use an index on both. | S |
| `packages/master/src/db/repositories/tasks.ts:311` | `EXISTS (SELECT 1 FROM json_each(depends_on) WHERE json_each.value = ?)` | `depends_on @> to_jsonb(?::text)` (jsonb, GIN-indexable) or `jsonb_array_elements_text`. | S |
| `packages/master/src/db/repositories/usage-insights.ts:99-102`, `:164-165`, `:177-179`, `:251` | `json_extract(...,'$.requests.memory_mb')`, `json_array_length`, `json_extract(task_ids,'$[0]')`, `FROM runs r, json_each(r.task_ids) j`, `lag(json_extract(...))` | `#>>'{requests,memory_mb}'`, `jsonb_array_length`, `task_ids->>0`, `jsonb_array_elements_text(r.task_ids) AS j(value)`. | M |
| `packages/master/src/db/repositories/usage-insights.ts:108-119` | `SELECT … r.project_id, r.mode, … GROUP BY u.run_id, u.model` (bare columns outside GROUP BY) | PG error: add the columns to `GROUP BY` (or `max()`/`any_value()`). | S |
| `packages/master/src/db/repositories/usage-insights.ts:163-168`; `search.ts:163-164` | derived tables without an alias (`FROM (…) WHERE`) | Add an alias (required before PG 16). | S |
| `packages/master/src/db/repositories/usage-insights.ts:237`, `:249`; `usage.ts:117-120` | `substr(hour,1,10)` / `substr(minute,1,13) \|\| ':00:00.000Z'`: bucketing ISO text | Portable while timestamps stay text (§5); with timestamptz it becomes `date_trunc`. | S |
| `packages/master/src/db/repositories/nodes.ts:397`, `:440`, `:445`, `:450`; `master-samples.ts:33`; `db-samples.ts:66`; `account-samples.ts:32-33` | scalar 2-arg `max(a, b)` inside upserts (with a `coalesce` dance for NULLs) | `greatest(a, b)` (it already ignores NULLs, so the `coalesce` can go); a `greatest()` helper per dialect. | S |
| `packages/master/src/db/repositories/idempotency.ts:69` | `instr(response, 'vbm_') > 0` | `strpos(response::text, 'vbm_') > 0`. | S |
| `packages/master/src/db/repositories/search.ts:38-73`, `nodes.ts:326` | `sql\`1\``/`sql\`0\`` as predicates (8) | `true`/`false` (PG refuses an integer in WHERE). | S |
| `packages/master/src/db/repositories/git-providers.ts:64` | `is_default = 1` | `is_default = true` / `eq(col, true)`. | S |
| `packages/master/src/db/repositories/search.ts:29`, `:67` | `char(n)` in `snippet()`, `alias.rowid IN (SELECT rowid …)` | `chr(n)`, PK join (§7). | S |
| `packages/master/src/dbmaint/service.ts:193` | `WHERE typeof(col) = 'text'` (secret scan over all text columns via `PRAGMA table_info`) | `information_schema.columns` with `data_type IN ('text','jsonb')`; there is no per-value type. | S |
| `packages/master/src/db/migration-guards.ts:40-75` | guard queries with `json_extract`, `json_array_length`, `\|\|` | Only for the SQLite journal (`0119_drop_environments`); not needed on a fresh PG baseline. | S |
| `packages/master/src/db/repositories/usage-insights.ts:209`, `:225`; `usage.ts:86`, `:103`; `nodes.ts:397`; `master-samples.ts:33` | `sql.raw` of internal identifiers (table/column names from code) | Portable; identifiers are lowercase, so no quoting issue. | — |

## 5. Column types: JSON, booleans, timestamps, ids

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/src/db/schema.ts:126` (`json<T>()` = `text({mode:'json'})`), ~119 columns; defaults `sql\`'{}'\``/`'[]'` (`:457-468`, `:498`, `:554`, `:1037-1057`) | arrays/objects as JSON text, parsed by drizzle | `jsonb` (`pg-core jsonb().$type<T>()`); defaults `'{}'::jsonb`. jsonb drops duplicate keys and reorders keys, and text comparisons of JSON stop working (e.g. `environment_ids NOT IN ('[]','')`, `migration-guards.ts:66`). | M |
| Raw-SQL rows bypass drizzle's mapping: `usage-insights.ts:76`, `:120` (`parseIds(r.task_ids)` = `JSON.parse` of text) | raw rows carry JSON as strings and booleans as 0/1 | With jsonb, node-postgres returns parsed objects and real booleans: check each `db.all<…>(sql…)` mapper (22 raw queries). | S |
| `packages/master/src/db/schema.ts:127` (`bool()` = `integer({mode:'boolean'})`), 30 columns | 0/1 integers | `boolean`. Raw SQL comparing with 1/0 (`git-providers.ts:64`) and data copies need care. | S |
| 110 `*_at` `text` columns (39 nullable); `ctx.now()` = ISO string (`db/index.ts:204`); 262 `toISOString()`; 55 JS `<`/`>` and 22 `localeCompare` on `_at` strings; 19 drizzle `lt/lte/gt/gte` on `_at` columns | timestamps are fixed-width UTC ISO text; ordering and range filters are string compares | **Recommended: keep `text`** (a straight port, same ordering). `timestamptz` would return `Date`s through every repository and the shared zod types (string), with `toISOString` normalisation: a large change for no functional gain. If text stays, columns need `COLLATE "C"` (or a C-collated DB), see §12. | S (text) / L (timestamptz) |
| `packages/master/src/db/schema.ts` 41 `real(` columns (sample sums, costs) | SQLite REAL = 8-byte double | drizzle pg `real` is **float4**: map to `doublePrecision`, or sums and costs lose precision. | S |
| `packages/master/src/db/schema.ts:1264-1265` (`file_bytes`, `wal_bytes`), `:1644` (`artifacts.size`), `:1590-1593`, `:1618-1621` (token counters), `:1671` (`ms`) | SQLite INTEGER is 64-bit | pg `integer` is int4 (max 2.1e9): use `bigint({mode:'number'})` for bytes, sizes and token sums. | S |
| `packages/master/src/db/schema.ts:792`, `:1309`, `:1506`, `:1566`, `:1811` | `integer().primaryKey({autoIncrement:true})` (events, logs) | `bigserial`/identity; the outbox caveat is in §2. | S |
| ids: `text` ULIDs (`db/ids.ts`); 37 `asc/desc(<table>.id)` tie-breakers | byte order equals time order | Portable with C collation (ULID alphabet is `[0-9A-Z]`). | S |
| Aggregates typed `sql<number>\`count(*)\`` (`jobs.ts:189`, `runs.ts:158`, `tasks.ts:300`), `sum()`s (`artifacts.ts:52`, `usage-insights.ts:112-115`) | SQLite returns JS numbers | `count`/`sum(bigint)` come back as **strings** (int8/numeric) in node-postgres: add `.mapWith(Number)` or `::int`/`::float8`, or set a global type parser. | S |

## 6. Upserts, RETURNING and insert-or-ignore

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `onConflictDoUpdate`: 19 sites in 11 files (`account-samples.ts:28`, `auth.ts:41`, `db-samples.ts:60`, `idempotency.ts:52`, `master-samples.ts:75`, `nodes.ts:254`, `:434`, `pipeline-runs.ts:102`, `schedules.ts:138`, `:193`, `system.ts:56`, `:89`, `:138`, `:326`, `:591`, `:627`, `usage.ts:90`, `:108`, `integrations/legacy.ts:232`) | `INSERT … ON CONFLICT(target) DO UPDATE SET … excluded.x` | Portable through drizzle pg (same API, `excluded` works). The targets must be unique constraints/indexes in the PG schema too. | S |
| `onConflictDoNothing`: `auth.ts:31`, `automations.ts:107`, `system.ts:398`, `pipeline-runs.ts:117` | insert-or-ignore | Portable. | S |
| `.returning()`: 91 in 33 files, almost all `.returning().get()` | single row back | `.returning()` returns an array: `[0]`. Part of the §1 conversion. | S |
| `packages/master/src/db/repositories/search.ts:190-191` | raw `INSERT … ON CONFLICT(run_id) DO UPDATE SET seq = excluded.seq` | Portable. | — |
| `packages/master/src/db/repositories/nodes.ts:308` | multi-row `.values(lines.map(…))` | Fine below PG's 65,535 bind parameters (log batches are small); `IN` lists are already chunked at 500 (`usage-insights.ts:126`, `:173`, `:192`, `:207`, `:223`). | — |

## 7. Full-text search (FTS5)

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/drizzle/0011_memory_fts.sql` (3 triggers), `0012_search_fts.sql:3-40` (`tasks_fts`, `inbox_fts`, 6 triggers), `0067_transcripts_fts.sql:5-18` (`transcripts_fts` + `transcript_index`, 1 trigger) | FTS5 virtual tables, `tokenize='unicode61 remove_diacritics 2'`, trigger-synced with the base tables | Generated `tsvector` columns (`setweight(to_tsvector('simple', unaccent(title)),'A') \|\| …`) with GIN indexes on `tasks`, `inbox_items`, `memories`; no triggers needed. `unaccent` is a contrib extension (needs `CREATE EXTENSION`). The language config is `simple`, since English stemming would differ from today. | M |
| `packages/master/src/db/repositories/search.ts:182-213` | transcript index: master inserts rows into `transcripts_fts` per entry | A plain table `transcript_text(run_id, seq, text, tsv tsvector GENERATED …)` + GIN index. | S |
| `packages/master/src/db/repositories/memory.ts:101-108` (`ftsQuery`: `"word"*` AND terms), `:126-135` (`ftsTerms`), `api/search.ts:60` (`terms.join(' OR ')`) | FTS5 query strings | `to_tsquery('simple', 'word:* & …')` / `\|` built from the same words (escape `:&\|!()'`). | S |
| `packages/master/src/db/repositories/search.ts:101-137`, `memory.ts:71-75` | `bm25(tbl, 0.0, 10.0, 10.0, 1.0, 2.0, 5.0)` per-column weights, `ORDER BY rank` (ascending = best) | `ts_rank_cd(tsv, q, '{D,C,B,A}' weights)` descending. Only 4 weight classes: tasks have 5 weighted columns (key 10, title 10, labels 5, acceptance 2, description 1), so key and title share A. **Ranking will differ** (no bm25 length normalisation): re-baseline the search tests. | M |
| `packages/master/src/db/repositories/search.ts:27-30` | `snippet(tbl, -1, char(U+E000), char(U+E001), '…', 12)` | `ts_headline('simple', text, q, 'StartSel=…, StopSel=…, MaxWords=12, MinWords=…')`. It works on the raw text (slower), and the "best column" choice (`-1`) has to be done by hand. | M |
| `packages/master/src/db/repositories/search.ts:61-73` | any-words coverage: `alias.rowid IN (SELECT rowid FROM fts WHERE fts MATCH term)` summed per term | `(tsv @@ to_tsquery(term))::int + …` on the row itself, which is simpler. | S |
| `packages/master/src/db/repositories/search.ts:154-171` | counts capped by `LIMIT ${SEARCH_COUNT_CAP}` in a sub-select | Portable (add the alias). | S |

## 8. Introspection, statistics and timing

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `sqlite_master`/`sqlite_schema`: `db/database.ts:123`, `db/migration-guards.ts:12`, `db/data-migrations.ts:189`, `db/scrub.ts:18`, `dbmaint/service.ts:180`, `dbmaint/stats.ts:232`, `:241` | table lists | `information_schema.tables` / `pg_class`. | S |
| `PRAGMA table_info`: `db/migration-guards.ts:16`, `db/data-migrations.ts:200`, `dbmaint/service.ts:187` | column lists, PK detection | `information_schema.columns` / `pg_index`. | S |
| `packages/master/src/dbmaint/stats.ts:201-211` | `page_size`, `page_count`, `freelist_count`, `journal_mode`, `-wal` file size | `pg_database_size()`, dead tuples (`pg_stat_user_tables`), and WAL position (`pg_current_wal_lsn`) where allowed. The UI and the shared schema have SQLite fields: `packages/shared/src/schemas/db-stats.ts:96-118` (`wal_bytes`, `journal_mode`, `page_count`, `freelist_pages`) and `packages/web/src/pages/settings/DatabaseCard.tsx:304`. Make these fields dialect-optional. | M |
| `packages/master/src/dbmaint/stats.ts:217-252` | per-table bytes from `dbstat` (full page walk every 15 min), row counts by `count(*)` per table | `pg_total_relation_size(oid)` + `reltuples`/`n_live_tup`: cheaper, no page walk. | S |
| `packages/master/src/db/repositories/db-samples.ts:60-69`; `schema.ts:1264-1265` | history of file/WAL/page/freelist sizes | Reuse the columns with PG meanings, or add a `dialect` column; bigint for bytes. | S |
| `packages/master/src/dbmaint/health.ts:11`, `:44-63` | health checks `wal` (MB) and `lock_failures` ("SQLITE_BUSY") | `wal` has no direct analogue (n/a on PG, or replication lag); `lock_failures` becomes the count of 40001/40P01/55P03 errors plus `pg_stat_database.deadlocks`. Config keys: `packages/shared/src/config/schema.ts:1315`, `:1904`. | S |
| `packages/master/src/db/timing.ts:1-13`, `:107-108`, `:127-143`, `:168-190` | wraps better-sqlite3 `prepare`/`transaction`; uses `stmt.readonly`; write-lock hold time = outermost transaction | Wrap the pg client `query` (or drizzle's logger plus a timer). "Write transaction = lock hold" no longer holds (MVCC, row locks): report transaction durations, and offer `pg_stat_statements` when installed. | M |
| `packages/master/src/app.ts:1628`, `:3243` | `db.sqlite.memory ? ':memory:' : db.sqlite.name`; `sqliteFacts(db.sqlite)` for the doctor | Pass dialect + redacted URL; a PG doctor check (`SELECT 1`, version, migrations). | S |

## 9. Migrations

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/drizzle.config.ts` (`dialect: 'sqlite'`); `packages/master/src/db/schema.ts:13-23` (imports `sqliteTable` etc. from `drizzle-orm/sqlite-core`) | one schema, one dialect | drizzle 0.45 has **no dialect-neutral schema**: `pg-core` tables are separate objects with different column builders. Options: (a) a hand-kept `schema.pg.ts` twin plus a parity test that compares tables, columns, nullability, defaults and indexes of both, (b) a small in-repo DSL that generates both. Recommendation: (a) with a strict parity test. Repositories import tables from one module whose type is the union, so drizzle's types must line up (`SQLiteColumn` is imported in `nodes.ts:18`, `master-samples.ts:7`; `SQLiteTable` in `projects/export.ts:10`, `import.ts:14`). | L |
| `packages/master/drizzle/*.sql`: 128 files, all with backtick quoting, `integer`/`text`/`real` DDL; `meta/_journal.json` | SQLite DDL history | Not portable. Start PG at a **baseline** = the current schema generated by drizzle-kit `dialect: 'postgresql'` into `drizzle-pg/`, plus hand-written FTS DDL. From then on every schema change produces two migrations (two `db:generate` scripts) and must land in both journals in the same commit. | M (baseline) + ongoing S per change |
| `packages/master/drizzle/0002_versions.sql:1-19` (only `__new_` table rebuild + `PRAGMA foreign_keys`); `packages/master/src/db/migration-rebuild.test.ts` | drizzle-kit's SQLite rebuild pattern for ALTERs SQLite cannot do | PG ALTERs in place; no rebuilds. | — |
| Data in migrations: 10 files with `INSERT/UPDATE/DELETE`; `json_extract` in `0033_repo_provider_access.sql:2`, `0113_run_usage.sql`, `0126_project_created_by.sql` | backfills | Not replayed on PG (the baseline starts from the current shape); new backfills have to be written per dialect. | — |
| `packages/master/src/db/database.ts:99-114`, `:137-148`, `:156-199` | own migrator (VM-455): hash/`when` matching, out-of-order apply, `__drizzle_migrations` table, one transaction | Reusable on PG (DDL is transactional on PG too); point it at `drizzle-pg/` and the PG client. drizzle's PG migrator uses schema `drizzle.__drizzle_migrations`, so keep the own table name for one code path. | M |
| `packages/master/src/db/migration-guards.ts:89-91` | guard for `0119_drop_environments` | SQLite-only; guards become per-dialect maps. | S |
| `packages/master/src/db/data-migrations.ts:64-75` (1 data migration: integrations, VM-819) | infrastructure data migration with backup first | Async `up`; PG backup via `pg_dump` (§10). On a PG baseline created after it, mark it applied at creation. | S |
| `scripts/migrations-check.mjs:1-30` | journal order, numbering, stray files (one folder) | Check both folders, plus "a change to `schema.ts` without a matching change in `schema.pg.ts` and both journals" in the gate. | S |
| `packages/master/package.json:23-24` | `db:generate`, `db:check` (drizzle-kit) | `db:generate:sqlite` / `db:generate:pg` + two configs. | S |

## 10. Backup, restore, copies and files

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/src/backups/snapshot.ts:5`, `:39`, `:46`, `:150-159` | full backup = better-sqlite3 online `.backup()` to `vibemachine.db` + `scrubDatabaseCopy` | `pg_dump -Fc --exclude-table-data=idempotency_keys` (needs `pg_dump` in the image, matching the server's major version), or an app-level logical dump (JSON/COPY per table), which is version-independent and testable. The manifest gains a `db.kind`. | M |
| `packages/master/src/backups/snapshot.ts:330-405` (restore: checksum, `integrity_check` at `:340-343`, moves `-wal`/`-shm` aside at `:361`, copies the file at `:382`) | `vibem-master restore` with the master stopped | `pg_restore --clean` into the configured DB (or a fresh one), with the "refuse a non-empty DB unless forced" logic on the DB instead of the data dir. | M |
| `packages/master/src/db/database.ts:267-291` | `VACUUM INTO` copy before pending migrations (keep 5) | PG DDL is transactional, so a failed batch rolls back. Before data-changing migrations, take `pg_dump` or skip with a logged note (an owner decision). | S |
| `packages/master/src/dbmaint/service.ts:102-124` | `/admin/db/backup`: `VACUUM INTO` + scrub before SQL writes/repairs | Same `pg_dump` path, or (cheaper) only for SQL writes: a pre-image of the affected rows. | M |
| `packages/master/src/db/data-migrations.ts:232-258` | dry run: `.backup()` to a temp file, migrate the copy, diff `rowid` snapshots (`:205`) | PG: `BEGIN; run pending; diff; ROLLBACK` on one connection; snapshot by primary key instead of `rowid`. | M |
| `packages/master/src/admin.ts:197`; `packages/master/src/doctor/local.ts:130` | read-only file opens (`fileMustExist`) | URL-based connection; read-only through `SET default_transaction_read_only`. | S |
| `packages/master/src/projects/export.ts:135`, `:242-246` | the project archive records `migration` = SQLite journal tag | Use a dialect-neutral schema version (e.g. the shared migration count/tag of the SQLite journal, kept in step). Rows are exported through drizzle, so values are already typed. | S |
| ATTACH: no real use (all 17 hits are `attachments` words, the sql-guard and its tests) | — | — | — |
| `scripts/native-install-it.sh:145`, `:392`; `scripts/backup-it.sh`; `docker-compose.yml` | installs check for `vibemachine.db` in the data dir | PG installs: a compose `postgres` service (`vibem-` name, memory limit), `VIBEM_DATABASE_URL`, and the install/backup ITs per dialect. | M |
| New, not in the tree: SQLite→PG data copy | — | `vibem-master migrate-db --to postgres://…`: copies table by table in FK order, converts 0/1→bool and JSON text→jsonb, resets sequences, verifies counts. SQLite's loose typing may surface bad rows. | M–L |

## 11. Tests

| file:line | what | Postgres change | effort |
|---|---|---|---|
| `packages/master/test/db.ts:13-15` (`memoryDb()` = `createMasterDatabase({path:':memory:'})`) | a fresh in-memory DB with all 128 migrations per test: 335 test files use `memoryDb(`, 10 more `path: ':memory:'`, 16 use file DBs (`outbox.test.ts:17`, …) | PG: one database per vitest worker, created from a migrated template (`CREATE DATABASE … TEMPLATE`), plus `TRUNCATE … RESTART IDENTITY CASCADE` or a per-test schema between tests. The planned SQLite template DB (`docs/research/UNIT-TEST-AUDIT.md:178`, `:217`) fits the same seam. | M |
| 350 test files with 4,337 `repos.x.y(` calls; 192 files build the app | sync assertions on repository results | `await` everywhere: mostly a codemod (`repos.a.b(` → `await repos.a.b(`, test callbacks `async`), with manual fixes for `.map`/`expect(() => …).toThrow` patterns. | L (~6–8 tasks) |
| 8 tests import `better-sqlite3` (`backups/snapshot.test.ts`, `db/data-migrations.test.ts`, `db/database.test.ts`, `db/migration-rebuild.test.ts`, `db/timing.test.ts`, `dbmaint/service.test.ts`, `dbmaint/sql-guard.test.ts`, `test/backup-restore-force-node.test.ts`); 17 call `.sqlite.prepare/exec/pragma` | SQLite internals | Keep them SQLite-only; write PG counterparts for backup, migrations, timing and the SQL guard. | M |
| `vitest.config.ts:14-21`; gate `scripts/gate.sh`; `scripts/it-services.mjs` | one suite, one dialect | A `VIBEM_TEST_DB=postgres` mode: a light `vibem-test-postgres` (≤ 256 MB, port 3101–3119) from the it-services kit, a CI job for the PG run, and on the 8 GB board PG runs outside the default gate. | M |

## 12. Other SQLite-only behaviour

| file:line | what | Postgres change | effort |
|---|---|---|---|
| text ordering/comparison everywhere (ISO timestamps, ULIDs, keys, `orderBy(asc(name))`, e.g. `accounts.ts:97`, `milestones.ts:72`) | SQLite compares text bytewise (BINARY) | PG uses the DB collation (e.g. `en_US.UTF-8` ignores punctuation at the first level and mixes case). Create the DB with `LC_COLLATE 'C'`, or give text columns `COLLATE "C"`, to keep today's order and range semantics. | S |
| `packages/master/src/db/repositories/inbox.ts:156`, `pipeline-runs.ts:152` | `LIKE 'prefix%'`; SQLite LIKE is ASCII case-insensitive | PG LIKE is case-sensitive. Both inputs are case-exact (ULID prefix validated uppercase; pipeline keys), so behaviour is the same. Escape `%`/`_` in `pipeline-runs.ts:152` on both. | S |
| NULL ordering: `jobs.ts:124` (`desc(ended_at)`, nullable; the only explicit timestamp ordering on a nullable column found, the others such as `automations.ts:140` and `diagnoses.ts:31` are NOT NULL); any other `asc/desc` on a nullable column | SQLite sorts NULLs first ascending and last descending; PG is the opposite | Add `NULLS FIRST/LAST` where it matters (drizzle `sql\`… nulls last\``). `tasks.ts:269` already orders NULL explicitly. | S |
| `LIMIT`/`OFFSET` without a total order, ties broken by rowid | SQLite returns insertion order in practice | Most queries add `id`/`seq` tie-breakers (37 `asc/desc(<t>.id)`); audit the remaining `.orderBy` with a non-unique key. | S |
| Type affinity: SQLite accepts any value in any column (`dbmaint/service.ts:193` scans `typeof(...) = 'text'`) | loose typing | PG rejects wrong types: a data copy may find rows SQLite stored loosely (e.g. numbers in text columns). | S |
| `CHECK` constraints and partial indexes: `schema.ts:212`, `:723-727`, `:755`, `:770`, `:1070` | `check(...)`, `uniqueIndex().where(sql…)` | Portable (pg-core has both). | S |
| Process model: `admin.ts:96-101` (CLI writes next to a running master through WAL), `server.ts:208` (lock files) | file-local coordination | Network DB: the advisory lock (§2); admin commands connect like any client. | S |
| Integer division, `GLOB`, `datetime`/`strftime`, `group_concat`, `iif`, `printf`, `randomblob`, `lastInsertRowid`, `iterate()` (except `dbmaint/service.ts:195`, `:256`) | not used in master SQL | — | — |

## Totals and effort

Counts (non-test `packages/master/src`): 488 files; 207 touch the DB outside repositories (~1,000 sync functions);
43 repository files (~375 methods, 374 sync terminals, 91 `returning`, 65 `.changes`); 158 transaction/atomic
blocks; 176 `sql\`` fragments in 21 files (~25 SQLite-only spots); 4 FTS tables, 7 triggers; 12 files importing
`better-sqlite3`; 70 tables (~119 JSON, 30 boolean, 110 timestamp-text, 41 real columns); 128 migrations.
Tests: 496 files, 350 with 4,337 repository calls.

Run-sized tasks (one agent run of a few hours each):

| # | work | tasks |
|---|---|---|
| 1 | Async DB facade: `RepoContext.db()` from AsyncLocalStorage, async `transaction` with savepoints, a SQLite write mutex, async `EventBus.atomic` with per-context pending events, a "query outside the active tx" assertion | 2–3 |
| 2 | Repositories to async (43 files), still on SQLite | 4 |
| 3 | Services, routes, scheduler, jobs and events to async, by domain (runs, tasks, projects, nodes, git, inbox, api, integrations, accounts, the rest) | 12–16 |
| 4 | Tests to async (codemod + fixes), seed script, e2e fixtures | 6–8 |
| 5 | `schema.pg.ts`, parity test, PG baseline migration, dual drizzle-kit config, migrator on PG, `migrations-check` for two journals | 3 |
| 6 | Raw SQL dialect helpers (`jsonGet`, `jsonEach`, `greatest`, `strpos`, booleans, no-limit, aggregate casts) and porting §4/§5 | 2 |
| 7 | FTS on PG (tsvector + GIN, `unaccent`, query builder, `ts_rank` weights, `ts_headline`, transcript table), search tests re-baselined | 2–3 |
| 8 | Concurrency hardening: task claim, If-Match in `WHERE`, unique-violation retries, serialization/deadlock retry, outbox seq ordering, master advisory lock | 3 |
| 9 | dbmaint/stats/health/timing/doctor/SQL console on PG; dialect-optional DB stats in shared + web | 3 |
| 10 | Backup/restore/pre-migration copy/data-migration dry run on PG (`pg_dump` or logical dump), image tools | 2–3 |
| 11 | Test infrastructure on PG (per-worker template DB, `vibem-test-postgres`, CI job), compose/install/env (`VIBEM_DATABASE_URL`) | 2–3 |
| 12 | SQLite→PG data copy command + IT | 2 |
| 13 | SPEC/API/DECISIONS, docs, release notes | 1 |
| | **Total** | **~45–60** |

The sync→async conversion (rows 1–4, ~25–30 tasks) is behaviour-preserving on SQLite and can merge on its own. Until
it is complete, the PG work (rows 5–12, ~20–25 tasks) cannot run end-to-end. After the port, the lasting cost is that
every schema change is written twice and the suite runs on two dialects.
