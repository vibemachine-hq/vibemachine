## The unconfirmed suspicions of VM-1993, one by one

| Suspicion | Verdict |
|---|---|
| Push webhooks and the poller may report the same push twice | **Confirmed** in one direction (poll first, webhook later): VM-2227 |
| `deployed:<KEY>@<pipeline>` fires on a deploy of an older commit | Dropped: SPEC §4.3 defines it as "a run of the pipeline that started after the task was done" (VM-991). `deployed:<KEY>` without a pipeline does check the commit (VM-1954) |
| A re-run of a CI workflow run is never recorded | Dropped as a defect: VM-1421 records a host run once, by design. Whether a green re-run of a red Nightly should count is a product decision |
| Parallel test sessions count review tasks a running dev run already merged as claimed | Dropped: the docstring of `unclaimedReview` counts dev holders on purpose |
| `verify` checks only the as-of-start half of the `next` filter | Dropped: VM-1962 left the merge half out on purpose |
| A run that ran out of credits is kept for a reset that never comes | Dropped: the kept session moves to another usable account, resumes after a top-up, or ends after 36 h (VM-2030); VM-2032 now tells the owner |
| `untrustedSources` reads a window of 5000 events | Dropped: the query filters by run id in ascending order, and a run makes tens of events |
| The merge secret scan reads its rule file from the branch it scans | Dropped: SPEC §6.5 accepts the branch tip's `.gitleaksignore` and inline markers, so a branch can already allow a finding |
| An untrusted run's commits reach `merge_to` through a trusted run that merged its branch | Dropped: no platform path does this; it needs an agent that merges another run's branch by hand |
| The run's commit count includes the review-sync merges | Not checked further: cosmetic |
| Guard holds do not expire while the master is idle | Dropped: `expireHolds` runs on the wake-up timer (30 s), whether or not anything else happens |
| Inbox acknowledge does not check the project | Dropped: the route loads the item with the caller's grant |
| `GET /nodes` shows run rows of other projects | Unchanged: API.md documents the field, a spec question |
| A project controller can create a pipeline with `approval: false` | Unchanged: judged allowed by VM-1721 |
| The owner_action route matcher picks the wrong operation for three paths | Still latent: checked against all 491 routes, the same three (`lookupTasks`, `updateAllNodePackages`, `getNodeCa`), none of them a refused operation |
| History revert of an expired preset marker | Dropped: SPEC says a revert never turns a danger switch on, not even the owner's (403) |
| Revert of `limits.account_order` | Dropped: a retired key; `restoreLayer` runs the same retired-key mapping as a patch and names it in the answer |
| Schedules ignore the project time zone | Dropped: `schedule.timezone` is the owner's time zone; SPEC §17.24 and §17.38 name no project zone for schedules |
| Pipeline agent steps start in a paused project (VM-1721) | Dropped: SPEC §4.1 lists the starts a pause stops (scheduler, OOM retries, schedules, automations, scheduled runbooks) and says everything else works |
| `vibem run push` exits 0 when a repo reports an error | **Confirmed** by a failing test, not filed yet: candidate `cli-failed-repo-exits-zero` |
| The CLI retries a 503 without waiting | Seen in the code (`packages/cli/src/context.ts:299`: 0, 502, 503 and 504 are tried twice more at once). No test, not filed |
| Pipeline scripts on nodes are orphaned after a master crash | **Still open**: not looked at |
| Reports a node queues while it is disconnected | **Still open**: not looked at as a whole; two leads touch it (`login_done` in `acct-notes.md`, a stop during a disconnect in `run-notes.md`) |
| Runs in `starting` during a master restart | **Still open**: not looked at |
