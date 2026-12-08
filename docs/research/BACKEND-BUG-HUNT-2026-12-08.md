# Backend bug hunt, 2026-12-08 (VM-1223)

Status: done (runs 01M99RGA and 01M99XJ9, 2026-12-08). **33 verified defects**: 4 P1 (security), 23 P2, 6 P3. Each one
has a **reproduction test that fails while the bug is there** (`backend-bug-hunt-2026-12-08/repro/`). All 33 are filed
as backlog bug tasks — **VM-1269..VM-1300 and VM-1302** — each with a milestone, the code location, the reproduction,
the impact and the expected behaviour cited from SPEC/API/DECISIONS or a done task. No duplicates of open tasks
(`vibem task similar` per finding). No product code changed. Re-verified on main `9da1cf29` (2026-12-08 04:12Z): all
34 reproduction files fail as quoted (43 tests), the one control test passes.

## Question

The owner asked on 2026-12-08 (task VM-1223) for a backend bug hunt: real defects in master, node and CLI — wrong
results, races, leaks, unsafe edges — across the scheduler and lanes, accounts and usage, runs, inbox and
confirmations, git, integrations and pipelines, the DB, the API/CLI contract and security basics, each filed as a
precise bug with a reproduction. Examples of the kind wanted: VM-1163, VM-1074, VM-984.

## Method

- Tree: this run's branch at `06a4af90` (main `e98fd3ab` plus merges). `pnpm typecheck` is broken on main (VM-1229),
  but vitest runs on sources (`@vibem/source`), so reproductions run unchanged.
- Eight reviewer agents in two waves, one area each, with one brief (`backend-bug-hunt-2026-12-08/reviewer-brief.md`):
  read the spec of the area, start from the riskiest code (recent large changes, complex state), and **prove each
  candidate with a test that asserts the correct behaviour and fails today**. Wave 2 covered what wave 1 reported as
  not reached, with the wave-1 list as known (`known.md`).
- Reproduction tests live outside `packages/` (a research run changes no product code) and run with their own config:
  `VIBEM_TEST_WORKERS=1 pnpm vitest run -c docs/research/backend-bug-hunt-2026-12-08/vitest.config.ts [file]`. They
  use the same in-process setups as the product tests (`buildApp` + `memoryDb()`, the fake node transport, fake
  runtimes, real `git`, the real pipeline target scripts under `sh` with a fake `kubectl`). No Docker, no provider
  calls, no network services. The lead re-ran every file before filing and once more at the end: **34 files, 43 tests
  fail as quoted, 1 control test passes** (the uncordoned node in `runs-cordoned-node-lost.test.ts`).
- Candidates that could not be proven are listed as unconfirmed below, not filed.
- When a fix lands, its test moves next to the code it covers (each task says so).

## Findings filed as tasks

