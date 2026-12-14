# Core bug hunt, 14 December 2026 · VM-1958

**17 findings** on `21eec62c` include 16 defects reproduced with targeted probes and one confirmed flaky test. The M30
backlog has five P1, nine P2 and three P3 bugs from this investigation. The highest priorities are incorrect account
use, starvation of runnable work, verification outside a test session's checkout, loss of a new CI failure and
collisions between concurrent nightly builds. This investigation changes no product code.

## Evidence and replay

Run `01M9TSMA76FVF4FAX3DVF7NKNJ`, test report artifact `01M9TT782TRTVY0GVDD1D8R7MV`. The
[reproduction patch](repro.patch) appends 16 probes to 12 existing Vitest files. Each probe entry gives the task,
severity and probe ID. **A passing probe reproduces the defect.** These assertions describe the observed behavior on the
audited revision. For regression coverage, assert the expected outcome instead.

From a clean disposable checkout of `21eec62c256a2dbf542943fa7f2112856e8d1680` with the patch copied to
`/tmp/repro.patch`, run the following commands. To replay one case, use its file and replace the filter with its full
ID, for example `-t 'H1958 W2'`.

```sh
pnpm install --frozen-lockfile &&
git apply --check /tmp/repro.patch && git apply /tmp/repro.patch &&
  VIBEM_TEST_WORKERS=2 timeout 150 pnpm vitest run $(git diff --name-only -- packages scripts) -t H1958 --reporter=verbose
git apply -R /tmp/repro.patch
```

These tests use local fixtures, including an in-memory master, fake accounts and dispatchers, a CLI test master, a child
process under fake systemd, a simulated write error and a fixed release date. No provider session, real release, image
push or production change was needed. The CI and release cases reproduce the master's decisions or the tag calculation
locally. They make no claim that a real release was overwritten.

I checked each title with `vibem task similar --all` and compared related tickets before filing. The shared basename
`service.test.ts` also matched unrelated merge tasks VM-1844 and VM-1622. The new probes cover separate failures. All
new tickets carry the `bug-hunt` label.

## Confirmed findings

The 22-file run without probes exercised urgent skip reasons, guard limits, path learning, per-mode rules migration,
model selection, release ordering, stream parsing and test-pass recovery. The only failure in that run was VM-1976.

### VM-1960 · P1 · Fallback dev run claims a second task pinned to an unavailable account with fallback disabled

Account pins · VM-1911 and VM-1912 · `H1958 P1` in `packages/master/src/runs/service.test.ts`

Limit account B for one hour and leave A usable. Start a dev task pinned to B with fallback enabled. After it lands on
A, mark the task done and request the next one. A second task pins B with fallback disabled. Both selection and explicit
start accept it on A. The profile key omits fallback policy and neither check compares the actual account to B.

**Expected**

A task with a strict pin waits for its account even when another task allowed a fallback. Keep sharing runs when the
actual placement satisfies both tasks.

### VM-1961 · P1 · Unavailable account pin starves other runnable profiles when max_dev_runs is one

Scheduler · VM-1912 · `H1958 A3` in `packages/master/src/scheduler/service.test.ts`

Set direct mode and `max_dev_runs` to 1. Give the first ready task a limited account and a lower-priority task a
different, usable pin. Two scheduler ticks one minute apart both refuse the first task and start zero runs. Moving just
that task to backlog lets the next tick start the other one. `Scheduler.profileStarts` spends the slot before placement
succeeds.

**Expected**

A `run_profile_wait` refusal leaves the slot available for another eligible profile in the same pass.

### VM-1962 · P1 · A parallel test session can verify work that reached review after its checkout

Parallel verification · VM-1723 and VM-1874 · `H1958 W2` in `packages/master/test/cycles.test.ts`

Start a parallel test session, then create a task and move it through start and review as the owner. The session gets no
task from `tasks/next` and the reason says to wait for the next pass. POST to the task's verify endpoint with the same
test token returns 200 and changes the task to done. `TaskService.checkClaim` checks competing holders, while the
snapshot filter applies at selection.

**Expected**

A test session cannot verify a review that arrived after its checkout. Preserve legitimate verification from a later
session.

