# VM-1567 — Root cause of the steamdeck clone hang of 2026-12-11 07:20Z

Research for [VM-1567](vibem task show VM-1567), a follow-up of the P0 bug VM-1560 (in review, branch
`vibem/run-01M9J457JH8YJ49KP65WCR6ESA`: `46f55e04`, `47d474a4`, `e5aaf738`). Research run 01M9J59DGP65VQEFCDKXPSCPYS,
2026-12-11. The node and master ran build `0.5.0+6c9a98df` at the time (run stamps), so the code below is quoted from
`6c9a98df` and checked against `develop` (`f1a44bd6`). Line numbers are `develop`'s.

## 1. Question

From 07:20Z to 07:42Z every fresh clone on node steamdeck hung and failed with
`clone failed: the clone step exited with 143` after 10.5–11 min. VM-1560 made stalls fail fast, but its dev run could not
read the evidence (node log, master log, `/system/git-proxy`), which is owner-only. This task asks what hung, and why the
first of two clones started 0.5 s apart hung while the second finished.

## 2. Current state: what the readable evidence shows

### 2.1 Timeline (run system logs, activity log; all on steamdeck, project vibe-machine)

| time (Z) | event |
|---|---|
| 06:27:59 | last run on steamdeck ends; the node then sits **idle for 52 min** (`vibem run ls --node steamdeck`) |
| 07:20:21.4 | test run `…K9SB1K` queued; `workspace started` 07:20:22.198 |
| 07:20:21.9 | test run `…SJW04P` queued; `workspace started` 07:20:22.199; **`workspace ok (7.8 s)`** 07:20:30; agent ran; its post-run push through the master's proxy worked (`push ok (9.2 s)`, 07:20:46) |
| 07:20:51.4 | test run `…S3CQ0V`; `workspace started` 07:20:51.633 |
| **07:30:58.438** | `docker.orphan_stopped`: *stopped orphaned container vibem-run-01m9hzjw5ngjj84cwj23k9sb1k-clone on steamdeck (**run unknown**)* |
| 07:30:58.458 | `…K9SB1K`: `workspace failed (10 min 36 s) clone failed: the clone step exited with 143` |
| 07:31:01.4 | test run `…26RV1Y`; `workspace started` 07:31:01.655 |
| ~07:33 | controller session on the master node: full clone of `workspace` through the master proxy in 10 s, ls-remote 0.7 s (VM-1560 description) |
| **07:31:58.351** | `docker.orphan_stopped` … `…eks3cq0v-clone` (run unknown) → 07:31:58.371 `…S3CQ0V` failed, exit 143 (11 min 7 s) |
| **07:41:58.479** | `docker.orphan_stopped` … `…26rv1y-clone` (run unknown) → 07:41:58.962 `…26RV1Y` failed, exit 143 (10 min 57 s) |
| 07:41:59 | project loop stalled (cooldown until 08:41:59); **no run on steamdeck until 08:40:17** |
| 08:40 | owner restarts the steamdeck node agent; the next run (08:40:17) clones in 11.4 s |

In none of the three failed runs did the clone step print a line that was not a marker. The reason has nothing after
`exited with 143` (`packages/node/src/runs.ts` appends the last 5 non-marker lines). Marker lines (`started`, `repo …`)
are consumed by the tracker, which forwards only `failed` (`runs.ts:3057`). So we cannot tell whether the script
started at all.

### 2.2 Confirmed: what killed the clones (exit 143) — the master's orphan sweeper

All three kills happened in the same millisecond window as a `docker.orphan_stopped … (run unknown)` event, each at
second :58 of a minute, which is the phase of a 60 s sweep. The code path:

1. The clone step runs in its own container with runtime id `` `${run.id}-clone` `` (`runs.ts:654`) and passes the
   label `vibem.run: run.id` (`runs.ts:693`).
2. `DockerRuntime` builds the container's labels as `{ ...spec.labels, …, [RUN_LABELS.run]: spec.runId }`
   (`packages/node/src/docker/runtime.ts:174`). This overwrites the label with `<run id>-clone`. The egress sidecar gets
   the same derived id (`runtime.ts:463`).
