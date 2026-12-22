# Saving uncommitted work, terminals, the node's channel (salv)

## Read, no defect found
- Fixes: VM-2256, VM-2274, VM-2300 (but see the salv-terminal candidates), VM-2220 (resume against salvage: no race
  found), VM-2335 (`git/pack-spool.ts`, `read-proxy.ts`), VM-2336 (`jobs/script-exit.ts`, `runs/diagnoses.ts`), VM-2370
  (`pipelines/targets/{shell,node,via-node}.ts`), VM-2234 (`inbox/health-events.ts`).
- Master: `nodes/exec.ts`, `nodes/orphans.ts`, `nodes/prune.ts`, `api/terminals.ts`, most of `secrets/session.ts`; in
  parts `runs/salvage.ts`, `terminals/service.ts` (defects: candidates), `nodes/service.ts` (request, terminal, secrets
  request, start of hello), `app.ts` (wiring), `runs/service.ts` (end, wake, resume), `runs/dispatch.ts` (resume, payload).
- Node: `tunnel.ts`, `node-exec.ts`, `attachments.ts`, `git-env.ts`, `disk.ts` 125-420, `agent.ts` 700-1560 and
  1836-1878 (streams, execs and test-machine copies end when the connection goes), `main.ts` 380-600 in parts, `runs.ts`
  820-985, 1130-1700, 2020-2760, 3500-3660, 4296-4460, `workspace.ts` 1-1490, `terminals.ts`, `files.ts`.
- `images/vibemachine-run/vibem-clone.mjs`; web `TerminalPane.tsx` in parts.

## Refuted
- `pipeWindowed` leaks the upstream when the browser goes away: the callers destroy it on `close` (read, not run).
- A chat's uncommitted files are lost at sleep: it commits and pushes them before it sleeps (task 523). A run kept on a
  usage limit does not: see salv-failed-resume-deletes-session.

## Leads
1. `runs.ts` salvageTerminal() and salvageLostRun(): every error code of `secrets.request` except `disconnected` and
   `timeout` counts as a refusal, and the checkout is deleted. That includes `failed`, the master's answer to its own
   internal error (`nodes/service.ts` onSecretsRequest). Missing: a cause that happens in practice.
2. `main.ts` calls `reapOrphans()` once, at start. If Docker is not up yet, `running` is null and nothing is salvaged
   until the next start of the node. Missing: a test, and whether a native unit waits for Docker.
3. A lost run whose rescue push fails is reported to nobody (salvageLostRun: `if (failed.length) return`), also when
   another repo was pushed. The retry at the next start is in the SPEC; the silence is not.
4. `terminals/service.ts` kept(): a `kept` report handled while the retry runs revokes the tokens of that push.
5. A node killed between `release` and `dropTerminalState` leaves a "not saved yet" inbox item for 7 days.
6. An answer to `terminal.list` lost after the node emptied its `ended` list loses the report.
7. `node-exec.ts`: a child that left the process group and holds stdout keeps `close` from coming after the time limit.
8. `tunnel.ts` HTTP: a response that ends before the request body leaves the request socket open.
9. Submodules: nothing clones, pushes or saves them.
10. A repo removed from a project, or with another path, while a session sleeps (sibling of
    salv-resume-after-repo-added): not tried.

## Not reached
`node/src/images.ts`, `master/src/nodes/provision-inspect.ts`, `workspace.ts` from line 1490 (mergeBranch,
syncBrowseCopy), a full disk during prepare, a changed default branch.

## For the lead
- Line numbers in candidates the verifier has already taken over: salv-terminal-slow-close: node `terminals.ts` close() is
  at :508 (not :532), `nodes/service.ts` terminal() limit at :1757 (not :1759). salv-terminal-list-during-close: list()
  :514-516, close() :563.
- salv-failed-resume-deletes-session and salv-resume-after-repo-added belong together: the first turns the second, and
  every passing error at a wake-up, into lost work.