| Task | Prio | Milestone | Area | Finding | Reproduction |
|---|---|---|---|---|---|
| VM-1269 | P2 | M8 | DB / migrations | runMigrations applies migrations inside one transaction with foreign keys on: a table-rebuild migration's PRAGMA foreign_keys=OFF is ignored and DROP TABLE cascade-deletes / nulls child rows | `packages/master/src/db/migration-rebuild.test.ts` (moved, VM-1269) |
| VM-1270 | P2 | M21 | Inbox / confirmations | Owner confirmations stay 'pending' for ever when their card is resolved/dismissed or expires unanswered; the controller's wait times out and it never learns the outcome | `packages/master/test/confirmations-closed-or-expired.test.ts` (moved, VM-1270) |
| VM-1271 | P1 | M15 | Git / push checks | Push secret scan misses a secret added to a file the upstream already has: thin-pack deltas are scanned only by their inserted bytes, so a private key filled into an existing template is accepted | fixed: `packages/master/src/git/receive-pack.test.ts`, `read-proxy.test.ts`, `ssh-bridge.test.ts` (VM-1271) |
| VM-1272 | P1 | M19 | Pipelines / redaction | Pipeline step log stores the first part of a secret: an ignored $VIBEM_OUTPUT line is cut to 80 characters before redaction, so the cut value is no longer recognised | fixed: `packages/master/test/pipeline-runs.test.ts` (step log cut points), `targets/http.test.ts`, `targets/via-node.test.ts` (VM-1272) |
| VM-1273 | P2 | M15 | Git webhooks / pipeline triggers | A redelivered git webhook (same delivery id) publishes repo.tagged / repo.pushed again, so tag- and merge-triggered pipelines deploy twice | fixed: `packages/master/src/webhooks/push.test.ts`, `packages/master/test/pipeline-triggers.test.ts` (VM-1273) |
| VM-1274 | P2 | M7 | Runs / OOM retry | OOM retry counts the killed run's own memory request as taken, so the retry is refused on a node that has room ('pi has 4096 MB free for 6144 MB') | `repro/runs-oom-retry-self-reservation.test.ts` |
| VM-1275 | P3 | M7 | Runs / OOM retry | OOM-killed research runs are never retried: planOomRetry accepts only dev/test/merge | `packages/master/src/runs/oom-retry-research.test.ts` (moved, VM-1275) |
| VM-1276 | P2 | M11 | Runs / stop | A run stopped while its dispatch is in flight comes back to life: NodeRunDispatcher.start writes 'starting' without checking the status and sends the run to the node | `packages/master/test/runs-stop-during-dispatch.test.ts` (moved, VM-1276) |
| VM-1277 | P2 | M8 | Runs / restart, scheduler | A run left 'queued' by a master restart is never recovered: it holds a max_parallel_runs slot, its project shows running and its task stays in progress for ever | `repro/runs-queued-after-restart.test.ts` (fixed: moved to `packages/master/test/runs-queued-after-restart.test.ts`) |
| VM-1278 | P2 | M7 | Nodes / node-lost handling | A cordoned node that goes away is never marked unreachable, so its runs are never lost and stay 'running' for ever | `repro/runs-cordoned-node-lost.test.ts` (fixed: moved to `packages/master/src/nodes/cordoned-node-lost.test.ts`) |
| VM-1279 | P2 | M5 | Chat requests | Chat requests: overlapping answers, answer + dismiss, or dismiss during an owner_action apply all go through — the session gets two messages for one request and an applied action ends 'cancelled' | `packages/master/test/chat-requests-races.test.ts` (moved, VM-1279) |
| VM-1280 | P2 | M5 | Chat requests / secrets | Two overlapping answers to a secret request leave the losing value in the vault: the request records answer one, the vault holds answer two | `packages/master/test/chat-secrets-double-submit.test.ts` (moved, VM-1280) |
| VM-1281 | P2 | M5 | Chat requests / progress cards | Two overlapping Retry clicks on a failed progress card start two runs for the same task; the card follows only one | `packages/master/test/chat-progress-retry-race.test.ts` (moved, VM-1281) |
| VM-1282 | P3 | M22 | Accounts / usage | GET /usage/accounts reports an elapsed 5-hour window's cost as used_usd ('0 % · $42 via VibeMachine'), unlike the Accounts page and Dashboard which show 0 | `packages/master/test/account-usage-elapsed-window.test.ts` (moved, VM-1282) |
| VM-1283 | P1 | M22 | Security / authz (usage, scheduler) | A project controller token reads other projects' usage, cost, task titles and scheduler state: /usage, /usage/breakdown, /usage/efficiency and /scheduler ignore the caller's project | `repro/sec-usage-cross-project.test.ts` |
| VM-1284 | P1 | M11 | Security / authz (events WebSocket) | A dev/test/merge run token streams the live transcripts and system logs of unrelated runs of its project over /events, although GET /runs/:id/transcript answers it 403 run_not_related | `repro/sec-events-ws-run-scope.test.ts` |
| VM-1285 | P2 | M20 | External secrets | integrations.secret_cache_seconds = 0 ('read on every use') makes every integration with an external Vault credential fail with 503 'is being read … retry in a moment' | `packages/master/test/external-secrets-cache-zero.test.ts` (moved, VM-1285) |
| VM-1286 | P2 | M19 | Pipelines / deploy targets | A timed-out deploy step loses its rollback point (kubernetes, docker, portainer); a kubernetes step with 2+ stuck workloads always times out (each wait takes the full budget) | fixed: `packages/master/test/pipeline-kubernetes-timeout.test.ts`, docker/portainer target tests (VM-1286) |
| VM-1287 | P2 | M19 | Pipelines / kubernetes target | Kubernetes rollback can delete a workload that existed before the run: a failed 'kubectl get' or 'helm status' is recorded as 'created', so the rollback deletes/uninstalls it | fixed: `packages/master/test/pipeline-kubernetes-get-error.test.ts` (VM-1287) |
| VM-1288 | P2 | M15 | Git integrations / remote polling | Git polling fallback drops a force-push back to an earlier head and a second branch delete/re-create within 24 h, so push-triggered pipelines never redeploy the restored commit | fixed: `packages/master/src/integrations/git-poll.test.ts` (VM-1288) |
| VM-1289 | P2 | M8 | Data / history retention | History retention purges the current version of tasks untouched for 90 days: the next write cannot be reverted ('your last write created DEM-1') and undo-by-actor skips it | `packages/master/test/history-retention-current-version.test.ts` (moved, VM-1289) |
| VM-1290 | P2 | M15 | Data / config as code | Config sync silently overwrites an owner/controller config edit made while it reads the config file from git, instead of raising the conflict item | fixed: `packages/master/src/projects/config-sync.test.ts` (VM-1290) |
| VM-1291 | P2 | M22 | Usage / budgets | After a master restart mid-turn the usage series keeps the live estimate as well as the exact cost, inflating /usage, the daily budget and the account window re-sums | `packages/master/test/usage-live-restart.test.ts` (moved, VM-1291) |
| VM-1292 | P2 | M8 | Backups / restore | vibem-master restore --force moves the in-process node's tools, caches and workspaces (incl. uncommitted run work) into pre-restore-<stamp>/ instead of keeping them | `packages/master/test/backup-restore-force-node.test.ts` (moved, VM-1292) |
| VM-1293 | P3 | M13 | Config writers / tools | Two overlapping 'vibem tool add' (POST /tools/list) calls keep only the last tool: edit() builds the whole array from a project read taken before an async nixpkgs lookup | `repro/data-tool-list-concurrent-add-lost-update.test.ts` |
| VM-1294 | P3 | M12 | Artifacts / storage limits | The per-run artifact cap is checked before streaming with no reservation: N parallel uploads each pass and a run stores N × the cap | `packages/master/src/artifacts/service.test.ts` (moved, VM-1294) |
| VM-1295 | P2 | M7 | Node agent / reconnect | A run.exit sent into a silently dead node connection is lost: after the reconnect the run is missing from hello.active_runs and the master ends the finished run 'lost' | `repro/node-exit-lost-on-dead-socket.test.ts` (fixed: moved to `packages/node/src/agent-exit-resend.test.ts`) |
| VM-1296 | P2 | M5 | Steer / input | Two messages to a sleeping session resume it twice: the node refuses the second start, whose cleanup revokes the live session's git credentials and sets the run back to 'idle' while it runs | `repro/steer-double-resume-with-attachment.test.ts` |
| VM-1297 | P2 | M5 | Steer / input | Messages held during a resume are lost or reordered when the resume fails or finds no conversation: a failed resume leaves them behind the next message, a lost conversation drops them | `repro/steer-held-message-after-failed-resume.test.ts and steer-resume-lost-drops-held-messages.test.ts` |
| VM-1298 | P2 | M5 | Follow-ups | A 'deployed' chat follow-up never fires for the deploy already running when it is registered: succeededSince compares the pipeline run's start, not its end, with the registration time | fixed: `packages/master/test/chat-follow-ups.test.ts` (VM-1298) |
| VM-1299 | P2 | M7 | Node / start-up cleanup | Node start-up cleanup deletes the session directory of a run dispatched while the cleanup is still running (it uses the active-run list taken at its start) | `repro/node-reap-removes-new-session-dir.test.ts` (fixed: moved to `packages/node/src/runs-reap-live.test.ts`) |
| VM-1300 | P3 | M12 | Run holds | A controller or chat waking from sleep lifts the setup-failure hold of the work loop without any fix; two more dev runs fail in setup and another blocked item opens, over and over | `packages/master/src/runs/setup-hold-controller-wake.test.ts` (moved, VM-1300) |
| VM-1302 | P3 | M7 | Node run monitor | Run monitor: a process command line containing a line that starts with '--' (SQL comment in psql -c, multi-line bash -c) hides every later process and the listening-port owners | `packages/node/src/run-monitor-cmdline.test.ts` (moved, VM-1302) |

