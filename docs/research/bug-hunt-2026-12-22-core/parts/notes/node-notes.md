# VM-2222 reviewer notes: node agent run runtime (prefix `node`)

Started 11:04 UTC, stopped 11:16 UTC on the lead's word (planned end 13:20). One finding proven:
`node-relay-continuation-no-input.json`. Every lead below comes from reading code only: no repro was written or run for
it, so it is neither confirmed nor refuted. Line numbers are of this tree (cd36562a9).

Helper for the next run: `docs/research/bug-hunt-2026-12-22-core/repro/node-harness.ts`. The proven repro uses `world`,
`recorder`, `run`, `until` and the Claude line helpers. `Containers`/`die` (containers that outlive the node process),
`fakeSystemd`/`mortal`/`collect` and `within` are adapted from runs.test.ts and host/runtime.test.ts but have not been
run yet: check them with a passing control first.

## Leads, strongest first

1. runs.ts:986-1014 `adoptRun` + 2550-2564 `drain`: a node stop while a re-adopted run still waits for the master's secrets seems to kill the session (`handle.stop(0)` runs before the `closing.signal.aborted` return). To check: Containers, second executor with requestSecrets rejecting `{code:'disconnected'}`, `adoptRuns()`, `drain()`, expect `box('c1').exit` undefined and a third executor adopting it. Against SPEC §6.1 step 4. Likely priority 2.
2. runs.ts:986-1014 + 2570-2614 `stop`, 1319-1442 `salvageLostRun`, 1448-1469 `keepLostSession`: a stop that arrives during re-adoption (master delivers a pending stop at hello, master runs/service.ts:1591-1610) seems to end with no push and no `run.exit`. To check: stop() while adoptSecrets retries, then non-adopt secrets WITH `VIBEM_TOKEN`; expect an exit `stopped`. Also check whether the master notices the missing run by itself. Sibling of VM-2014.
3. main.ts:580-587 stop order + agent.ts:1733-1737 `reportRun`: `agent.stop()` closes the socket before `caps.runs.drain()`, and exits reported after that sit only in the in-memory `runReports`; the run state is already dropped, so the master may end the run `lost`. To check: replay main's stop order with a fake socket (see packages/node/src/agent-exit-resend.test.ts, not read yet). Related VM-1295, VM-630.
4. host/runtime.ts:694-742 `done` / 751-780 `output`: output files are closed when the unit ended and nobody reads yet (`readers === 0`), then `output()` returns at once: last result/limit lines lost on re-adoption or a fast failure. To check: adopt an ended unit, wait for `done`, then `collect()`.
5. host/runtime.ts:673-683 (ended poll) and 602-615 (start wait): the exit code of `systemctl show` is ignored, so one failed call may read as "unit gone" = exit 0 while the unit runs on. To check: fakeSystemd wrapper answering `{code:1, stdout:''}` once.
6. host/runtime.ts:636-650 `adopt` + 694-742: after a host reboot transient units are gone but state files stay: may be reported exit 0 / succeeded instead of salvaged (VM-155). To check: kill the child, `units.clear()`, adopt, expect not exit 0; then the same through RunExecutor.
7. runs.ts:3996-4022 + `AdoptState` 4867-4898: a pending wake-up and background jobs are not saved, so a holding session may get its stdin closed right after re-adoption (VM-213, VM-338, VM-958). To check: print a ScheduleWakeup call + result, die, adopt, expect `inputEnded` false.
8. runs.ts:4142-4147 interrupted resume (VM-1774): reuses the io dir like the proven finding. To check: that an interrupted result really writes `stdin.eof` first (`settleInput`, 2905-2994); if so add a second case to that repro, not a new finding.
9. host/runtime.ts:783-796 `stop` uses `systemctl kill --kill-whom=all`: I believe the option was `--kill-who` before systemd 252, while Ubuntu 22.04 (249) is supported (VM-714). From memory, not looked up: check the systemd man page/NEWS first.
10. docker/runtime.ts:761-807 `adopt` skips by line count of `docker logs`; createBody (152-255) sets no LogConfig: with log rotation in the daemon, new output may be skipped. To check: what SPEC/OPERATIONS say about log drivers. Likely priority 3.
11. runs.ts:1341-1363 `salvageLostRun`: any error code other than the retried ones counts as a refusal and drops the work, incl. the master's internal `failed` (master nodes/service.ts ~2889) and the agent's `insecure`. To check: requestSecrets rejecting `{code:'failed'}` once, expect no release before a push.

Weaker, not thought through: an exception in the output loop (e.g. ENOSPC in the spool) skips post-run git (runs.ts:4293-4300); a refused adoption may leave Docker-in-run siblings (`RunDockerProxy.cleanup`); background processes of an ended shared-container session (docker/runtime.ts:820-1066); setTimeout overflow above 24.8 days for minute limits (check schema maxima); a torn JSON line in the stdin pipe when the node dies mid-write.

## Refuted

- spool.ts scanFile does not break at U+2028/U+2029 (Node 22 readline tried).
- SIGINT reaches the CLI behind the stdin relay in Docker (tini `-g` in the run image; by reading).
- A lease lost to a login during re-adoption is intended (`adopt.leaseKey`, DECISIONS.md ~5873).

## Read, nothing found beyond the leads (reading only, no tests)

runs.ts, stdin-relay.ts, spool.ts, lines.ts, docker/runtime.ts, host/runtime.ts in full; agent.ts 500-700 and 1420-1877; main.ts 440-660. Master side only where the node calls it: secrets/session.ts, runs/salvage.ts, parts of runs/dispatch.ts, runs/service.ts and nodes/service.ts. The shared container's join/leave race (VM-2121) looked sound.

## Not reached

docker/engine.ts, socket-proxy.ts, proxy-policy.ts, deploy-proxy.ts; workspace.ts, clone-plan.ts, clone-snapshot.ts; attachments.ts (VM-2106), files.ts (path escapes); terminals.ts, node-exec.ts, tunnel.ts, test-machines.ts; images.ts, disk.ts, purge.ts, egress/; host/setup.ts, host/detect.ts; codex-limits.ts (VM-1984); data-dir.ts locks (VM-2034); node-protocol.ts; agent.ts 700-1420. Clock jumps and binary/partial UTF-8 output were not tested.
