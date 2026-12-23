# nrem: unread files of the node, and of the master's node, update and doctor code

Findings are in `candidates/nrem-*.json` or, once filed, in `findings.json`. Everything under Leads comes from reading
only unless it says otherwise. No product test, gate or build was run. All 33 files of the area list were read in full.

## Read, no defect found

- Master: `doctor/{checks,diagnostics,index,local}.ts`, `nodes/{index,mounts,vram,node-log,node-image,event-loop,
  provision-evidence}.ts`, `updates/{smoke,status,whats-new,release-check}.ts`, `tls/{node-tls,polyglot,x509}.ts`,
  `observability/{context,index,master-log,master-metrics,metrics}.ts`.
- Node: `config`, `docker/tunnel-target`, `heap-live`, `heap-sites`, `host-pty`, `master-tls`, `probe-bin`,
  `process-runtime`, `registry-test`, `restart-cause`, `run-stats`, `self-remove`, `self-update`, `smoke-run`, `ssh-key`,
  `system-info`, `test-runtime`, `test-update`, `probe/sea-entry`.
- `packages/shared/src/schemas/node-mounts-rules.ts`, `images/vibemachine-run/{entrypoint.sh,vibem-clone.mjs}`.
- Read, with a finding or a lead: master `doctor/live.ts`, `nodes/{local,bootstrap-url,provision-agent,
  provision-inspect}.ts`; node `watchdog`, `shedding`, `node-exec-memory`, `node-mounts`, `registry-trust`,
  `run-image-state`, `purge`, `disk`.
- In parts: node `main.ts`, `metrics.ts`, `capabilities.ts`, `runs.ts` (start to output, control, shedding, orphans,
  end), `agent.ts`, `test-machines.ts`, `docker/runtime.ts`, `host/runtime.ts` (attach, chownRw), `workspace.ts` (reap,
  release), `join.ts`, `probe/client.ts`, `package-caches.ts`; master `nodes/{update-plan,provision-guard,
  provision-sessions,probes,service,disk,orphans}.ts`, `projects/trash.ts`, `api/{nodes,provision}.ts`, `app.ts`;
  `images/vibemachine/entrypoint.sh`, `images/native/install.sh` (join).

## Refuted

- Self removal and self update find their container by `hostname()`: no doc or installer starts the node with host
  networking or `--hostname`, so it is the container id.
- Run memory on cgroup v1, the watchdog's queue, ack and recovery order, the restart-cause report: sound by reading.
- nsvc lead, `redactStream()` cuts letters: each log line is a write of its own and shorter than any cut seen; the same
  pattern in the output of commands is VM-2326.
- nodb lead 6, disk cleanup of the internal project: `projects.list()` includes it, so its sessions are not "unknown".

## Leads

1. **nodb lead 2, narrowed.** A host run on a root node whose `VIBEM_HOST_RUN_USER` has uid:gid 1000:1000: the session
   folder already belongs to 1000:1000 (sessionOwner), `cloneOnHost()` clones as root, `chownRw()` looks at the top only
   and skips it, so the cloned files stay root's. The default user `vibem` has another uid and is not affected. Needs root to run.
2. `AdoptState` (`runs.ts:4934`) keeps neither `shed` nor a CPU limit set by the owner: a node restart during load
   shedding leaves the run at half its CPUs. Same cause as VM-2287, an addition to it.
3. Watchdog: a master in a crash loop that welcomes the node at least every `after_minutes` never triggers the alarm.
4. Self-update helper killed (reboot) between stopping the old container and creating the new one: the node stays down
   as `<name>-old`; nothing seen that picks it up. A window of seconds.
5. Node removal with wipe: a test machine there that belongs to a run on another node is not among the kinds reaped, and
   nothing enforces its expiry any more.
6. `tls/node-tls.ts`: an empty `ca.crt` (power loss seconds after the very first start, no fsync) makes `ensure()` throw
   at each start. A new `server.key` next to the old certificate heals itself: the reason to renew is still there.
7. `registry-trust.ts`: two helpers at once share `ca.crt.new`; the second `mv` fails and is reported as an error.
8. `node-exec-memory.ts`: a process that leaves the session and is orphaned between two looks (100 ms) is not counted.
9. `node-mounts.ts`: `entries()` returns `[]` for a directory the node cannot read, so the login check passes.
10. `updates/release-check.ts`: a failed check counts as done for a whole `updates.interval_hours` (a boot before the
    network is up).
11. `packages/nixpkgs.ts` releasePrefix(): on an unstable channel the listing starts at the version of the current
    release, so a commit from before the last branch-off is reported as not found.
12. nodb lead 4 (`runAsProbe` waits for `close`): a command that leaves a background process with its output open runs
    into the timeout. Read again, not tested.

## Not reached

- nodb leads 7, 8 and 9, and its "Not reached" list.
- The rel list except the run image's entrypoint and clone script: the integration and release scripts, `nightly.mjs`,
  the checks of the gate (`secret-scan`, `public-tree-check`, `license-check`, `tree-files-check`), Dockerfiles, `ci.yml`.
- The five other differences of the built-in node (GPU use and facts, peak memory, OS updates, late heartbeats) are read,
  not run. macOS paths and a real systemd or Docker were never used.