### The P1s in short

- **VM-1271 — push secret scan bypass.** `git push` sends thin packs; for a changed file only the delta's inserted
  bytes are scanned. A private key filled into a key template the upstream already has passes the check and reaches
  the upstream run branch (`packages/master/src/git/receive-pack.ts:379-388`).
- **VM-1272 — partial secret in pipeline logs.** An ignored `$VIBEM_OUTPUT` line is cut to 80 characters before
  redaction; the cut secret is no longer recognised and its prefix is stored in the step log (same pattern at the 64 KiB
  line split and the 4 KiB HTTP answer head).
- **VM-1283 — project controllers read other projects.** `/usage`, `/usage/breakdown`, `/usage/efficiency` and
  `/scheduler` ignore the caller's project when `?project=` is left out: spend, task titles, failed runs and
  scheduler state of every project.
- **VM-1284 — run tokens stream unrelated transcripts.** `/events` confines a subscription only to the project, so a
  dev/test/merge run receives `run.event` / `run.log` of runs that `GET /runs/:id/transcript` refuses it
  (`run_not_related`, VM-883).

### Clusters

- **Runs and nodes lifecycle** (VM-1274..1278, 1295, 1299, 1300, 1302): a stop during dispatch revives the run; a `queued`
  run survives a restart for ever; a cordoned node never loses its runs; a finished run's exit is lost on a dead socket
  and the run ends `lost`; node start-up cleanup deletes a fresh run's session dir; the OOM retry counts the killed
  run's own memory and skips research runs; any controller wake lifts the setup hold.