### VM-1963 · P1 · CI duplicate folding cancels a whole workflow task after only one sibling job repeats

CI workflow grouping · VM-1897 · `H1958 C2` in `packages/master/src/git/ci-log-attach.test.ts`

Create an older open task for `screens-chat.spec.ts` line 24. Attach a new workflow's first failing job for
`screens-new.spec.ts`. After that attachment completes, report a second job from the same run for the old chat failure.
The attacher cancels the shared task and copies only the second job to the older task. No open task carries the new
failure.

**Expected**

Keep every distinct failed job on open work. Fold a run only when the older task covers all its failures, independent of
job arrival order.

### VM-1964 · P1 · Concurrent main pushes allocate the same immutable nightly tag before prerelease publication

Nightly publication · VM-1949 · `H1958 L1` in `scripts/image-release.test.mjs`

Give `imageRelease` the same existing plain dated tag for two different main SHAs before either publishes a Git tag.
Both return `push: true` and the same `.1` image tag. Add the first result to the tag map and the second now gets `.2`.
The workflow groups by SHA and publishes both images before claiming the Git tag, so different SHAs can collide.

**Expected**

Overlapping main pushes allocate distinct immutable versions before publishing images. A rerun of one SHA keeps its
version. Verify with a local fixture.

### VM-1965 · P2 · Effort-only ultra run profile queues on Claude and fails adapter command construction

Effort selection · VM-1910 and VM-1911 · `H1958 P2` in `packages/master/src/runs/service.test.ts`

With only a Claude account available, pass an effort-only profile of ultra through `checkRunProfile` and start a task
with it. `RunService` queues Claude with ultra. `ClaudeCodeAdapter.command` throws “unknown effort” before launching
anything. No account or model was supplied at validation time.

**Expected**

Resolve effort compatibility against the chosen provider before queueing. Give a clear reason if the requested effort
cannot run.

### VM-1966 · P2 · Model table fallback sends another provider’s model to Codex when its cell is mismatched

Model table · VM-1675 · `H1958 M1` in `packages/master/src/runs/model-policy.test.ts`

Set the dev Codex cell to `claude-opus-5-5` and allow only Codex placement. Direct selection correctly substitutes the
shipped Codex default. Starting with Claude and switching via either `limits.on_limit` fallback or an allowed profile
fallback instead returns Codex with the Claude model. Both switches happen after `fitModel`.

**Expected**

Apply the same provider compatibility rule and reason to direct and fallback selections, including a bad destination
cell.

### VM-1967 · P2 · CI duplicate folding matches a line number prefix and cancels distinct test failures

CI test matching · VM-1897 · `H1958 C1` in `packages/master/src/git/ci-log-attach.test.ts`

Create an older task mentioning `screens-chat.spec.ts` line 240. Deliver a new failing job for line 24 in that file.
`CiLogAttacher.sameTestsTask` uses a substring check. The new task is cancelled and the older task gets a repeat notice
for a different line.

**Expected**

Compare whole file and line identities, keeping the basename convention. A line 24 failure must stay open when the only
previous reference is line 240.

### VM-1968 · P2 · Red test duplicate check misses failing tests named only in a CI task handoff

Red test detection · VM-1898 · `H1958 C3` in `packages/master/src/git/ci-log-attach.test.ts`

File a CI failure and let the job log attach `screens-chat.spec.ts` line 24 in its handoff. Create a differently titled
bug as a controller with the same test file in its description and `checkDuplicates` enabled. It succeeds without a
`similar_tasks` warning. `findRedTestDuplicates` only reads titles and descriptions.

**Expected**

An open CI task whose failure log identifies the same test is a duplicate candidate. Preserve the explicit override for
distinct failures.

### VM-1969 · P2 · API guard soft stop leaves a pending creation guard hold that still accepts a raise

Guard decisions · VM-1763 and VM-1951 · `H1958 G1` in `packages/master/src/guards/hold.test.ts`

Set `tasks_created` to 2 and `api_calls` to 5. Three create calls open a creation hold. Three reads then trip the API
guard and request a stop. With the soft-stop stamp present, the creation card stays open and raising to 4 succeeds. The
session is told to go on while its very next create still returns stopped.

**Expected**

When another guard stops the session, settle the earlier hold, close its card and reject a late raise. Never send a
contradictory resume message.