3. The node's inventory reports `run_id` from that label (`packages/node/src/docker/inventory.ts`, `toContainer`).
4. The master's `OrphanTracker.reason()` looks the run up: `runs.get('<id>-clone')` is not found, so the reason is
   `run_unknown` (`packages/master/src/nodes/orphans.ts:97`). A running orphan is stopped once
   `ORPHAN_GRACE_MS = 10 min` (`orphans.ts:28`) has passed since the sweep (every `ORPHAN_SWEEP_MS = 60 s`, `orphans.ts:30`)
   that first saw it. `container.stop` → SIGTERM → **exit 143**.

So every clone container counts as an orphan of an unknown run for its whole life. Normal clones (8 s) never reach the
grace period. A clone that is still going after 10 min is killed, whether it is stalled or making progress. This
explains the "~11 min" exactly and is **still true on `develop` and on the VM-1560 branch**. VM-1560's watchdog (120 s
without progress; 5 min without a first marker; 4 min after a progress marker, `clone-plan.ts:201-203` on that branch)
fires earlier for a real stall. But a big or slow clone that keeps making progress for more than 10 min is still killed
at 10–11 min by the sweeper with a bare exit 143. VM-1560's 30 min cap (`GIT_MAX_MS`, `vibem-clone.mjs:35` on the
branch) is never reached. Side effects:
- the master's Containers views flag every clone container as an orphan while it runs;
- the node's start-up reaper removes `kind=run` containers whose `vibem.run` is not an active run
  (`runtime.ts:742`, called on every agent start from `packages/node/src/main.ts:497`). A clone container in flight
  while the node restarts is therefore reaped even though VM-1299 keeps its run active;
- `${run.id}-commit` containers (`runs.ts:2052`, `kind: job`) carry a derived id too (short-lived, so harmless today);
- the hint shown with exit 143 ("Check the repo remotes and their credentials") points the owner the wrong way.

The sweeper only ended the hang. It did not cause it: the containers had already been silent for 10 minutes.

### 2.3 Ruled out as the cause of the 10-minute silence

