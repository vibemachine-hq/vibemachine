# Notes of the CLI + node service reviewer (stopped early, 11:22 UTC)

Proven findings: the eight `cli-*.json` files here. The node half has no proven finding: only `service.ts` was read in full.
Every lead below comes from reading code. None has a repro.

## Leads: node service (start here)

- `packages/master/src/api/nodes.ts:411` (deleteNode): active runs block a removal only while the node is connected. Removing an offline node inside the lost grace sets its runs' `node_id` to null (FK), and `sweepLost` (`nodes/service.ts:3143`) works per node, so the runs may stay `running` for good. Check: does anything end active runs without a node (`runs/dispatch.ts:984-1011`, start-up sweep)? Also what stays in `accounts.nodes`, `node_states` and queued jobs of the node.
- `packages/master/src/nodes/service.ts:3107` (sweep) and `:3296` (heldCordon): nodes cordoned `protocol_mismatch`, `image_update`, `auto_update` or `update_plan` never become `unreachable`, and `sweepLost` needs that status. A node that never comes back from an update, or is two protocols behind after a master update, may keep its runs `running`. Sibling of VM-1278; the sweep comment leaves these cordons alone on purpose. Check: the failure path in `node-update.ts` (about 500-620), and runs that survive an agent restart (VM-1673).
- `packages/master/src/nodes/service.ts:2042` (testMachineCopyIn): the request promise has no handler until the first chunk is sent. If the node disconnects before the first upload chunk arrives, its rejection is unhandled, and grep finds no `unhandledRejection` handler in the master, so Node would exit. Check: fake socket, a source that never yields, emit `close`, listen for `unhandledRejection`. Same function: a node error before the last chunk becomes "test machine ended before acknowledging the archive chunk"; check `copyInError` in `runs/test-machines.ts`.
- `packages/master/src/nodes/service.ts:2330` (patch): `node.renamed` is published with actor `owner` although `actor` is a parameter and PATCH /nodes/:id is open to the global controller (`routes.ts:5068`). Wrong audit entry; needs a short test.
- `packages/master/src/nodes/service.ts:2668` (onMessage) and `:2911` (onHello): no check that the socket is still the node's current one. A late hello of a replaced socket would call `runReports.lost` with an old `active_runs` list. Check: does `ws` still deliver messages after our `close()`, and can a node produce this order?
- `packages/master/src/nodes/service.ts:1025` (pendingLogins): a device login is reported failed only at the node's next hello. Check what the account shows when the node never returns.

## Leads: CLI

- `packages/cli/src/commands/tasks.ts:880-895` (task add --attach): the task exists before the attachments are sent; if they are refused, exit 1 without the new key, and a retry may file a duplicate. Check: which limits can refuse here, and whether the duplicate check stops the retry.
- `packages/cli/src/commands/accounts.ts:179-201` (account login --wait): compares this machine's clock (minus 5 s) with the master's `last_login_at`. A clock that is ahead would wait 16 min and fail. It uses real timers, not `ctx.io`.
- `packages/cli/src/commands/artifacts.ts` (artifact get, task files): the target path comes from the stored artifact name. Check: does the master refuse `/` and `..` in `name` at upload, and can two files of one task share a name (the second would overwrite the first)?
- `packages/cli/src/commands/runs.ts:994` (controller chat ls): `list: true` but `ctx.print`, so `--limit/--cursor/--all/--fields/--filter` are accepted and ignored.
- `packages/cli/src/commands/ops.ts:508` (backup): returns before the result checks with `--json`, like `container prune`. Check whether a failure can hide there.
- `packages/cli/src/commands/nodes.ts:886` (node gc --apply): item errors are printed, exit 0.
- `packages/cli/src/context.ts` (call): two retries without a delay; wait loops (`ops.ts:111` follow, `job wait`, `run log -f`) may die on a short master restart.
- `packages/cli/src/http.ts` (nodeFetch): no timeout, may hang on a half-open connection.
- `packages/cli/src/commands/inbox.ts` (inbox resolve --if-version): goes through the bulk route; check whether the version is sent.
- `packages/cli/src/commands/accounts.ts` (setup-token finish --priority abc): `Number()` gives NaN, sent as null.
- `packages/cli/src/raw.ts` (attachmentUploader): sends only `--project`, not `$VIBEM_PROJECT`.
- approve-request `--opt yes=...`: check whether a custom option can count as approved. inbox wait `--json`: prints nothing on stdout at the timeout.

## Read, no defect found

- CLI: command.ts, http.ts, io.ts, attachments.ts, index.ts, raw.ts, bin.ts, settings.ts, shared client core; commands waits, test-machines, doctor, core, system, chat-requests, registry, containers, knowledge. Intended, not bugs: EPIPE exits 0; `account check/refresh --json` exits 0 on a refusal (VM-2209); `pipeline wait` exits 1 only on a timeout; `node logs -f` on a node that cannot be followed exits 0 (DECISIONS:2115).
- `nodes/service.ts`: requests time out and are rejected when the socket closes; silent sockets are closed; a join token is deleted in the join transaction (expiry is in `tokens.resolve`, not read); a test machine's token cannot take over another node; cordon, drain and uncordon agree with the repository's rule for clearing the reason; attachment streams have a window and an ack timeout; liveness uses receipt time, so a node's clock does not matter.

## Not reached

- CLI: packages, tools, dbmaint (output was cut), integrations, lanes, schedules, runbooks, automations, skills, mcp, permissions, project-archive, project-template, project-config-sync, project-pins, usage, flaky, cycle, browsers, terminals, diagnoses, slugs, run-profile; src/{mcp,repo-git,import-folder,tar-stream,resolve,suggest}.ts; shared wait.ts.
- Node service: node-update.ts from line 330, auto-updater, update-plan, updates, provision-*, probes, devices, problems, orphans, disk, exec, tunnel, prune, packages-update, vram, thermal, local; tls/, doctor/, observability/, browsers/, lock.ts; node agent.ts and hello.ts.
- The four earlier hunts' "unconfirmed" lists were not read.
