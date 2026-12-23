# Notes: last files (prefix `last`)

## Read, no defect found

- `packages/master/src/bounded-map.ts`: callers in runs/service.ts, transcripts/store.ts, transcripts/service.ts
- `packages/master/src/fs-private.ts`: callers in server.ts, db/database.ts, doctor/service.ts, transcripts/store.ts
- `packages/shared/src/merge-head.ts`: both callers (git/ssh-merge.ts, node workspace.ts), input from runs/merge.ts
- `packages/shared/src/git-identity.ts`, `packages/shared/src/client/uuid.ts`,
  `packages/shared/src/client/client.ts`, `packages/shared/src/client/core.ts`
- `packages/cli/src/commands/waits.ts` (with `follow()` in `packages/cli/src/commands/ops.ts`
  and `packages/shared/src/wait.ts`),
  `packages/cli/src/commands/slugs.ts`

## Read, with a finding

- `packages/master/src/runs/stamps.ts` (with `packages/master/src/runs/memory-stats.ts`): run-stats-kept-run
- `packages/cli/src/commands/by-name.ts`: global-schedule-by-name
- `packages/node/src/ssh-key.ts`: crlf-ssh-key
- `packages/shared/src/format/markers.ts`: inbox-show-drops-comments

## Refuted

- mergeHead with a short SHA that is also a branch name: the bare repo has only `refs/remotes/origin/*`, and the
  resolved commit must start with the given SHA and be on the branch.
- `limit: 500` in by-name.ts and slugs.ts: it is the maximum of the list routes, no 400.

## Leads

- `fs-private.ts` ensurePrivateDir: a file system that refuses chmod (some network mounts) would stop the master at
  start instead of giving the warning a foreign owner gets. Not proven: needs such a mount.
- `runs/cycle-stats.ts:64` runMinutes also measures from `started_at`, the last segment (sibling of
  run-stats-kept-run). Only seen, not tested.

## Not reached

Nothing of the given area.