### VM-1970 · P2 · Budget soft stop during an API guard hold blocks the run summary throughout wind-down

Soft stop · VM-1656 and VM-1763 · `H1958 G2` in `packages/master/test/soft-stop.test.ts`

Set `api_calls` to 2 and make three task-list requests in a running dev session. While the API hold is open, start a
budget soft stop. POST a run summary immediately and one millisecond before the two-minute deadline. Both return 429
paused. The dispatcher receives the hard stop at the deadline.

**Expected**

A soft stop during an API hold allows the bounded wind-down calls for handoff and summary while keeping creation calls
refused.

### VM-1971 · P2 · Git read proxy disk spool errors return truncated pack as a successful drain

Git read proxy · VM-1917 · `H1958 D1` in `packages/master/src/git/pack-spool.test.ts`

Give `PackSpool` a one-byte memory limit. Write `a` in memory and `bc` to disk. Inject `ENOSPC` on the file write while
leaving the empty file readable. Size before draining is 3. The destination receives only `a`, the sent count is 1 and
`drainTo` returns true. A successful read of a short file masks the failed write.

**Expected**

Propagate disk errors, never signal a complete drain after byte loss, and terminate or retry the transfer cleanly. Cover
cleanup and backpressure.

### VM-1972 · P2 · Host runtime buffers unbounded child output behind a stalled line reader

Node host runtime · VM-1917 · `H1958 N1` in `packages/node/src/host/runtime.test.ts`

Start a child under fake systemd. Read its ready line, release it over stdin and leave the iterator suspended. The child
writes 8 MiB and exits successfully before the next read. The full 8 MiB line is then available. The host stdout and
stderr listeners ignore the return value of `lines.write`, so pulling lines lazily still leaves the upstream queue
uncapped.

**Expected**

Bound host output while the reader is stalled. Resume both pipes without losing bytes or blocking cleanup when the
consumer ends.

### VM-1973 · P3 · Learned bracketed route filenames block unrelated sibling files in parallel scheduling

Learned paths · VM-1899 · `H1958 S1` in `packages/master/src/tasks/paths.test.ts`

In parallel mode, let a completed task with label posts record just `pages/[slug].tsx`. Hold an unrelated task on
`pages/contact.tsx`. A ready P1 with the posts label and no explicit paths is skipped. The overlap reason names those
two different files. The glob matcher treats a bracket in the learned filename as a pattern.

**Expected**

Treat learned filenames literally when checking overlap. Preserve explicit wildcard matching and true same-file
conflicts.

### VM-1974 · P3 · Two test sessions queued together inherit a stale testing cycle from a missed pass end

Work cycle accounting · VM-1874 · `H1958 W1` in `packages/master/test/cycles.test.ts`

Leave a testing cycle with no live session and put a new review into the filling cycle. Queue two test sessions before
the first start event. Deliver both starts. Each sees the other as active, so the stale cycle stays testing and the new
review remains in filling. This reproduces a bookkeeping error only. Reviews can still be selected.

**Expected**

The first new session retires the abandoned pass even with another start queued. Later sessions join the new pass.

### VM-1975 · P3 · CLI rules show silently omits active instructions beyond the first prompt page

CLI rules · VM-1735 · `H1958 R1` in `packages/cli/test/knowledge.e2e.test.ts`

Seed 200 project prompts named a0 through a199. Set `rules.dev` with the CLI, then run `vibem rules show --mode dev`. It
prints “(no rules)” while `vibem prompt preview --mode dev` includes the text. The command filters only the first 200
prompts by name.

**Expected**

Show all applicable rules across pages of both layers and preserve common then mode ordering.

### VM-1976 · P2 · Slow-client upload-pack test timed out under load

Git read proxy · VM-1716 · flaky registry `01M9TR0QR9D61HKDAXTV25BKM1` · log artifact `01M9TTFCW099QWB4ZSKMV3JHNH`

On the unmodified checkout, the test at `read-proxy-upload-pack.test.ts:225` received HTTP 200 but hit its five-second
watchdog with 21,944,418 of 50,331,648 bytes. The client pauses reads for 1.5 seconds. The other 363 tests passed. The
isolated rerun passed all 14 cases in the file, with this case taking 1.65 seconds. This is the second registered
occurrence after run `01M9TPXDGMCHJ1Y9A7B804E6K3`.

