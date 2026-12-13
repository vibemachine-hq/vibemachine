# Known after wave 1 (do not report again)

- CI follow-up: a run recorded without `workflow_file` (pre-VM-1710 build) is never re-recorded, so `ci:<file>` never fires.
- Chat follow-up `merged:<KEY>` ignores the per-task merge on review (`task.merged`), fires only at run end / verify.
- Run follow-ups (`vibem followup`): never settle `cancelled` when their own task is cancelled; wait forever when the trigger task is cancelled/deleted.
- VM-1767 (dup): handler-level owner-only 403s (config/service.ts, nodes/service.ts, api/owner-only.ts, api/integrations.ts) lack `details.reason=owner_only`, so no owner_action card.
- A failed/lost dev run reopens its tasks already merged on review (`tasks/release.ts` reopenUnmergedReview).
- Review before the first push moves the task to review unmerged; the advised retry gets 409.
- P1: `POST /tasks/:id/review {integrate:[{sha}]}` merges any commit, not only one on the run branch (no ancestry check).
- Read proxy counts cut retry attempts' bytes as `down`.
- `vibem run wait` / `checkWait` / `run log -f` treat `idle` (a work run kept on a usage limit, VM-1677) as ended.
- Update check: plain `X.Y.Z+sha` builds are never offered `X.Y.Z-nightly.*` (by design per SPEC §17.45.9).
- Not reproducible from code: "clone step exited with 143" (older node builds before VM-1568).
