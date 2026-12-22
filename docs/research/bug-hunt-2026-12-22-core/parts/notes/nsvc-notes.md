# Notes, area `nsvc`: the master's node service and the node side of it (third run)

The hunter was cut off by the account's usage limit before it wrote its notes. The lists below come from its commands.

## Read, as far as its commands show

"Opened" does not mean "finished": treat these files as started.

- `packages/master/src/nodes`: auto-update, auto-updater, devices, disk, node-update, orphans, packages-update, probes, problems, provision-guard, provision-sessions, provision-shell, provision, prune, service, tunnel, update-plan, updates
- `packages/master/src/doctor`: diagnostics
- `packages/node/src`: join, agent, data-dir, capabilities, tools, catalog, platforms, arch, nix, macos
- `packages/node/src/host`: darwin

## Not reached

Files of the area its commands never opened:

- `packages/master/src/nodes`: agent-memory, bootstrap-url, docker-actions, event-loop, exec, index, local, master-history, mounts, node-image, node-log, provision-agent, provision-evidence, provision-inspect, resource-history, thermal, vram
- `packages/master/src/tls`: node-tls, polyglot, x509
- `packages/master/src/doctor`: checks, index, live, local, service, watch
- `packages/master/src/observability`: context, index, master-log, master-metrics, metrics
- `packages/node/src/host`: detect, runtime, setup
- `packages/node/src/probe`: client, inventory, main, sea-entry, ws
