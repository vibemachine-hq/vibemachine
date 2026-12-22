# Saving uncommitted work, terminals, the node's channel (salv)

## Read, no defect found
Read in full, nothing found:
- `packages/master/src/api/terminals.ts`
- `packages/master/src/nodes/exec.ts`
- `packages/master/src/nodes/orphans.ts`
- `packages/master/src/nodes/prune.ts`
- `packages/master/src/jobs/script-exit.ts`
- `packages/node/src/attachments.ts`
- `packages/node/src/git-env.ts`
- `packages/node/src/node-exec.ts` (see Refuted)
- `packages/node/src/tunnel.ts` (see lead 5)
- `images/vibemachine-run/vibem-clone.mjs`

Read in full, defects are in the salv findings:
- `packages/master/src/runs/salvage.ts`
- `packages/master/src/terminals/service.ts`
- `packages/node/src/terminals.ts`
- `packages/node/src/files.ts`

Read in part only:
- `packages/node/src/agent.ts` 700-1878 without 1420-1460; `packages/node/src/disk.ts` 125-327;
  `packages/node/src/images.ts` 60-420; `packages/node/src/workspace.ts` 1-140 and 340-1800;
  `packages/node/src/main.ts` 380-600 in pieces; `packages/node/src/runs.ts` about 40 % (820-1700, 2020-2760, 3350-3890,
  4296-4480 and pieces between).
- `packages/master/src/secrets/session.ts` 55-164; pieces of `packages/master/src/nodes/service.ts` (request, terminal, exec,
  secrets request, start of hello), `packages/master/src/app.ts` (wiring), `packages/master/src/runs/service.ts` (end, wake,
  resume, setup retry), `packages/master/src/runs/dispatch.ts` (resume, payload, exit, node sessions),
  `packages/web/src/pages/workbench/TerminalPane.tsx`.

Fixes, read as diffs only: VM-2256, VM-2274, VM-2300 (see the salv-terminal findings), VM-2220 (no race between resume and
salvage found), VM-2335, VM-2336, VM-2370, VM-2234.

## Refuted
- `pipeWindowed` leaks the upstream when the browser goes away: the callers destroy it on `close` (read, not run).
- A chat's uncommitted files are lost at sleep: it commits and pushes them before it sleeps (tasks 501, 523). They are
  lost when a turn ends with an error: salv-failed-chat-turn-loses-files.
- A node that restarts fast asks for its rescue tokens while the master still counts the run as running, gets the whole
  env and keeps the session as sleeping: `onNodeSessions` marks the run lost with the hello, before the node can ask.
- Folders of sessions that the master ended while the node was away stay: by design for 14 days (SPEC 10, VM-288).
- The uncommitted files of a run kept on a limit go when it is ended after 36 h: by design (SPEC 6.4).
- `node-exec.ts`: a background child that left the process group (`setsid`) and holds stdout keeps the node's answer back
  until it ends, also past the time limit (tried: 6 s instead of 1 s). The master gives up by itself after the limit plus
  a grace, so only the exit code and the output count are lost.
- A `run.salvaged` report sent on a dying connection is lost (only `run.exit` is confirmed): part of VM-2286's fix.
- nrt-notes calls `images.ts` sound: not for runs that share a build, see salv-shared-image-build-aborted.

## Leads
1. `runs.ts` salvageTerminal() and salvageLostRun(): every error code of `secrets.request` except `disconnected` and
   `timeout` counts as a refusal, and the checkout is deleted. That includes `failed`, the master's answer to its own
   internal error (`nodes/service.ts` onSecretsRequest). Missing: a cause that happens in practice; the master's shutdown
   is none, the nodes are disconnected before the database closes.
2. `workspace.ts` readState(): any read error of `state.json` (too many open files, a file cut by a power loss) counts as
   "new session", and prepare() deletes the worktree of a kept one. Missing: a cause that happens in practice.
3. `terminals/service.ts` kept(): a `kept` report handled while the retry runs revokes the tokens of that push. The next
   hourly try repairs it.
4. A node killed between `release` and `dropTerminalState` leaves a "not saved yet" inbox item for 7 days.
5. `tunnel.ts` HTTP: a response that ends before the request body leaves the request socket open.
6. Submodules: nothing clones, pushes or saves them.
7. `runs.ts` commitAfterExit(): work runs that end `failed` or `limited` in their first 5 minutes, or are killed for
   memory, lose uncommitted files like chats do. The SPEC promises it for interactive sessions only.
8. `images.ts` cacheKeyOf(): file modes and symlinks of the build context are not part of the key, so a `chmod +x` alone
   does not rebuild the project image. Not tried.

## Not reached
- A full disk during prepare; a changed default branch.
- `packages/node/src/workspace.ts` 141-340 and from 1800; mergeBranch() with a git error (a merge-tree that fails for another
  reason than a conflict is reported as a conflict: read, not tried).
- `packages/node/src/host/runtime.ts` (only list and reapOrphans read), `packages/node/src/host/darwin.ts`,
  `packages/node/src/agent.ts` 1-700, the rest of `packages/node/src/runs.ts`.

## For the lead
- salv-failed-resume-deletes-session: more triggers with the same cause, found by reading: the node stops (an update)
  while the session waits for its account (execute(): the lease wait is aborted, the end is `failed`), a CLI or tool that
  cannot be installed, a missing required mount.
- salv-resume-after-repo-added has a third failing test since it was filed: a repo whose folder was changed in the project
  (`path`) breaks the wake-up the same way.
- salv-terminal-end-lost: node `terminals.ts` close() is at :508, the 30 s limit in `nodes/service.ts` at :1757, master
  list() at :514-516 and close() at :563; some line numbers of my first texts were estimates.
