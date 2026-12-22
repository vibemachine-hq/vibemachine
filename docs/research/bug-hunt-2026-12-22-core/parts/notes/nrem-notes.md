# nrem: unread files of the node, and of the master's node, update and doctor code

Findings are in `candidates/nrem-*.json` or, once filed, in `findings.json`. Everything under Leads comes from reading
only unless it says otherwise. No product test, gate or build was run.

## Read, no defect found

- Master: `doctor/{checks,diagnostics,index,local}.ts`, `nodes/{index,mounts,vram}.ts`,
  `updates/{smoke,status,whats-new}.ts`.
- Node: `config`, `docker/tunnel-target`, `heap-live`, `heap-sites`, `host-pty`, `master-tls`, `probe-bin`,
  `process-runtime`, `registry-test`, `restart-cause`, `run-stats`, `self-remove`, `smoke-run`, `ssh-key`,
  `system-info`, `test-runtime`, `test-update`.
- Read, with a finding or a lead: master `doctor/live.ts`, `nodes/provision-inspect.ts`; node `watchdog.ts`,
  `shedding.ts`, `node-exec-memory.ts`, `node-mounts.ts`, `registry-trust.ts`, `run-image-state.ts`.
- Around the area in full: node `self-update.ts`, `purge.ts`; master `nodes/node-log.ts`;
  `packages/shared/src/schemas/node-mounts-rules.ts`.
- Around the area in parts: node `main.ts`, `metrics.ts`, `capabilities.ts`, `runs.ts` (start to output, control,
  shedding, orphans, end), `agent.ts`, `disk.ts`, `test-machines.ts`, `docker/runtime.ts`, `host/runtime.ts` (attach,
  chownRw), `workspace.ts` (reap, release); master `nodes/{local,update-plan,provision-guard,probes,service}.ts`,
  `updates/release-check.ts`, `projects/trash.ts`, `nodes/disk.ts`, `app.ts`.

## Refuted

- Self removal and self update find their container by `hostname()`: no doc or installer starts the node with host
  networking or `--hostname`, so it is the container id.
- Run memory on cgroup v1, the watchdog's queue, ack and recovery order, the restart-cause report: sound by reading.
- `HostRuntime.chownRw()` on a workspace: see lead 1 below, not refuted, only not run.

## Leads