- **Chat sessions and requests** (VM-1279..1281, 1296..1298): double delivery of answers, a secret answer race that
  leaves the losing value in the vault, double Retry, double resume that revokes the live session's git credentials,
  held messages lost or reordered, a `deployed` follow-up that never fires for the running deploy.
- **Pipelines and git events** (VM-1273, 1286..1288): redelivered webhooks deploy twice, timed-out steps lose the
  rollback point, a failed `kubectl get` makes the rollback delete an existing workload, the poller misses a revert.
- **Data integrity** (VM-1269, 1270, 1289..1294): FK cascade in table-rebuild migrations (latent), confirmations
  pending for ever, history retention purging the current version, config sync overwriting a concurrent edit, the live
  usage estimate counted twice after a restart, `restore --force` moving the node's workspaces aside, lost tool-list
  updates, the artifact cap exceeded by parallel uploads.

## Filing note

32 findings were filed by run 01M99RGA; its API token stopped working at 03:43Z before the 33rd
(`node-monitor-cmdline-marker`). Run 01M99XJ9 re-ran its reproduction on main `9da1cf29` (still
`expected [ 1, 40 ] to deeply equal [ 1, 40, 41 ]`) and filed it as VM-1302 with the same tool
(`python3 -I docs/research/backend-bug-hunt-2026-12-08/file.py`, idempotent through `filed.json`).

## Unconfirmed candidates (not filed)

