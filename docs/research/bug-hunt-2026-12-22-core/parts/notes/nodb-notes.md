# nodb: disk, host runtime, workspace, engine, probe (packages/node)

Findings are in `candidates/nodb-*.json` or, once filed, in `findings.json`. Everything under Leads comes from reading
only unless it says otherwise.

## Read, no defect found

- `run-monitor.ts`, `gpu-usage.ts`, `host-inspect.ts`, `host/detect.ts`, `docker/engine.ts`.
- `disk.ts`, `host/runtime.ts`, `host/darwin.ts`, `host/setup.ts`, `workspace.ts`, `probe/{client,inventory,main,ws}.ts`,
  `join.ts`: read; no defect besides the candidates and the leads below.
- Around the area, in parts only: `runs.ts` (start, stop, adoption, post-run), `capabilities.ts`, master `nodes/disk.ts`,
  `nodes/probes.ts`, `runs/service.ts` (session keeping).

## Refuted

- A missing or renamed `merge_to` branch starts on an unborn branch: by design (SPEC 6.1, VM-69).
- "A login takes the account while a dead host run is re-adopted, so its last output is lost": not reachable as set up.
  The dead run's session lease still holds the account and the exclusive lock fails with `AccountBusyError`. With
  10 ms per systemctl call and no contention the last lines survived. The repro was deleted; it proved nothing.

## Leads

1. **Fast failure of a host run may lose its output.** `runs.ts` execute() awaits `stamps` (`imageInfo`, a Docker call)
   and trackAdoption between `runtime.start` and `handle.output()`. `done` in `host/runtime.ts` deletes the output files
   once the unit has ended and nobody reads. A CLI that exits at once while `imageInfo` is slow could lose its limit or
   login error. Test: stand-in CLI prints and exits 1, `imageInfo` answers after 1 s.
2. **Host run user with uid 1000 on a root node.** `sessionUser()` chowns `ws` before the clone, `cloneOnHost()` clones as
   root, `HostRuntime.chownRw()` skips a mount whose top folder already belongs to the run user: the cloned files may stay
   root's. The default `vibem` system user normally has another uid. Test: `processUid`/`chown` options and recorded commands.
3. **Read-only folders block removal on a node that is not root.** Checked only outside the product: `fs.rm` with
   `recursive, force` gives EACCES on a file in a 0555 folder of the same user. Go's module cache has such folders and
   `package-caches.ts` puts GOMODCACHE in the project cache, without `-modcacherw`. Purge, cache GC and session removal
   may fail there. Whether the callers handle it was not checked.
4. `probe/client.ts` runAsProbe waits for `close`: a command that leaves a background process with its output open runs
   into the timeout, is reported as timed out, and its group is killed.
5. `join.ts` masterHttps handles no error or close on the response: a connection cut in mid-body may never settle.
6. `disk.ts` GC: `<workspaces>/.ssh` counts as an unknown project's workspace (sshEnv() writes it again, so probably
   small). The workspaces step protects only `queued|starting|running` runs, not idle, limit-kept or salvaging sessions
   of archived projects.
7. HostSetups units (`<id>-setup`, `-root-setup`, `-repo-setup`) are not in the active set: a reapOrphans in flight at
   node start could take one. Tiny window.
8. `workspace.ts` caps git output at 16 MB: `rev-list --objects` of a very large push would fail the push.
9. An `[include]` in the session's `.git/config` refuses the run's work like the linked hook does (decided in task 338).

## Not reached

- A full disk during workspace preparation.
- Submodules: nothing seen that handles them, not tested.
- What a launchd stop or restart of the node does to host sessions on macOS. The two macOS candidates ran on Linux with
  stand-ins, never on a Mac; `nodb-mac-kills-foreign-process-group` has no control test.
- Salvage of uncommitted work when a work run ends normally.
- `host/runtime.ts` list() and adopt() with a failing systemctl (named in the failed-status finding, not tested).
- `repro/nodb-host-failed-status-call-ends-run-node.test.ts` is not from this reviewer; not read or run.
