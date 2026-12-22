# Notes, area `nsvc`: the master's node service and the node side of it (third run)

The hunter was cut off by the account's usage limit before it wrote its notes. The lists below come from its commands.

## Read, as far as its commands show

"Opened" does not mean "finished": treat these files as started.

- `packages/master/src/nodes`: auto-update, auto-updater, devices, disk, node-update, orphans, packages-update, probes, problems, provision-guard, provision-sessions, provision-shell, provision, prune, service, tunnel, update-plan, updates
- `packages/master/src/doctor`: diagnostics
- `packages/node/src`: join, agent, data-dir, capabilities, tools, catalog, platforms, arch, nix, macos
- `packages/node/src/host`: darwin

## Read, no defect found (fourth run, the lead)

- `packages/master/src/nodes`: exec, docker-actions, mounts, node-log, master-history, resource-history, agent-memory, vram,
  orphans (besides VM-2337), thermal (besides its candidate); `doctor/service.ts`, `doctor/watch.ts`; `inbox/health.ts`.
- `packages/shared/src/config/cron.ts` with daylight saving; `db/repositories/idempotency.ts` and its use in `api/register.ts`.

## Not reached

Files of the area its commands never opened:

- `packages/master/src/nodes`: bootstrap-url, event-loop, index, local, node-image, provision-agent, provision-evidence, provision-inspect
- `packages/master/src/tls`: node-tls, polyglot, x509
- `packages/master/src/doctor`: checks, index, live, local
- `packages/master/src/observability`: context, index, master-log, master-metrics, metrics
- `packages/node/src/host`: detect, runtime, setup
- `packages/node/src/probe`: client, inventory, main, sea-entry, ws

## Leads

- `nodes/node-log.ts` `redactStream()` decodes each chunk of a followed node log by itself: a letter cut by a chunk border
  shows as a broken character, as in VM-2326 for command output. Not tested.