- Confirmations: the same approval might execute twice after a failed execution (`consumed_at` set only after the
  handler's await, `confirmations/service.ts:251/289`); needs a node or danger-mode dbmaint and exact interleaving.
- Git: a fast-forward to a commit the upstream already has is refused as non-fast-forward (`receive-pack.ts:351`);
  SPEC says ancestry is checked "through the pushed commits", so it looks deliberate — a design question.
- Pipelines: `concurrency: replace` cancels the running deploy as soon as an approval-waiting run is created, even if
  the owner rejects it (SPEC 17.45.4 says so; design question). A Helm release whose only revision failed has no
  rollback record.
- Git polling: `MAX_PAGES = 10` (500 branches on Forgejo) can turn a branch pushed past the cap into a false
  "deleted" event; `RemotePoller.tick()` rejection unhandled on a DB error.
- External secrets: `forget()` during an in-flight read can hand out a value read with the old config.
- OOM retry of a lane run without a task starts outside its lane; `Scheduler.yielding` lists a project once per run.
- Accounts: `summedWindow` drops sessions created > 7 days before the window start (the `runs` counter only); a
  follow-up at exactly 30 days expires instead of firing.
- Usage: provisional take-back can leave negative hourly buckets (totals net out); the daily budget can understate
  by one turn's live part across the window start.
- Node: `run.exit` can overtake the last transcript entries after a reconnect; the node's "no longer reads its
  input" error is not in the master's `RESUMABLE_REFUSAL`; `task_merged` follow-ups look at the first 500 events only.
- DB/backups: SQLITE_BUSY from another process maps to a generic 500; the backup's synchronous `VACUUM` of the copy
  blocks the event loop on a large DB; a `git gc` during a backup copy can leave objects out.
- Security: `GET /usage/accounts` gives project controllers account names and utilization (API.md marks it O C,
  probably intended); whether a joining node can set the test-node label that `DELETE /nodes/:id` trusts.

## Coverage

| Area | Reviewed | Tried / found sound | Not reached (why) |
|---|---|---|---|
| Scheduler, placement, lanes | `scheduler/service.ts` (all), `runs/placement.ts`, `resources.ts`, `tasks` next/select incl. ordered lanes, `lanes/service.ts` scope | slot and `max_lanes` accounting, test-session limits beside merges, merge/test holds, paused projects | design-variant splitting vs VM-923's merged check (noticed, untested) |
| Runs lifecycle | `runs/service.ts` start/stop/end/OOM retry, `dispatch.ts`, `release.ts`, node sweep/cordon | `onExit`/`onStatus` ignore ended runs; `wakeElsewhere` has no I/O window | stall monitor, run time-limit timers, salvage (time) |
| Accounts and usage | `accounts/service.ts`, `strategy.ts`, `limits.ts`, `usage/service.ts`, `insights.ts`, `budget.ts`, `history.ts` | balanced/pace scoring, VM-1163 discard, earliest reset, budget stop dedup, negative buckets in `until` | Codex limit/result interplay in `observe()` |
| Chat requests, follow-ups, steer | `chat-requests.ts` (all), `chat-secrets.ts`, `chat-owner-actions.ts`, `chat-progress.ts`, `chat-follow-ups.ts`, input/resume paths | settle/expiry atomic, follow-up inheritance, delivery to sleeping/ended controllers | full `scenarios-chat-requests*` e2e |
| Inbox and confirmations | `inbox/service.ts`, `stale.ts`, `morning-digest.ts`, `confirmations/service.ts`, `api/register.ts` wiring, push answer links | fingerprint, actor and nonce checks; bulk never approves; auto-resolve skips approvals | `live-answers.ts`, `controller-requests.ts` |
| Git | `receive-pack.ts` (all), `read-proxy.ts` push path, `webhooks/git.ts`, `git/poll.ts`, `mirrors.ts`, `fetch.ts`, `integrations/git-poll.ts` | only the own ref may change, no tags/deletes, readonly repos refused, push-cert refused, fetch errors never echo URLs | `merge-scan.ts` beyond its header |
| Integrations and pipelines | `pipelines/executor.ts` (all), every target, `redact.ts`, `secrets/external.ts`, `secrets-vault.ts`, notify adapters | redaction of errors/events/inbox, `..` in refs refused, adapter timeouts present, tokens scrubbed from errors | `integrations/ops.ts`, `mcp-proxy.ts`, `issue-intake.ts`, SMTP, github/gitlab/bitbucket error mapping beyond `provider-http.ts` (time) |
| DB | `db/database.ts`, migration guards, drop-table migrations, `dbmaint`, `sql-guard.ts`, `jobs/gc.ts`, history, `backups/**` | online copy consistent, master key handled, credential-table block holds, task writes synchronous (no version race) | SQLITE_BUSY under real multi-process contention (unit level impossible), dbmaint/import long transactions |
| API/CLI contract | all 443 routes from `shared/src/api/routes.ts`: owner fuzz (bad ids, encoded `..`, `%00`, huge/negative limits, wrong-typed bodies) | **no 5xx**; every CLI `.catch` is a best-effort lookup, none prints success after a failed call | — |
| Security | cross-project sweep with controller/dev/research tokens of project B on every run/controller route with A's ids; files, artifacts, attachments, bundles, docker actions, raw Fastify routes; SSRF in integration URLs and HTTP steps | path traversal guarded everywhere checked; HTTP steps reaching internal addresses is by design (SPEC 17.45.2) | browser and preview proxies in depth (owner-only), webhook delivery targets, MCP proxy |
| Node | spool, reconnect/replay, run reports, `runs.ts` stop/steer/input/reaping, `run-monitor.ts`, `self-update.ts` | spool drop vs resume race unreachable in practice | node temp dirs, update check beyond `recreateBody` |

## Recommendation

Fix the four P1s first (VM-1271, VM-1272, VM-1283, VM-1284): each is a contained change with its failing test
ready. Then the stuck-state P2s that cost work or money without anyone noticing: VM-1276, VM-1277, VM-1278, VM-1295
(runs that never end or end wrongly), VM-1287 and VM-1286 (rollbacks that damage production), VM-1270 and VM-1279/1280
(owner decisions that go wrong). The rest by milestone.

## Phased plan

1. P1 security fixes, one task each, each moving its repro test next to the code.
2. Run/node lifecycle P2s (VM-1274..1278, 1295, 1299): one lane, they touch `runs/` and `nodes/`.
3. Chat request and steer races (VM-1279..1281, 1296..1298): a shared per-request reservation fixes three of them.
4. Pipelines/git (VM-1273, 1286..1288) and data integrity (VM-1269, 1270, 1289..1294).
5. P3s, then a second hunt on the "not reached" column with the same harness.

## Open questions

None for the owner: every finding has its expected behaviour in SPEC/API/DECISIONS or a done task's acceptance. Two
unconfirmed items are design questions a dev run can raise if it touches the code (fast-forward to a known commit;
`concurrency: replace` with approval).

## Sources

- `docs/SPEC.md` (§3.3, §4.7.1 line 1155, §6, §10, §12 line 2943, §15, §17.5, §17.8, §17.18, §17.25, §17.27,
  §17.44.3–4, §17.45.2–5), `docs/API.md` (Owner confirmation, chat requests, Optimistic concurrency, `/usage`
  line 656, `/scheduler` line 442), `docs/DECISIONS.md` (2026-12-07 VM-989).
- Done tasks cited as acceptance: VM-4, VM-49, VM-172, VM-183, VM-252, VM-269/274, VM-322, VM-557, VM-630, VM-806,
  VM-883, VM-886, VM-887, VM-938, VM-984, VM-994, VM-1008, VM-1035.
- Tooling: `docs/research/backend-bug-hunt-2026-12-08/` (reviewer-brief.md, vitest.config.ts, repro/, findings.json,
  filed.json, file.py, known.md). Code locations per finding on this run's tree.
