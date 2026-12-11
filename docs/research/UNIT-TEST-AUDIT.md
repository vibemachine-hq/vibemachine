# Unit test audit: workers reused, one migrated DB, fewer real worlds (VM-1478)

Research for task VM-1478 (owner request 2026-12-10, global controller chat; milestone M12). Measured on develop
`42df149b` (2026-12-10) in research run 01M9G6AP on the steamdeck node, and from the GitHub Actions logs of the CI and
Nightly runs of 2026-12-09/10. Execution tasks: VM-1489 … VM-1498 (§6).

## 1. Question

The unit test step (`pnpm test` = vitest via `scripts/test-rerun.mjs`) is now the slowest step of the gate: **911 s**
in Nightly 48545735067 (of a 29 min Nightly; e2e took 525 s after the VM-1409 slimming), 611–674 s in the CI runs on
`main`. The owner asked to:

1. measure per package and per file (vitest JSON) on GitHub and on steamdeck and find the slow tail (files > 20 s; real
   servers, containers, sleeps, timeouts in unit tests);
2. name what runs serially today and what can run in parallel safely, including sharding across parallel GitHub jobs;
3. classify the suite KEEP / MERGE / DELETE / SPEED-UP per file group with a one-line reason;
4. set a target (e.g. test step ≤ 5 min on GitHub and with the board's worker count) and file the execution tasks in
   M12, one session each, with expected savings.

## 2. Current state

### 2.1 How the suite runs

- **One vitest run for the whole repo.** Root `vitest.config.ts:15` includes `packages/*/src/**/*.test.{ts,tsx}`,
  `packages/*/test/**/*.test.{ts,tsx}` and `scripts/**/*.test.mjs`: **970 files, 11 822 tests** (179 skipped; 46 files
  skip themselves: 42 `*.it.test.ts` integration suites without their `VIBEM_IT_*` variables, plus opt-in soak and
  real-provider files). There are no
  per-package runs and no vitest projects.
- **Pool `forks`, isolation on (vitest's default)** (`vitest.config.ts:17`): vitest spawns **a fresh child process per
  test file** and evaluates the file's whole module graph in it. vitest itself reports it at the end of every run:
  `Isolate 970 workers spawned · ~399ms startup each` and `Import 2122 modules were evaluated 5609 times · 800.72s
  total, 34% of tracked time` (GitHub CI 48565401270). A master API test imports `packages/master/src/app.ts`
  (270 imports, ~135k lines of master sources), so every such file pays the import again.
- **Workers**: `maxWorkers` = `VIBEM_TEST_WORKERS` or the run's CPUs (`scripts/test-workers.mjs`, VM-530/VM-1041):
  4 on GitHub's runner (public repos: 4 CPUs, 16 GB), 8 in a steamdeck test run, 3 on the 8 GB board.
- **Inside a file everything is serial** (vitest's default; no `describe.concurrent` anywhere), files run in parallel
  across the workers. `fileParallelism`, `singleFork`/`singleThread` and `sequence.concurrent` are not set (no hit for
  them in the tree).
- **File order**: vitest's `BaseSequencer.sort` (`node_modules/vitest/dist/chunks/index.ER9afepi.js:7911`) runs the
  slowest files first *when its results cache exists* (`node_modules/.vite/vitest/…/results.json`), else the biggest
  files first. GitHub jobs and VibeMachine runs start from a fresh checkout, so they never have the cache: the
  ordering is by file size, and a small but slow file starts last.
- **Timeout** 15 s per test (`vitest.config.ts:22`, VM-530: sub-second tests timed out under full load).
- **Rerun**: `scripts/test-rerun.mjs:120` reruns only the failed files once, serially after the first run (flaky
  report, VM-530). `rerunOptions()` already drops `--shard` (`scripts/test-rerun.mjs:53`), so a sharded first run is
  supported.
- **Gate**: `scripts/gate.sh:42-58` runs install, files, format, lint, typecheck, **test**, licence, secrets,
  public-tree, migrations, build, e2e **one after another**. GitHub runs the gate as **one job**: `Gate`
  (`.github/workflows/ci.yml:29`, 45 min timeout) and `Nightly gate` (`.github/workflows/nightly.yml:69`, 150 min).
- **Test DBs**: `memoryDb()` (`packages/master/test/db.ts:13`) opens `:memory:` and runs all **128 migrations** each
  time (`runMigrations`, `packages/master/src/db/database.ts:161`; `readMigrations` also re-reads and hashes the 128 SQL
  files). Most master API tests do this plus `buildApp()` in `beforeEach`, i.e. **per test** (of the 207 files that call
  `buildApp`, only 15 build it once in `beforeAll` alone). Measured on steamdeck, idle: `memoryDb()` **140 ms** (389 ms with 8 workers busy), `buildApp()`
  **133 ms**; a copy of a migrated DB via better-sqlite3 `serialize()` + `new Database(buffer)` takes **0.2 ms**. The
  suite opens **2 554** migrated in-memory DBs (counted in run T, §3).

### 2.2 Measured wall time of the test step

| where | workers | wall | notes | source |
|---|---:|---:|---|---|
| GitHub CI on `main` | 4 | 623 s | tests 64 %, import 34 % | Actions run 48565401270 (2026-12-10 14:14Z), `vibem ci logs` |
| GitHub CI on `main` | 4 | 611 s | | run 48556396987 |
| GitHub CI on develop | 4 | 674 s | 955 files then | run 48315973892 (2026-12-09) |
| GitHub Nightly | 4 | 573 s + 15 s rerun | 1 flaky file (`scenarios-pipeline-agent.e2e`) | run 48561101191 |
| GitHub Nightly | 4 | **910 s** | same commit `6c9a98df` and test count as the 573 s run: a slow runner, not the suite | run 48545735067 |
| steamdeck (amd64, 4 cores / 8 threads, 14 GB), this run | 8 | **980 s** | tests 59 %, import 40 %; no results cache (as in CI) | `VIBEM_TEST_WORKERS=8 vitest run --reporter=json` |
| steamdeck, this run | 4 | **1 066 s** | tests 60 %, import 39 %; no results cache | same with 4 workers |

The 911 s the task names is runner variance: the same commit took 573 s an hour later (run 48561101191). Typical
today is **~620 s (10.3 min) on GitHub**. steamdeck is slower than GitHub and gains little from 8 workers over 4
(980 vs 1 066 s): it has 4 physical cores (8 threads), and every test spawns helper processes (git, mock CLIs,
esbuild). The board (the `master` node: arm64, 8 GB, 3 workers) was not measured: runs of this project are placed on
steamdeck.

### 2.3 Where the time goes (steamdeck, 8 workers)

Sum of the per-file test time 4 164 s (+ ~2 800 s of imports and fork start-up, vitest's 40 %), by package:

| package dir | files | tests | test time (s), today | with the template DB (s) |
|---|---:|---:|---:|---:|
| `master/test` | 241 | 6 188 | 2 612 | 1 692 |
| `master/src` | 255 | 2 329 | 1 083 | 524 |
| `node/src` | 87 | 789 | 127 | 137 |
| `node/test` | 42 | 130 | 103 | 71 |
| `cli/test` | 55 | 269 | 99 | 95 |
| `agent-adapters/test` | 2 | 84 | 73 | 47 |
| `web/src` | 184 | 1 283 | 47 | 57 |
| `scripts` | 20 | 144 | 12 | 13 |
| `shared/src` | 50 | 405 | 12 | 14 |
| `cli/src` | 25 | 90 | 2 | 3 |
| `agent-adapters/src` | 9 | 111 | 0 | 1 |

By kind of test (a file's kind from what it sets up; same run):

| kind | files | tests | test time today (s) | share |
|---|---:|---:|---:|---:|
| A scenario world (`createWorld`: real master + in-process node + mock CLIs as processes + git over HTTP) | 17 | 52 | 804 | 19 % |
| B CLI e2e (`startTestMaster` + the CLI) | 48 | 246 | 87 | 2 % |
| C master + node over the channel (`startLocalNode` on a test port) | 19 | 127 | 225 | 5 % |
| D master API (`buildApp` + `memoryDb`, mostly per test) | 187 | 1 328 | 1 855 | 44 % |
| E master DB/services (`memoryDb`, no app) | 162 | 5 879 | 756 | 18 % |
| F real git processes | 26 | 461 | 241 | 6 % |
| G pure unit (no DB, no server) | 328 | 2 483 | 154 | 4 % |
| H web (SSR render, models) | 183 | 1 246 | 46 | 1 % |

Distribution of the file durations: 27 files ≥ 20 s (1 287 s), 106 files 10–20 s (1 464 s), 116 files 5–10 s (808 s),
118 files 2–5 s, 78 files 1–2 s, 525 files < 1 s (89 s in total).

### 2.4 Top 30 slowest files

Per-file test time in seconds (vitest JSON `endTime − startTime`; excludes the file's import), from this run's full
runs with isolation on (today's config; the template-DB run had the results cache, so its order differs). The GitHub
column is the union of the four GitHub logs (CI 48565401270 first): `vibem ci logs` returns only the last 2 000 log
lines, i.e. the last ~600–680 files to finish, and the big files finish first, so most of them are cut (—). Per-file
times of the runs without isolation are not comparable (vitest hands a reused worker several files at once and their
JSON times overlap) and are left out.

| # | file | tests | steamdeck 8 w | steamdeck 4 w | 8 w + template DB | GitHub 4 w |
|---:|---|---:|---:|---:|---:|---:|
| 1 | `packages/master/test/m3-acceptance.e2e.test.ts` | 1 | 211.8 | 221.6 | 183.4 | 149.3 |
| 2 | `packages/master/test/scenarios.e2e.test.ts` | 11 | 150.7 | 214.6 | 124.6 | — |
| 3 | `packages/master/test/scenarios-lanes.e2e.test.ts` | 5 | 142.2 | 197.1 | 111.3 | — |
| 4 | `packages/master/test/run-lifecycle.e2e.test.ts` | 31 | 87.0 | 112.1 | 69.2 | — |
| 5 | `packages/agent-adapters/test/record.test.ts` | 57 | 59.6 | 58.7 | 34.1 | — |
| 6 | `packages/master/src/scheduler/service.test.ts` | 72 | 57.1 | 79.0 | 26.7 | — |
| 7 | `packages/master/test/scenarios-chat-requests.e2e.test.ts` | 8 | 46.4 | 65.7 | 39.1 | — |
| 8 | `packages/master/test/run-control.e2e.test.ts` | 5 | 41.7 | 41.2 | 22.3 | — |
| 9 | `packages/master/test/scenarios-pipeline-agent.e2e.test.ts` | 2 | 36.5 | 38.7 | 21.6 | 17.0 |
| 10 | `packages/master/src/runs/dispatch.test.ts` | 66 | 33.1 | 45.7 | 8.6 | — |
| 11 | `packages/master/test/run-push.e2e.test.ts` | 2 | 31.4 | 32.3 | 17.1 | 10.5 |
| 12 | `packages/master/test/scenarios-m5.e2e.test.ts` | 4 | 30.1 | 44.6 | 22.9 | — |
| 13 | `packages/node/src/workspace.test.ts` | 35 | 29.0 | 44.5 | 28.5 | — |
| 14 | `packages/master/src/server.test.ts` | 8 | 28.2 | 28.6 | 19.4 | 11.3 |
| 15 | `packages/master/src/projects/config-sync.test.ts` | 18 | 27.8 | 27.1 | 18.3 | — |
| 16 | `packages/master/src/tasks/tasks.test.ts` | 24 | 27.1 | 29.6 | 16.6 | — |
| 17 | `packages/master/src/runs/service.test.ts` | 49 | 25.5 | 34.0 | 6.6 | — |
| 18 | `packages/master/test/scenarios-runbook.e2e.test.ts` | 2 | 24.4 | 25.8 | 14.7 | 6.7 |
| 19 | `packages/master/test/next-task.test.ts` | 19 | 23.9 | 22.1 | 12.8 | — |
| 20 | `packages/master/test/provisions.test.ts` | 17 | 23.5 | 30.3 | 19.1 | — |
| 21 | `packages/master/test/permissions-enforcement.test.ts` | 21 | 23.1 | 25.1 | 13.1 | — |
| 22 | `packages/master/src/projects/projects.test.ts` | 23 | 22.1 | 25.6 | 16.3 | — |
| 23 | `packages/master/test/node-mounts.test.ts` | 15 | 21.8 | 20.6 | 9.7 | 4.3 |
| 24 | `packages/master/test/pipeline-runs.test.ts` | 19 | 21.6 | 21.2 | 16.8 | — |
| 25 | `packages/master/test/danger.test.ts` | 17 | 21.4 | 20.0 | 14.9 | — |
| 26 | `packages/master/src/accounts/service.test.ts` | 48 | 20.2 | 23.7 | 5.4 | — |
| 27 | `packages/master/src/auth/auth.test.ts` | 24 | 20.0 | 17.8 | 10.2 | — |
| 28 | `packages/master/test/integrations-migration.test.ts` | 15 | 19.7 | 29.8 | 12.5 | — |
| 29 | `packages/master/test/lanes.test.ts` | 16 | 19.0 | 18.7 | 9.8 | — |
| 30 | `packages/master/src/api/usage-scope.test.ts` | 11 | 18.9 | 19.0 | 4.8 | 3.3 |

The slow tail is **not sleeps**: only 47 test files contain a `setTimeout` of ≥ 100 ms, most of the ≥ 500 ms ones are in
`*.it.test.ts` suites that the gate skips (the rest: `m3-acceptance` 1 s ticks, `run-push.e2e` 3.1 s, `m5-acceptance` 0.5 s). It is (1) fixed per-test set-up — migrations, `buildApp`, a real master
and node per test — multiplied by thousands of tests, (2) module imports per file, and (3) a dozen scenario-world
files that drive the real loop with real processes and the real clock:

- `m3-acceptance.e2e.test.ts` (1 test, **149–165 s on GitHub**, 183–212 s on steamdeck) waits out a real stall
  cooldown of 1 min (`config: { stall: { cooldown_minutes: 1 } }`, its line 36; DECISIONS 2026-11-26: "~2.5 min of
  which 1 min is the shortest stall cooldown") and idles 1 s per empty scheduler tick (`:96`). Being 6 KB it starts
  late without the results cache: in the CI logs 48565401270 and 48556396987 it is the **last file to finish** (in
  48561101191 only the flaky file's rerun came after it), i.e. the job waits for it alone for its last ~2 min. On
  steamdeck it started at 742 s of 979 s (8 workers) and at 805 s of 1 066 s (4 workers).
- `scenarios.e2e` (11 tests, 151 s), `scenarios-lanes.e2e` (5 tests, 142 s; 49 s for one test): each test starts a
  world, bundles nothing (bundle once per file) but runs every session as real mock-CLI processes that call the bundled
  `vibem` and git; `waitEnded()` adds a fixed 300 ms per run (`packages/master/test/scenarios/world.ts:385`).
- `run-lifecycle.e2e` (31 tests, 87 s): a real master and in-process node per test, waiting up to 12 s for the node
  to connect (`run-lifecycle.e2e.test.ts:30`).
- `agent-adapters/test/record.test.ts` (57 tests, 60 s): replays every mock scenario as a process; `loop-runaway`
  has a real 3 s `delay` step (`packages/agent-adapters/testkit/scenarios/loop-runaway.yaml:9`), 5–6 s per provider.
- `pipeline-kubernetes-timeout.test.ts` (18 s on both): real `sh` with time scaled 1:20 (`SCALE = 20`, its line 19).

## 3. Experiments (this run, steamdeck, all on `42df149b`)

Each lever was tried as a local, uncommitted patch (research runs change no product code) on the full suite:

| run | change | workers | wall | Δ vs today | result |
|---|---|---:|---:|---:|---|
| today | — | 8 | 980 s | — | 924 passed, 46 skipped files |
| T | **migrated template DB**: `openDatabase(':memory:')` copies a per-worker migrated template (`serialize()` once, `new Database(buffer)` per call) | 8 | 766 s | −22 % | all green; test time 4 164 → 2 648 s (−36 %); import share now 49 % |
| I | **workers reused** (`--no-isolate`) | 8 | 450 s | −54 % | all green; import share 40 % → 2 % |
| T+I | both | 8 | **327 s** | **−67 %** | 1 failure: `packages/master/test/deprecation.test.ts:65` (see below) |
| today-4 | — | 4 | 1 066 s | — | all green; m3-acceptance ran from 805 s to 1 027 s; peak RSS of the vitest processes 3.0 GB, 0.5 GB the biggest worker |
| T+I-4 | both, no results cache (as on GitHub) | 4 | 450 s | −58 % | 2 failures: `deprecation.test.ts:65`, `src/server.test.ts:64` (see below). **Every other file was done at 321 s (−70 %)**; m3-acceptance started at 292 s and ran alone to 449 s |
| T+I-8c | both, with the results cache (slowest first) | 8 | **209 s** | **−79 %** | all green; container memory (cgroup `memory.current`) **9.8 GB peak**, growing steadily from 3.4 GB (10 s) to 8.6 GB (190 s); idle 0.85 GB |

The template DB was patched into `openDatabase` behind a test-only switch (its code is in §9.1); every test that needs
a real migration (`db/*.test.ts`, `migration-rebuild`, `data-migrations`, the backup tests) uses a file DB or its own
`migrationsDir` and kept running the migrations. The results cache of an earlier run changes the order (slowest
files first): in T m3-acceptance started at 8 s instead of 742 s, which is part of its gain, and T+I-8c vs T+I shows
the same effect again (209 vs 327 s). §4.2d makes that order permanent without the cache.

**Worker reuse works for this suite, with three conditions.**

1. *Two order-dependent failures to fix.* No test file uses `vi.mock`/`vi.doMock` (0 hits), none calls `process.chdir`,
   11 use `vi.stubEnv`/`vi.stubGlobal` (restored by vitest). But `deprecation.test.ts` marks a route deprecated for
   its own run and expects `allMcpTools()` (`packages/shared/src/mcp/tools.ts:164`) to show it, while another file in
   the same worker had already built and cached the tool list; and `server.test.ts:64` expects `exit(0)` from a
   graceful `SIGTERM` shutdown (`process.emit('SIGTERM')`, `:60`) but got `exit(1)` once other masters had run in the
   same process. Both passed in runs I and T+I-8c; `deprecation.test.ts` failed in T+I and T+I-4, `server.test.ts` in T+I-4:
   such leaks depend on which files share a worker, so the
   switch needs a few shuffled runs (`--sequence.shuffle`) and a short isolated list (a vitest project with
   `isolate: true`, e.g. `server.test.ts` and any file that emits process signals).
2. *Memory.* Reused workers keep what files leave behind: the container grew ~45 MB/s through run T+I-8c to 9.8 GB
   (cgroup `memory.current`, 8 workers). At 4 workers the summed RSS of the vitest processes peaked at 7.4 GB with
   reuse (1.24 GB the biggest worker) against 3.0 GB (0.5 GB) for today's isolated run. A test run's limit is `resources.limits.memory_mb` =
   **7 040 MB** (project config) and the board has 8 GB in total, so 8 reused workers would be OOM-killed there.
   Likely causes: in-memory DBs, apps and nodes some tests never close (each template copy is ~1 MB; the suite opens
   2 554), module-level caches and listeners. VM-1490 must find the biggest leaks (heap snapshot of one worker after the
   `master/test` files) and cap the workers by memory (`scripts/test-workers.mjs`: e.g. at most `(memory − 1 GiB) /
   1.25 GiB` reused workers) or split the run in two vitest invocations (`packages/master` / the rest) so workers end
   half-way. Acceptance: `memory.peak` of the run ≤ 6 GB at 8 workers and ≤ 4 GB at 3.
3. *Slowest first*, or the last-started long file decides the wall time (run T+I-4).

## 4. Options

### 4.1 Faster set-up (SPEED-UP for everything that opens a DB)

- **4.1a Migrated template DB** (run T): one migrated in-memory DB per worker, each `memoryDb()` /
  `createMasterDatabase({ path: ':memory:' })` a copy. −36 % test time, −22 % wall on steamdeck; ~−130 s projected on
  GitHub. Effort: small (one function, a test-only option or a module-level cache keyed by the migrations dir); risk:
  low (migrations still tested where they are the point); no dependency.
- **4.1b One app per file** where tests do not move the clock or global config (`beforeAll` + an `afterEach` that
  resets the layer they touch): `permissions-enforcement`, `task-scope`, `global-controller-rights`, `inbox-bulk`,
  `inbox-gone-project` (but its start-sweep tests), `inbox-reasons`, `inbox-suggestion`, `inbox-context`
  (`rights.e2e` and `scope-matrix` already share one). Saves `buildApp` (~133 ms idle) per test; after 4.1a this is
  the next biggest fixed cost. Effort: medium per file, risk: state leaking between tests — do it only where the
  tests are already independent of order.

### 4.2 Parallelism inside one job

- **4.2a Reuse workers (`isolate: false`)** (run I): −54 % alone. The fork start (~0.4 s) and the import of the master
  graph are paid once per worker instead of once per file. Needs the three conditions of §3: the two order-dependent
  fixes plus a short isolated list (`server.test.ts`), a memory cap or leak fixes (9.8 GB at 8 workers today vs a
  7 040 MB run limit), and slowest-first ordering. Effort: one session; risk: medium (order-dependent leaks show up
  later as flaky tests: the rerun-and-report of VM-530 catches them, and the isolated list is where they go).
- **4.2b `pool: 'threads'`**: cheaper start than forks, but the master tests emit `SIGTERM` on `process`
  (`server.test.ts:60`), spawn many children and load a native addon; with 4.2a the start cost is gone anyway. Not
  recommended.
- **4.2c More workers than CPUs** on GitHub: the suite is CPU-bound once set-up is cheap (steamdeck: 8 workers on 4
  cores only 8 % faster than 4, §2.2), and reused workers cost memory. Not recommended.
- **4.2d Slowest files first without the cache**: a small custom `sequence.sequencer` (vitest config) that keeps
  vitest's order when its results cache exists and otherwise starts `*.e2e.test.ts` and a short checked-in list of
  known-slow files first. Removes the ~2 min tail of m3-acceptance on GitHub even before 4.3. Effort: small.
- **4.2e `describe.concurrent`** inside files: tests share module state and test ports; not worth the risk.

### 4.3 Fewer real worlds (DELETE / MERGE)

- **m3-acceptance.e2e → one gated scenario.** Every step it checks is already a scenario or a unit test:
  happy dev/test (`scenarios.e2e.test.ts:16`, `:35`), stall → blocked item → resume (`:60`; the cooldown ending by
  itself in `src/runs/stall.test.ts:57`), usage-limit wait (`:84`; reset in `src/accounts/limits.test.ts:77`), merge
  conflict and merge run (`:146`, same scenarios `loop-dev-shared`/`loop-merge`), gated approval on the master side
  (`test/gates.test.ts:132`, `:180`) and the CLI waiting for the owner (`packages/cli/test/inbox.e2e.test.ts:200`).
  The only thing no other test does is run the `loop-gated` scenario inside a real run: one new ~10 s test in
  `scenarios.e2e.test.ts` (one `[gate]` task, owner approves, `deploy.log` on main). Saves ~150 s of one file and the
  GitHub tail. It is the ROADMAP M3 acceptance test (DECISIONS 2026-11-26, an agent decision): needs a DECISIONS
  entry; owner question §7 Q1. Fallback: keep it without the `[stall]` task (−60 s).
- **run-lifecycle.e2e: move the master-only checks to unit files.** `:247` (stop reason) merges into `:259`;
  `:259` (switched-off account → 409, force does not pass) and `:1111` (provisioning requests reserve) move to
  `src/runs/service.test.ts` with a fake dispatcher; `:826` keeps one container-limit check, its force/stamp parts move
  to `service.test.ts`; `:1930` becomes a `dispatch.test.ts` unit test. −4–5 real master+node set-ups (~3 s each,
  up to 12 s under load).
- **Exact duplicates** (delete): `test/global-controller-rights.test.ts:127` (all four assertions in
  `test/rights.e2e.test.ts:690`/`:701` for every role), `src/auth/tokens.test.ts:142` (`test/scope-matrix.test.ts:251`),
  `test/task-scope.test.ts:121` (`rights.e2e.test.ts:302`/`:313`), `test/permissions-enforcement.test.ts:290` (the
  loop at `:112`); merge `test/inbox-auto-resolve.test.ts:213` into `:242`. Small time, but they are the pattern the
  owner asked about: a later task re-checking a rule an earlier matrix test already covers for every role.
- Not duplicates although they look alike: `task-roles.test.ts:87/:95` vs `src/tasks/tasks.test.ts:590` (action path
  vs `setStatus`), `inbox.test.ts:409` vs `inbox-bulk.test.ts:97` (two live endpoints), the Gemini/OpenRouter and
  interactive-session tests of `run-lifecycle` (real node behaviour).

### 4.4 Faster worlds and processes (SPEED-UP)

- Scenario world (`packages/master/test/scenarios/world.ts`): replace the fixed 300 ms after every run end with a wait
  for the after-run queue, make the tests' 1 s idle ticks event-driven (wait for the next run state change), and
  profile one `scenarios-lanes` test (49 s) for the rest. Expected: −20–30 % of kind A (~150–200 s of test time today).
- Mock CLIs: a time scale for `delay` steps (`VIBEM_MOCK_TIME_SCALE`, default 1, the record/conformance test sets
  0.01): `record.test.ts` 60 → ~45 s.
- Real git fixtures (`node/src/workspace.test.ts` 29–48 s, `runs-clone`, `ssh-bridge`, `workspace-isolation`):
  build the seed repo once per file and copy it (`cp -r`) instead of `git init` + commits per test. ~−30 % of kind F.
  Low priority.
- `scope-matrix.test.ts` (4 596 generated tests, 18 s): one test per route looping over the 10 callers would cut the
  per-test overhead; low priority.

### 4.5 GitHub: parallel jobs and shards

- **4.5a Split the gate job into parallel jobs** (same steps, same `gate.sh`, selected by a new `VIBEM_GATE_STEPS`):
  `static` (install, files, format, lint, typecheck, licence, secrets, public-tree, migrations: ~3.5 min today),
  `test` and, in the Nightly, `build + e2e` (~10 min); a final job keeps the check names `Gate` / `Nightly gate`
  (nightly-promote reads `Nightly gate`, `scripts/nightly.mjs` `GATE_CHECK`) and fails when any needed job failed.
  Standard runners are free for public repos and a Free organisation runs 20 jobs at once, so this costs nothing but
  one `pnpm install` per job (~30 s with the store cache). Nightly: 29 min → ~11 min (the e2e job becomes the longest);
  CI: 14 min → ~4–5 min.
- **4.5b Shard the test step** (`vitest run --shard=i/n` per matrix job, `test-rerun.mjs` already handles `--shard`).
  vitest splits by file-path hash, not by duration (`node_modules/vitest/dist/chunks/index.ER9afepi.js:7908`), so the
  shards are only roughly even, and the longest file is the floor (m3-acceptance: 149 s on GitHub). With 4.1a + 4.2a
  the single test job is already ≤ 4 min (§4.6); shards would add a job each for a minute or two. Keep it as the next
  step if the suite grows back: 2 shards.

### 4.6 Projection

GitHub's runner has 4 CPUs like the steamdeck 4-worker runs, so the GitHub column applies the steamdeck 4-worker
ratios to GitHub's typical 620 s; the board column applies them to whatever the board takes today (not measured, §2.2):

| change | steamdeck 8 w (measured) | steamdeck 4 w (measured) | GitHub 4 w (projected) | board 3 w (projected) |
|---|---:|---:|---:|---:|
| today | 980 s | 1 066 s | 620 s (10.3 min) | 100 % |
| + template DB (4.1a, VM-1489) | 766 s | — | ~480 s | ~80 % |
| + worker reuse (4.2a, VM-1490), file order as today | 327 s | 450 s | ~260 s | ~42 % |
| + slowest files first (4.2d, VM-1490) | 209 s | 321 s (every file but m3 done) | **~190 s (3.2 min)** | ~30 % |
| + m3 → one scenario, world, run-lifecycle, app-per-file (VM-1491 … VM-1495) | ~180 s | ~280 s | ~165 s | ~26 % |

The worker-reuse rows assume its memory condition is met at the same worker count; if a memory cap forces fewer
workers (e.g. 4 instead of 8 in a 7 040 MB test run), take the 4-worker column: ~5.3 min on steamdeck after VM-1490.
Whole GitHub gate with the parallel jobs (4.5a, VM-1497): CI ≈ the longest of static (~3.5 min) and test (~4 min
with install) **≈ 4–5 min instead of 14**; Nightly ≈ the build + e2e job **≈ 11 min instead of 29**. Without 4.5a:
CI ~8 min, Nightly ~17 min.

## 5. Recommendation

**4.1a + 4.2a + 4.2d first (VM-1489, VM-1490), then the GitHub job split 4.5a (VM-1497), then the smaller cuts
(VM-1491 … VM-1496) and the rule (VM-1498).** No sharding for now.

- **Target**: the unit test step **≤ 4 min on GitHub** (from ~10.3 min; projected 3.2 min after VM-1489 + VM-1490),
  **≤ 5 min in a steamdeck test run** at the worker count its memory allows (209 s at 8 workers, 321 s at 4), and
  about a third of today's time on the board at 3 workers. The whole Nightly ≤ 12 min with VM-1497.
- Why this order: the two set-up levers act on all 970 files at once and cost one session each; together they
  measured −70 % at 4 workers (1 066 → 321 s without the m3 tail) and −79 % at 8. The deletions are worth little time
  on their own (the suite's cost is set-up, not assertions: 525 files take < 1 s each, 89 s together) — except
  m3-acceptance, which decides the tail. Sharding would only pay if the single test job stayed > 5 min.
- Deletions are deliberately few (1 file, 5 tests, 4–5 tests moved to unit level): the audit found no large
  obsolete areas — the slow files test live behaviour; what grew per task is set-up per test, which the template DB,
  worker reuse and one app per file remove without losing checks.
- Risk to watch: order-dependent leaks with reused workers (flaky reports of VM-530 name them; the isolated list is
  the fix) and memory in test runs (VM-1490's acceptance).

## 6. Phased plan (execution tasks, milestone M12, one session each)

| phase | task | what | expected saving | state | owned paths |
|---|---|---|---|---|---|
| 1 | VM-1489 | migrated template DB per worker; `memoryDb()` copies it; `readMigrations` cached | −22 % wall (steamdeck 8 w 980 → 766 s; GitHub ~−140 s) | ready, P1 | `packages/master/src/db/database.ts`, `db/index.ts`, `packages/master/test/db.ts` |
| 1 | VM-1490 | `isolate: false` + short isolated list, the two order fixes, memory cap / leak fixes, slowest-first sequencer | −54 % alone; with VM-1489 −70 % (4 w) / −79 % (8 w) | ready, P1 | `vitest.config.ts`, `scripts/vitest-sequencer.mjs`, `scripts/test-workers.mjs`, `scripts/test-rerun.mjs`, `packages/shared/src/mcp/tools.ts`, `deprecation.test.ts`, `server.test.ts` |
| 1 | VM-1497 | GitHub gate as parallel jobs behind `Gate` / `Nightly gate`; `VIBEM_GATE_STEPS` | Nightly 29 → ~11 min, CI 14 → ~4–5 min | ready, P1 (lane AE paths; owner Q2) | `.github/workflows/ci.yml`, `nightly.yml`, `scripts/gate.sh`, `scripts/workflows.test.mjs`, `scripts/nightly.mjs` |
| 2 | VM-1491 | m3-acceptance → one gated scenario (or without the stall wait) | −150 s of the slowest file; the GitHub tail | backlog until owner Q1 (follow-up VM-1499) | `m3-acceptance.e2e.test.ts`, `scenarios.e2e.test.ts`, `docs/DECISIONS.md` |
| 2 | VM-1492 | scenario world: no fixed pauses, event-driven idle ticks, profile | −20–30 % of kind A (~150–200 s test time) | ready, P2 | `packages/master/test/scenarios/**`, `scenarios-*.e2e.test.ts`, 5 other world e2e files |
| 2 | VM-1493 | run-lifecycle.e2e: master-only checks to service/dispatch unit tests | −4–5 master+node set-ups (87 → ~65 s) | ready, P2 | `run-lifecycle.e2e.test.ts`, `src/runs/service.test.ts`, `src/runs/dispatch.test.ts` |
| 2 | VM-1494 | delete 4 exact duplicates of the rights matrices, merge 1 inbox test, one app per file in 8 files | small (the pattern) | ready, P2 | the named rights/inbox test files, `src/auth/tokens.test.ts` |
| 2 | VM-1495 | mock CLI time scale for `delay` steps | record.test 60 → ~35 s | ready, P3 | `packages/agent-adapters/testkit/**`, `packages/agent-adapters/test/**` |
| 3 | VM-1496 | node git tests copy a seed repo per test | ~−20 s test time | backlog, P3 | `packages/node/src/workspace.test.ts`, `runs-clone.test.ts`, `packages/node/test/workspace-isolation.test.ts` |
| 3 | VM-1498 | slowest-files report + gate note > 30 s; the §8 rule in CLAUDE.md / prompts | keeps the target | ready, P2, after VM-1490 and VM-1497 | `scripts/test-rerun.mjs`, `CLAUDE.md`, `packages/master/src/prompts/**` |

The paths are disjoint, so phase 1 and phase 2 tasks can run in parallel lanes; only VM-1498 waits (it edits
`test-rerun.mjs` after VM-1490 and `CLAUDE.md` after VM-1497). Dev runs cannot run the full suite (VM-1031): they run
the packages they touch (and, for VM-1490, shuffled per-package runs); the test run measures the full suite and
reports the test step before/after (and `memory.peak` for VM-1490).

## 7. Open questions (owner)

Filed as `vibem ask`, group `VM-1478-unit` (both default and recommend `a`, auto-applied 2026-12-12 15:58Z):

1. **m3-acceptance** (inbox 01M9GATZ039CNYQMJJ7BYVX60M): a = delete it and add one gated-action scenario test
   (DECISIONS entry); b = keep it as the M3 acceptance test without the stall task (−60 s); c = keep it. VM-1491 waits
   (controller follow-up VM-1499).
2. **GitHub parallel jobs** (inbox 01M9GATZ4HY72R5QW5NG7G9Q81): a = static | test | build + e2e as parallel jobs
   behind the same check names (VM-1497); b = keep one job, only faster tests.

Not asked (assumed, change it if wrong): the board's figure stays a projection (~⅓ of today) until a run lands on
the board; no sharding until the single test job is > 5 min again.

## 8. Rule for new unit tests (proposed text for the project rules / dev prompt)

- Use `memoryDb()` (a copy of the migrated template) and a fake clock; start `buildApp` once per file (`beforeAll`)
  unless the test moves the clock or global config.
- A real master + node (`startLocalNode`, the channel) or a scenario world only for behaviour that crosses the node
  channel or real processes; a rule of the master (rights, scheduling, placement, state machines) is a service test
  with fakes.
- No new test that re-checks a rule a matrix test already covers for every role (`rights.e2e.test.ts`,
  `scope-matrix.test.ts`): add a row there.
- No real waits: `vi.useFakeTimers()` or an injected clock; a wait for an event polls with `until()`/`vi.waitFor`,
  never a fixed `setTimeout`.
- A test file that takes > 20 s alone on steamdeck is a finding: the test step's summary lists the slowest files
  (VM-1498).

## 9. Classification per file group

| group | files | test time today (s) | verdict | reason |
|---|---:|---:|---|---|
| `master/test/m3-acceptance.e2e.test.ts` | 1 | 212 | **DELETE** → one `loop-gated` scenario in `scenarios.e2e.test.ts` (VM-1491) | every step is a scenario or unit test already (§4.3); waits a real 60 s cooldown; the GitHub tail |
| `master/test/scenarios*.e2e.test.ts` (8 files) | 8 | 460 | KEEP + **SPEED-UP** (VM-1492) | the only tests of the real loop (sessions as processes, git, merges); cut the fixed 300 ms per run end and the 1 s idle ticks |
| `master/test/m5-acceptance.e2e.test.ts` | 1 | 19 | KEEP | the only end-to-end global-controller flow (proposal → OK → project → project controller) |
| `master/test/{run-push,run-control,setup-hold,owner-check-take,attachments}.e2e.test.ts` | 5 | 114 | KEEP + SPEED-UP with the world (VM-1492) | each checks one real session behaviour (push, live steering, workspace failures, owner checks, attachments) |
| `master/test/run-lifecycle.e2e.test.ts` | 1 | 87 | **MERGE/MOVE** 4–5 tests to `src/runs/service.test.ts` / `dispatch.test.ts` (VM-1493) | master-only rules behind a real master + node per test (§4.3); the node behaviour tests stay |
| other `master/test/*.e2e.test.ts` (tunnel, terminals, files, packages, node-tools, …) | 10 | 72 | KEEP | real channel/terminal behaviour, ~1.4 s per test |
| `*.it.test.ts` (42 files, skipped in the gate) | 42 | 0 | KEEP | run by their `scripts/*-it.sh` only; with worker reuse their skipped import costs ~nothing |
| `master/test/*.contract.test.ts` | 18 | 13 | KEEP | recorded-fixture adapter contracts, fast |
| rights: `rights.e2e`, `scope-matrix`, `permissions-*`, `task-roles`, `task-scope`, `danger`, `global-controller-rights`, `integration-roles`, `src/auth/*` | 15 | 210 | KEEP + **DELETE** 4 exact duplicates, one app per file in 3 files (VM-1494) | the matrices cover every role; later per-task files re-checked rows of them (§4.3) |
| inbox: `master/test/inbox*`, `src/inbox/*` | 17 | 141 | KEEP + **MERGE** `inbox-auto-resolve:213` into `:242`, one app per file in 5 files (VM-1494) | distinct features (VM-931/932/1074/677, groups, stale); app per test without clock changes |
| pipelines: `master/{test,src}/**/*pipeline*` | 21 | 145 | KEEP + SPEED-UP by the template DB (VM-1489) | targets and runs with fakes; `pipeline-kubernetes-timeout` (18 s, scaled real `sh`) stays |
| other `master/test/*.test.ts` (API per feature) | 144 | 1 219 | KEEP + **SPEED-UP** template DB (VM-1489), worker reuse (VM-1490) | one file per API area, `buildApp` + `memoryDb` per test; the set-up, not the assertions, is the cost |
| `master/src/{scheduler,runs,accounts,tasks,lanes}/` | 60 | 322 | KEEP + **SPEED-UP** (VM-1489) | service tests on `memoryDb` per test: `scheduler/service.test` 57 → 27 s, `runs/dispatch.test` 33 → 9 s with the template |
| `master/src/api/` | 11 | 79 | KEEP + SPEED-UP (VM-1489) | route tests on `buildApp` |
| `master/src/git/` | 27 | 114 | KEEP | adapters on fakes; `ssh-bridge.test` real git (25 s with worker reuse) |
| other `master/src/**` | 141 | 489 | KEEP + SPEED-UP (VM-1489, VM-1490) | units on `memoryDb`; `server.test` (28 s) is the real server start/stop and stays |
| `agent-adapters/test/` (`record.test`, conformance) | 2 | 73 | KEEP + **SPEED-UP** mock time scale (VM-1495) | replays every mock scenario as a process; 3 s real `delay` in `loop-runaway` |
| `agent-adapters/src/` | 9 | 0 | KEEP | pure parsing |
| node git: `workspace`, `runs-clone`, `workspace-isolation`, clone tests | 5 | 87 | KEEP + SPEED-UP seed repo copied per test (VM-1496) | real git is the point; `git init` + commits per test is not |
| other `packages/node/**` | 98 | 143 | KEEP | runtime, docker/host adapters on fakes, fast |
| `cli/test/*.e2e.test.ts` | 55 | 99 | KEEP | real master + the CLI, 0.4 s per test; cheap after VM-1489/VM-1490 |
| `cli/src/` | 25 | 2 | KEEP | pure |
| `web/src/` (SSR renders, models) | 184 | 47 | KEEP | 1 % of the time; the e2e slimming (VM-1409) moves checks here on purpose |
| `shared/src/` | 50 | 12 | KEEP | schemas, config meta |
| `scripts/*.test.mjs` | 20 | 12 | KEEP | gate and release scripts |

### 9.1 The template DB patch used in the experiments (not committed)

In `packages/master/src/db/database.ts` `openDatabase()`, before the normal path, behind `VIBEM_TEST_DB_TEMPLATE=1`
(the execution task VM-1489 makes it a proper test-only option of `memoryDb()` instead of an environment switch):

```ts
let template: Buffer | undefined; // one per worker process
// in openDatabase(opts), when opts.path === ':memory:' && opts.migrate !== false && !opts.migrationsDir:
if (!template) {
  const t = new Database(':memory:');
  t.pragma('foreign_keys = ON');
  runMigrations(t);
  template = t.serialize();
  t.close();
}
const sqlite = new Database(template); // an in-memory copy, ~0.2 ms
sqlite.pragma('foreign_keys = ON');
sqlite.pragma('busy_timeout = 5000');
sqlite.pragma('synchronous = NORMAL');
return { db: drizzle({ client: sqlite, schema }), sqlite, close: () => sqlite.close() };
```

`onMigrated` is not called on a copy; no `:memory:` test relied on it (the full suite stayed green).

## 10. Sources

Inside (repo at `42df149b`):

- `vitest.config.ts:15-22`; `scripts/test-rerun.mjs:53`, `:120`; `scripts/test-workers.mjs` (VM-530, VM-1041);
  `scripts/gate.sh:42-58`; `.github/workflows/ci.yml:27-60`; `.github/workflows/nightly.yml:69-129`.
- `packages/master/test/db.ts:13`; `packages/master/src/db/database.ts:53-82`, `:99-114`, `:161-208`;
  `packages/master/src/db/index.ts:195`.
- `packages/master/test/m3-acceptance.e2e.test.ts:36`, `:96`; `packages/master/test/scenarios/world.ts:372-386`;
  `packages/master/test/run-lifecycle.e2e.test.ts:30`; `packages/agent-adapters/testkit/scenarios/loop-runaway.yaml:9`;
  `packages/master/test/pipeline-kubernetes-timeout.test.ts:19`; `packages/shared/src/mcp/tools.ts:164`;
  `packages/master/test/deprecation.test.ts:65`.
- Overlap references of §4.3 (each read in the test body): `packages/master/test/scenarios.e2e.test.ts:16,35,60,84,146`;
  `packages/master/src/runs/stall.test.ts:57`; `packages/master/src/accounts/limits.test.ts:77`;
  `packages/master/test/gates.test.ts:132,180`; `packages/cli/test/inbox.e2e.test.ts:200`;
  `packages/master/test/rights.e2e.test.ts:302,313,690,701`; `packages/master/test/scope-matrix.test.ts:251`;
  `packages/master/src/auth/tokens.test.ts:142`; `packages/master/test/task-scope.test.ts:121`;
  `packages/master/test/global-controller-rights.test.ts:127`; `packages/master/test/permissions-enforcement.test.ts:112,290`;
  `packages/master/test/inbox-auto-resolve.test.ts:213,242`; `packages/master/test/run-lifecycle.e2e.test.ts:247,259,826,1111,1930`.
- `docs/DECISIONS.md:864` (M3 acceptance test, 2026-11-26); `docs/ROADMAP.md:14` (M3); `docs/research/E2E-AUDIT.md` (VM-1409).
- vitest 5.1.1 sources in `node_modules/vitest/dist/chunks/index.ER9afepi.js:7901-7951` (shard by path hash),
  `:7911` (sort: results cache, else file size), `node_modules/vitest/dist/chunks/cli-api.D6E8EtSi.js:9053` (the
  isolate diagnostic).

Measurements (this run 01M9G6AP, steamdeck node, 2026-12-10 14:41–16:00Z; per-file durations of the isolated runs and the GitHub
logs in the artifact `vm-1478-unit-test-durations.csv` of VM-1478; reproduce with `VIBEM_TEST_WORKERS=<n> node_modules/.bin/vitest run --reporter=json
--outputFile.json=<f>`, results cache removed with `rm -rf node_modules/.vite/vitest`):
today w8 979 s, w4 1 066 s; template w8 765 s; no-isolate w8 450 s; both w8 327 s, w4 450 s (321 s without the m3
tail), w8 with the results cache 209 s; container memory from `/sys/fs/cgroup/memory.current` every 5 s.

GitHub Actions (`vibem ci logs <id> --job ate --tail 2000`, the gate summary and vitest's summary lines): runs
48565401270, 48556396987, 48315973892 (CI) and 48561101191, 48545735067 (Nightly), 2026-12-09/10.

Outside:

- GitHub-hosted runners reference: standard Linux runner for public repositories 4 CPU, 16 GB RAM, 14 GB SSD (private
  2 CPU, 8 GB) — https://docs.github.com/en/actions/reference/runners/github-hosted-runners (read 2026-12-10).
- GitHub Actions limits: Free plan 20 concurrent jobs; at most 256 matrix jobs per workflow run —
  https://docs.github.com/en/actions/reference/limits (read 2026-12-10).
- GitHub Actions billing: standard GitHub-hosted runners are free in public repositories —
  https://docs.github.com/en/billing/concepts/product-billing/github-actions (read 2026-12-10).
- vitest "Improving Performance" (test isolation, `--no-isolate`, pools, sharding: "Vitest splits your test files,
  not your test cases") — https://vitest.dev/guide/improving-performance (via the vitest docs repo,
  `docs/guide/improving-performance.md`, read 2026-12-10); CLI `--shard`, `--merge-reports` —
  https://vitest.dev/guide/cli.
- better-sqlite3 `Database#serialize()` and `new Database(buffer)` (in-memory DB from a serialized buffer) —
  https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md (version 13.2.0 in the lockfile; checked by the
  experiment).
