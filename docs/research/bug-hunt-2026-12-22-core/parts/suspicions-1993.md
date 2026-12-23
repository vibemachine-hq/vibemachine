## The unconfirmed suspicions of VM-1993, one by one

| Suspicion | Verdict |
|---|---|
| Push webhooks and the poller may report the same push twice | **Confirmed** in one direction (poll first, webhook later): VM-2227 |
| `deployed:<KEY>@<pipeline>` fires on a deploy of an older commit | Dropped: SPEC §4.3 defines it as "a run of the pipeline that started after the task was done" (VM-991). `deployed:<KEY>` without a pipeline does check the commit (VM-1954) |
| A re-run of a CI workflow run is never recorded | Dropped as a defect: VM-1421 records a host run once, by design. Whether a green re-run of a red Nightly should count is a product decision |
| Parallel test sessions count review tasks a running dev run already merged as claimed | Dropped: the docstring of `unclaimedReview` counts dev holders on purpose |
| `verify` checks only the as-of-start half of the `next` filter | Dropped: VM-1962 left the merge half out on purpose |
| A run that ran out of credits is kept for a reset that never comes | Dropped: the kept session moves to another usable account, resumes after a top-up, or ends after 36 h (VM-2030); VM-2032 now tells the owner |
| The run's commit count includes the review-sync merges | Dropped: the number is only shown. The two places that decide by it (`runs/stall.ts`, `tasks/owner-check-build.ts`) ask only whether there is any commit |
| Guard holds do not expire while the master is idle | Dropped: `expireHolds` runs on the wake-up timer (30 s), whether or not anything else happens |
| Inbox acknowledge does not check the project | Dropped: the route loads the item with the caller's grant |
| History revert of an expired preset marker | Dropped: SPEC says a revert never turns a danger switch on, not even the owner's (403) |
| Revert of `limits.account_order` | Dropped: a retired key; `restoreLayer` runs the same retired-key mapping as a patch and names it in the answer |
| Schedules ignore the project time zone | Dropped: `schedule.timezone` is the owner's time zone; SPEC §17.24 and §17.38 name no project zone for schedules |
| Pipeline agent steps start in a paused project (VM-1721) | Dropped: SPEC §4.1 lists the starts a pause stops (scheduler, OOM retries, schedules, automations, scheduled runbooks) and says everything else works |
| `vibem run push` exits 0 when a repo reports an error | **Confirmed**: VM-2237 |
| The CLI retries a 503 without waiting | Dropped as a defect: `docs/API.md` documents two retries and promises no wait, and the retries carry the same `Idempotency-Key`, so nothing runs twice. The effect is real though: all three tries of `Context.call` (`packages/cli/src/context.ts`) fall into the same few milliseconds, so every `vibem` call during a master restart fails. A wait of a second or two between the tries would be an improvement |
| Pipeline scripts on nodes are orphaned after a master crash | **Confirmed**: VM-2258. Nothing stops the script after a crash, a shutdown or a lost connection; it runs to its own time limit, and with `retries` a deploy runs twice |
| Reports a node queues while it is disconnected | **Confirmed in part**: VM-2286. Transcripts are on disk and arrive; the end report of a run is kept in memory and lost when the node stops too; status, step and salvage reports are lost in a half-open connection |
| Runs in `starting` during a master restart | Dropped, by reading: such a run ends `lost` or `failed` and frees its tasks, or goes on when its node has it; no run was started twice and no container is without an owner |