To replay the same selection, use the unmodified checkout and the patch file from the instructions above. The first
command reads the list of test paths from the patch without applying it. The failure is intermittent.

```sh
files=$(awk '/^\+\+\+ b\// {print substr($2,3)}' /tmp/repro.patch)
VIBEM_TEST_WORKERS=2 timeout 240 pnpm vitest run $files \
  packages/master/src/git/read-proxy-upload-pack.test.ts packages/master/test/scenarios-limits.e2e.test.ts \
  packages/cli/test/admin.e2e.test.ts packages/master/src/tasks/duplicates.test.ts \
  packages/master/src/prompts/rules-migration.test.ts packages/master/src/updates/release-check.test.ts \
  packages/cli/test/run-profile.e2e.test.ts packages/node/src/lines.test.ts \
  packages/shared/src/footprint.test.ts scripts/install-nightly-order.test.mjs
VIBEM_TEST_WORKERS=1 timeout 90 pnpm vitest run packages/master/src/git/read-proxy-upload-pack.test.ts --reporter=verbose
```

**Expected**

The test should distinguish a slow client from a stalled upstream reliably. The evidence confirms flakiness. It leaves
open whether the wait came from the proxy, fixture or competition for resources.

## Run history and existing issues

The 72 hours from 11 December 17:30 UTC to 14 December 17:30 UTC yielded 14 entries from
`vibem run ls --status failed,lost`. Activity search returned 79 `inbox.created` events in scope. Six reported three
runs without progress and five reported work stuck in review. The run's own inbox was empty. I used the activity
summaries and linked tasks for project-wide leads.

| Evidence                                                                                                 | Observed                                                                                                  | Disposition                                                                                    |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Five failures on 11–12 December, including `01M9KPF95XH265J2EPGTD73QJP` and `01M9NY81W53K5P4DPN3BB5M0PV` | Clone exited with 143                                                                                     | Earlier clone investigation VM-1567. The exit code alone does not identify a cause.            |
| Seven failures on 13 December, from `01M9PCRE493DQS1M7KC36F717S` to `01M9PN82ASPETC584V0642YJ1S`         | Workspace clones timed out without progress                                                               | VM-1716 already tracks the stalls. These predate the disk spool change.                        |
| Lost runs `01M9SC12CJ1BXSH78JWNXFPNNY` and `01M9T259S61YQP21MPQASGTRJQ`                                  | Node restarted after heap exhaustion                                                                      | Both recorded on VM-1917. Host buffering and disk failure have separate probes N1 and D1.      |
| Activity `01M9RF54QC2TEC4TJYKYKK7N8A` and `01M9RFT73V9SH1GZ2Q9WSZ8880`                                   | Two no-progress notices on 13 December, during the full-cycle incident                                    | VM-1874 covers the deadlock. W1 isolates a remaining cycle display and accounting issue.       |
| Nightlies `49324555600` and `49325532537`                                                                | Guard loop, soft stop and effective budget expectations failed                                            | VM-1951 and VM-1950 cover those failures. Later Nightly `49332571746` succeeded.               |
| Nightlies `49196511414`, `49181450171`, `49156486983`                                                    | Earlier wording, lint and browser failures, including the removed research mode and MCP checkbox selector | VM-1908 covers the board and settings selectors. No new core failure isolated from these logs. |

## Unconfirmed leads

- Nightly `49324555600` reported a rerun pass for the upload-pack byte-count test from VM-1797. The byte-count case
  passed in both local runs. Its cause remains unknown and the slow-client failure in VM-1976 is a different case. D1
  requires an explicit disk fault.
- The two no-progress events on 14 December (`01M9SEJW5JWKKJYKJDHDS06JBY` and `01M9T4C01MM7HYXG503094Q1FW`) followed
  lost runs. Their timing alone cannot distinguish restart recovery from scheduling delays. There is no evidence tying
  those events to A3.
- N1 demonstrates buffering with a paused host reader. It does not establish that the earlier node crashes involved that
  runtime or that buffering caused either crash. No new incident ticket was filed.