| candidate | why it is ruled out |
|---|---|
| The master's git-proxy queue (`git.proxy_max_active` 4, `proxy_queue_wait_s` 600) | A waiting `POST git-upload-pack` gets a busy reply after 600 s (`proxy-limiter.ts:21`, `:143`). git would then fail with the busy text and exit 86 about 26 s **before** the 07:30:58 kill of `…K9SB1K`. Also, the controller's clone at ~07:33 was admitted at once, so no FIFO queue of steamdeck POSTs could still have been waiting. |
| The master's upstream (GitHub) stalling | The proxy streams upstream with a 120 s socket idle timeout (`read-proxy.ts:501`), which gives a 502 and a fast git error. The GitHub App token request has a 10 s timeout (`github-app.ts:270`). |
| A node-side lock on the clone path | `prepareInRun` (`workspace.ts:755`) only writes the plan and session config; `withLock` is used only for staging and browse dirs. Nothing serialises clones (as VM-1560 found too). |
| A plain network failure (refused, unreachable, black-holed SYN, TLS handshake timeout) | These fail within ~3 s (EHOSTUNREACH), ~67–131 s (Linux SYN retries, kernel docs) or 300 s (libcurl's default connect timeout, which covers protocol handshakes such as TLS), each with a `failed` marker and exit 86. None was seen. |
| The session credential helper | Local shell, no network (`meta/git-credential-vibem`). A missing token is a fast 401. |
| The clone script's own timeout | 30 min per git command at `6c9a98df` (`vibem-clone.mjs:44`). |
| Secrets/dispatch | `secrets ok` and `workspace started` were logged for every run. |

### 2.4 Still open: two hypotheses the readable data cannot tell apart

A silent 10-minute hang with no error needs a process that is blocked and not timing out. Two places fit:

- **H1: the entrypoint never got its secrets line.** With secrets, the node attaches to the container (hijacked
  `POST /attach`, `packages/node/src/docker/engine.ts:392`; no timeout), starts it, writes the base64 secrets line and
  half-closes stdin (`runtime.ts:611`). The run image's entrypoint blocks in `IFS= read -r vibem_secrets`
  (`images/vibemachine-run/entrypoint.sh:40`) until a line or EOF arrives. If the stdin bytes never reach the container,
  it waits forever, prints nothing, and its state is `running`, which is what the sweeper saw. VM-1560's new reason
  "the clone step did not start" covers this case.
- **H2: git's TCP connection to the master stalls after it is set up.** At `6c9a98df`, git ran with `--quiet` and no
  low-speed limit. A connection that is set up and then stops moving data (lost return path, conntrack/NAT state, an
  address clash on the project bridge, an MTU black hole for full-size segments) hangs git silently and indefinitely.
  The master's proxy would see an `info/refs` that never completes, or a `POST` with a slot and no bytes.

What fits the pattern "the first of two concurrent clones hangs, the second works, every later one hangs":
- The node had been idle for 52 min, so the project network had most likely been removed when the last run released it
  (`runtime.ts:393`, `:403`). Both 07:20:21 runs then went through `acquireProjectNetwork` (`runtime.ts:379`: create the
  bridge, connect the node's own container) at the same moment. That is the one code path that differs from a normal
  start on a busy node. Two concurrent starts at 04:31:00 (10 s after a release) worked, so this race is not always fatal.
- The hung clone containers kept the project network in use the whole time (the refcount never reached 0), so it was
  never removed and recreated from 07:20 to 07:42. A bad network state (H2) would carry over to every later clone on that
  network. Nothing ran from 07:42 to 08:40, so **the node-agent restart is not proven to have fixed anything**: the state
  may have cleared at 07:41:58, when the last hung container went and the network went idle.
- My own run container on steamdeck now sits on `192.168.240.0/20` (gateway `192.168.240.1`, from `/proc/net/route`).
  The node agent reports `eth47` on that network (`vibem node show steamdeck`). The node has connected to project networks
  dozens of times, and Docker hands out the late `192.168.x.0/20` default pools. Recording this as a fact for the next
  person who checks address-pool exhaustion or clashes. It does not explain a silent hang alone: a clash with the LAN
  fails fast with EHOSTUNREACH.

H2 explains the carry-over through the shared network. H1 needs something stuck in the Docker daemon's attach path,
which a node-agent restart would not clear either. **I rank H2 above H1 but cannot confirm either.**

### 2.5 Owner-only evidence: gone (answered 2026-12-11 10:12Z)

- The master stores each node's log in its DB, keeping the **last 500 lines or 24 h**, across node restarts
  (`node_log_lines`, `NODE_LOG_KEEP_LINES = 500`, `packages/shared/src/schemas/node-log-rules.ts:9`).
  `vibem node logs steamdeck --tail 500` may still reach back to 07:20Z if the node logged little since.
- `GET /system/git-proxy` totals count since the master's start. If it has not restarted since 07:00Z,
  `aborted_waiting` (`proxy-limiter.ts:148`) and `errors` show whether steamdeck's POSTs waited in the queue or broke
  mid-stream.
- Asked the owner for both (inbox 01M9J5T39F4069ZYHY3XNCY0Y5, group `VM-1567-logs`).
- **Answer (controller, 2026-12-11 10:12Z): the logs are gone.** `vibem node logs steamdeck --tail 500` returned only
  20 lines, the newest from 2026-12-10: the node agent restarted at 08:40Z and the 07:15–07:45Z window is no longer
  stored. No `/system/git-proxy` totals were relayed either. The main cause (the orphan sweeper, VM-1568) is already
  found, so the owner did not chase the rest. H1 and H2 (§2.4) therefore stay open for good for this incident; they
  can only be told apart on the next stall, which steps 2–3 of §5 make self-documenting. (The node log kept far fewer
  than 500 lines across the restart, so "last 500 lines or 24 h" did not reach back even 3 h here.)

## 3. Options

**A. Close as "cause unknown" once VM-1560 merges.** VM-1560 turns the next stall into a 2–5 min failure with the stage.
Cost: nothing now. Risk: the next stall again leaves only a stage name. "Stalled in ref listing" still does not say
whether the packets, the master or the network were at fault, and the logs that would say expire again.

**B. Fix the confirmed sweeper bug only.** Keep `vibem.run=<run id>` on clone, commit and egress-sidecar containers so
they are never "run unknown". Cost: small (node runtime + tests). It removes the 10-min kill of healthy long clones and
the misleading exit 143, but it does nothing for the root cause.

**C. B + make the next stall diagnose itself (recommended).** When VM-1560's watchdog fires, the node captures a short
snapshot *before* killing the container and writes it into the run's system log, which runs and controllers can read:
- the container's processes (`docker top`): is it `sh` in `read` (H1) or `git-remote-https` (H2)?
- its TCP sockets (`/proc/net/tcp` via exec): state, send/recv queues to the master's address;
- its network, IP and MAC (inspect) and the project network's endpoints (an address clash);
- the age of the project network and how many of the node's own runs use it.

The master adds a per-run git-proxy trace to the same log (info/refs served, upload-pack queued/admitted/ended, bytes),
so "did the clone reach the master" becomes a fact. Cost: ~2 node tasks + 1 master task, no new dependencies, no
migrations (the run system log exists). Risk: low; capture is best-effort and time-boxed (≤ 5 s), and failures only log.

**D. C + a reproduction soak on a test machine.** Run two runs of one project 0.5 s apart on an *idle* Docker node (the
project network absent) many times, with the real Docker runtime. The cluster IT nodes have no Docker, and VM-1560 noted
the docker clone path is not covered end to end. Cost: one test task using `vibem test-machine` (dind, memory capped).
Risk: it may never reproduce. It is the only way to test H2's network-creation race without waiting for production.

## 4. Recommendation

**C, with D as a lower-priority follow-up.** The sweeper bug (B) is real, confirmed and independent of the hang. Fix it
first: it is cheap, and it stops healthy long clones from being killed. The root cause cannot be found from data a
dev, test or research run can read, and the owner-only logs expire in hours. So the lasting fix is to make the next
stall record its own evidence in the run's system log (C). The 07:20Z node log is gone (§2.5), so no addendum will
confirm or drop H1/H2 for this incident; C is the only remaining way to settle them.

## 5. Phased plan (each step ships alone)

1. **Clone containers keep their run's label** (bug, nodes): `DockerRuntime` takes `vibem.run` from
   `spec.labels` when given (`runtime.ts:174`, `:463`). The clone container, its egress sidecar and the commit
   container are labelled with the real run id (plus a role label such as `vibem.step=clone` so the views can tell them
   apart). The node's start reaper keeps them while their run is active. The clone step's failure hint for 137/143 says
   who stopped the container instead of pointing to credentials. Verify: `OrphanTracker.reason()` returns null for a
   clone container of a running run; a fake clone longer than `ORPHAN_GRACE_MS` survives a sweep; `scripts/cluster-it.sh`
   (node work rule).
2. **Stall snapshot** (feature, nodes; after VM-1560): `watchCloneStep`, and the script's stall kill via a final
   marker, write a bounded diagnostics block (processes, TCP sockets, network endpoints) into the `workspace failed`
   step's output before stopping the container. Verify: unit tests with a fake runtime `exec`/`inspect`; a stalled
   relay test shows `git-remote-https` and an ESTABLISHED socket with a zero queue; an attach that never delivers
   stdin shows `sh` in `read`.
3. **Per-run git-proxy trace** (feature, master): the read proxy appends `info/refs` and `upload-pack` lines (queued
   ms, admitted, ended, bytes, outcome) to the run's system log, rate-limited and without tokens. Verify:
   `read-proxy.test.ts` / `read-proxy-load.test.ts` rows. `vibem run log <run> --system` shows them.
4. **Concurrent-clone soak on a Docker test machine** (test, nodes): two runs of one project 0.5 s apart on an idle
   node, the project network absent, ×30, plus the same with the network present. Record pass/fail, durations and,
   on a hang, the snapshot from step 2. Verify: the IT script and its report in the handoff.
5. ~~**Addendum to this proposal** when the owner's logs arrive.~~ Dropped: the logs had expired when the owner was
   asked (§2.5, VM-1577); VM-1572 closed with it.

## 6. Open questions (owner)

- ~~Can you paste `vibem node logs steamdeck --tail 500` (07:15–07:45Z) and the `/system/git-proxy` totals into
  VM-1567 before they expire?~~ Answered 2026-12-11: no, the window is gone (§2.5; inbox 01M9J5T39F4069ZYHY3XNCY0Y5).
- Should runs or controllers get read access to their own node's log lines that mention their run ids? Each post-mortem
  like this one now depends on an owner relay. Not asked separately: steps 2–3 make it mostly unnecessary. This
  incident shows the cost: the question went out about 2 h after the stall (09:10Z), already after the node restart
  at 08:40Z, and the relay found nothing.

## 7. Sources

- Run system logs: `vibem run log 01M9HZJW5NGJJ84CWJ23K9SB1K --system`, `…01M9HZKSCV44ACWWD9EKS3CQ0V`,
  `…01M9HZJWM9RHPCS6WYQSSJW04P`, `…01M9J06D3BG3C524C3BA26RV1Y` (read 2026-12-11 09:00Z).
- Activity log 06:30–08:50Z (`vibem activity --since 2026-12-11T06:30:00Z`): `docker.orphan_stopped`, `run.*` events.
- `vibem run ls --node steamdeck --since 2026-12-11T04:00:00Z`; `vibem node show steamdeck` (09:00Z);
  `vibem config get git|network` (defaults: `proxy_max_active` 4, `proxy_queue_wait_s` 600; network policy `full`).
- VM-1560 task, notes and handoff (`vibem task show VM-1560`).
- Code at `6c9a98df` (the deployed build) and `develop` `f1a44bd6`: `packages/node/src/runs.ts:654,693,2052,3057`,
  `packages/node/src/docker/runtime.ts:174,379,393,403,463,611,742`, `packages/node/src/docker/engine.ts:392`,
  `packages/node/src/docker/inventory.ts` (`toContainer`), `packages/node/src/workspace.ts:755`,
  `packages/node/src/main.ts:497`, `packages/master/src/nodes/orphans.ts:28,30,97`,
  `packages/master/src/git/read-proxy.ts:352,501`, `packages/master/src/git/proxy-limiter.ts:21,143,148`,
  `packages/master/src/git/github-app.ts:270`, `images/vibemachine-run/entrypoint.sh:40`,
  `images/vibemachine-run/vibem-clone.mjs:44,87`, `packages/shared/src/schemas/node-log-rules.ts:9`.
- VM-1560 branch `vibem/run-01M9J457JH8YJ49KP65WCR6ESA`: `packages/node/src/clone-plan.ts:201-203`,
  `images/vibemachine-run/vibem-clone.mjs:33,35`.
- Linux `tcp_syn_retries` default 6: "corresponds to 67seconds (with tcp_syn_linear_timeouts = 4)", the final timeout
  "after 131seconds" (https://www.kernel.org/doc/Documentation/networking/ip-sysctl.rst, read 2026-12-11). libcurl's default connect timeout is 300 s and covers
  "all protocol handshakes and negotiations until there is an established connection": `CURLOPT_CONNECTTIMEOUT`
  (https://curl.se/libcurl/c/CURLOPT_CONNECTTIMEOUT.html, read 2026-12-11).

## 8. Addendum 2026-12-13 (VM-1717): the stall classified, H1/H2 closed

Written by dev run 01M9Q385R27SV8R9VQTXE08G6D after VM-1716. Sources: VM-1716's description, notes and handoff (the
owner's hotfix note of 03:23Z, the controller's notes of 00:36–03:31Z), the activity log since 03:00Z
(`vibem activity --since 2026-12-13T03:00:00Z`: `run.ended` events with their stamps) and this run's own system log.
A dev run reads only its own run's system log, so the other runs' proxy lines were not read directly (see §8.4).

### 8.1 What stalled on 2026-12-12/13: upstream cut, hidden by the proxy

| fact | source |
|---|---|
| 3 runs in a row on steamdeck (00:27, 00:29, 00:30Z) stalled at 44.0–44.8 of 50.7 MiB, `client gone after ~128 s` at the proxy | run system logs quoted in VM-1716 |
| The node's snapshot (VM-1569): `git-remote-https` in `do_select`, one ESTABLISHED socket to the master with send-q 0 / recv-q 0 | VM-1716 description |
| Clones through the proxy **from the master node** hung too (1–2 of 3); direct clones from GitHub never did | controller notes 00:36Z, 00:49Z, 01:08Z |
| During a stall the master had **no connection to GitHub left**: the upstream had cut the upload-pack answer; `forward()` piped the cut answer into the client's and never ended it | owner note 03:23Z (ss in the master's netns every 5 s; reproduced with plain Node 22) |
| The same POST from the master container without the proxy (fast, throttled, or paused 15/40/70 s) always got the whole pack | owner note 03:23Z |
| A master restart cleared it (5/5 ok); the hotfix (spool fetch packs at full speed, retry a cut pack 3x, end the client's answer on a cut) went to prod at 03:23Z as `0.5.2+8313f250` | controller note 03:31Z, owner note, run stamps |
| **Since the hotfix every run cloned: 7 of 7** (03:27Z–07:00Z, all on steamdeck, `vibem_version` `0.5.2+8313f250`); this run: 50.7 MiB in 4.0 s and 20.5 MiB in 1.3 s, no `trying again` line | activity log `run.ended`; `vibem run log 01M9Q385R27SV8R9VQTXE08G6D --system` |

**Class: upstream (GitHub cut the answer), turned into a silent hang by a proxy bug.** Not the network, not the node.
The proxy read the upstream at the client's pace (backpressure through the pipe), and the authenticated, slowly-read
answer was the one that got cut; read at full speed (direct clone, now the spooled path) it was not. The proxy's
"44 MiB down" counted bytes read from the upstream (`ures` data, `read-proxy.ts` at `339f3bec`); with the node's
queues empty and no upstream connection left, the missing ~6 MiB never reached the master.

### 8.2 H1 and H2

- **H1 (the entrypoint never got its secrets line): closed, not observed.** Every recorded stall since VM-1569/1570
  reached the pack stage with a proxy trace (ref listing served, upload-pack admitted, MiB transferred), so the
  container started and read its secrets. VM-1560's "the clone step did not start" reason has not been seen.
- **H2 (a set-up TCP connection stalls on the project network): closed, disproved for the observed stalls.** The node's
  socket had nothing queued in either direction, the master had nothing left to send (no upstream), the same hang
  happened from the master node (no steamdeck project network involved), and it went away with a master restart and
  then with a master-only fix while the node and its networks stayed as they were (node `0.5.2+339f3bec` before and
  after).
- **The 2026-12-11 incident (§2):** its evidence is gone (§2.5), so it cannot be classified with certainty. It fits the
  same mechanism: a silent git with no error and no low-speed limit at `6c9a98df`, and every clone on one node
  failing for 20 minutes while a controller clone at 07:33Z worked fits the intermittent proxy stall as well as H2's
  carry-over. §2.3's row "the master's upstream (GitHub) stalling — ruled out" was wrong for a cut (as opposed to a
  silent) upstream: the 120 s socket timeout never fires when the upstream socket is closed, and nothing ended the
  client's answer. Recorded here instead of editing §2.3, which reflects what was known then.

### 8.3 What prod does not show yet

The proxy view and the upstream idle check (`c0f7797a`: `upstream stalled: no bytes for N s`, `proxy view (<why>): …`)
are on develop and main, not on prod: prod's master is the owner's local hotfix build `0.5.2+8313f250` (stamps of
every run since 03:27Z). The follow-up that made VM-1717 ready fired on `nightly-promote` succeeding (07:00Z), i.e.
main moved, not prod. Until prod runs a build with `c0f7797a`, a stall can only show `trying again (attempt n of 3)`
lines (the hotfix's retry), never `upstream stalled` or `proxy view`.

### 8.4 Left to watch (no code change needed)

- How often GitHub still cuts a spooled pack: the number of `trying again` lines in run system logs since 03:23Z.
  A dev run cannot read other runs' logs; asked the controller (VM-1717 handoff). Zero failures in 7 runs means
  either no cuts at full read speed (expected from §8.1) or cuts that the retry absorbed.
- After the next prod update carrying `c0f7797a`: any `upstream stalled` or `proxy view` line classifies a stall by
  itself (the view's verdict names the upstream, the proxy's buffer or the client). A recurrence with the client side
  quiet and the upstream still connected would reopen the question; nothing points there now.
