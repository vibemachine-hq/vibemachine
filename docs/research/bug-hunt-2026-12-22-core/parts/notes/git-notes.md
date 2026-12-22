# VM-2222, area git (proxy, merges, repos, providers): notes for a later run

Stopped early at the lead's request. One finding is proven: `git-provider-refusal-taken-as-conflict.json`.
Everything under "Leads" comes from reading only: no test was written or run for any of them. Unless a line says
otherwise, `vibem task similar` was not run for it either. Paths are under `packages/master/src/` unless given in full.

## Leads, most promising first

- `app.ts:3757-3766`, `app.ts:3073`, `runs/merge.ts:400`: `recoverPending()` runs in `onReady`, before any node has reconnected, so a pending run-end merge of an own-credential http(s) remote should fail in `channelSecure` or as "not connected" and its `merge_pending` mark is cleared: the merge is lost (VM-2012 again). To check: restart test as in `runs/merge-restart.test.ts` with a `credential` repo and a fake node that says hello after `app.ready()`; expect `git.merge` to be asked or the mark to stay.
- `runs/merge.ts:560-576`: a run-end merge that ends in `error` (timeout, 502, node offline), `missing`, `blocked`, or a failed `openPullRequest` (`merge.ts:1495`) gives the review tasks no dependency, and `unmergedReview` (`tasks/test-scope.ts:148`) covers only active and lost runs, so test runs get unmerged work. The GitLab and Gitea cases of the proven test show this effect for an error. To check: whether it is intended, since `merge-refused.test.ts` asserts `depends_on` [] for "Gitea unreachable".
- `git/repo-access.ts:212-229`, `auth/permission-routes.ts:173-175`: Test access (`repos.test_access`, open to project controllers through `allow_all`, VM-2179) accepts `accept_host_key` and pins or re-pins the host key for every project, while `repos.known_hosts` is owner-side and the inbox path needs `answer.by === 'owner'` (`git/ssh.ts:322`). To check: a route test as a project controller with a changed key, and whether VM-2179 decided this on purpose (`auth/permission-routes.ts:173` says it may pin).
- `git/receive-pack.ts:178`: `inflateSync` without `maxOutputLength` runs before the blob limit at line 381, so a small push of a very compressible file is inflated in full, synchronously, in the master. To check: measure the inflated size against `maxBlobBytes` in a test; search earlier bugs for "inflate".
- `runs/merge.ts:1705`: `mergeRefusedByRemote` matches any `403`, so a GitHub rate limit (403) would be filed as a refused merge with the wrong fixes; repo or branch names containing `read-only` and a `remote rejected` ref-lock race match too. To check: what text `git/provider-http.ts:63` gives a rate-limited merge.
- `runs/merge.ts:1463`: `settleMergeTasks` handles only `ready` and `in_progress`, so a `backlog` merge-blocked task (VM-2183) stays after the owner merged the branch by hand, and the review tasks keep waiting for it. To check: a test through `cleanupConflictBranches` (`merge.ts:1417`).
- `runs/merge.ts:1311`: the inbox item `merge-refused:<project>:<repo>` has no visible resolve after a later successful merge; the key appears only there outside tests. To check: health items may be resolved generically elsewhere.
- `git/receive-pack.ts:64`: `(\S+)\s*$` also trims Unicode spaces, so `refs/heads/vibem/run-X` followed by U+00A0 may pass as the run's own branch while upstream gets another ref. To check: a push parsed from such bytes, and how the line is decoded.
- `git/repo-access.ts:222-229`: accepting one fingerprint pins every key the host offered, not only the confirmed one. To check: whether SPEC 17.33 wants all of them.
- `git/merge-scan.ts:293`: with `security.secret_scan: block` an SSH remote cannot be scanned, so "Allow this once" may block again with a new card each time. To check: the allow path for an SSH repo.
- `runs/merge.ts:620-672`: a restart inside `hold()` after the hold task is created but before its card may create a second hold task on recovery, leaving the first without a card. To check: a restart test with `holdContext` interrupted.
- `git/github.ts:539`, `git/ssh-merge.ts:105`, `packages/node/src/workspace.ts:1562`: the head branch is deleted after a merge without checking that it still points at the merged commit, so a commit pushed in between is lost. To check: whether anything can push to the branch at that time.
- `git/ssh-bridge.ts:201-205`: the temp dir is made before `openSshPrivateKey` can throw, so a bad key may leave the dir behind. To check: the cleanup around it.
- `api/tasks.ts:378`: the repeated-review retry only looks for a missing `merged` record, so a record of an earlier run may stop the retry. To check: a task reworked by a second run.
- `git/read-proxy.ts:372`: a duplicate `service` query parameter is judged by its first value and may be forwarded as sent. To check: only the ref advertisement seems reachable.

## Read and found sound (reading only)

- Proxy path parsing and scoping: 404 for repos of other projects, a push limited to the run's own project and branch, no deletes, force pushes or tags, thin deltas refused.
- SSH command options and quoting, masking of credentials in access test answers.
- Built-in merges: compare-and-swap on the ref, one at a time.
- Per-task merges pinned to the reviewed commit on GitHub, GitLab, Bitbucket, SSH and node merges; path guard for research and design on review.

## Not reached

- `webhooks/git.ts` (signatures, dedupe, repo matching, VM-2195), `api/git-links.ts`, `integrations/git-poll.ts`, `git/poll.ts`.
- `git/provider-sync.ts`, `mirrors.ts`, `mirror-scan.ts`, `ci-*.ts` (VM-2016, VM-1963, VM-1967, VM-1968), `ref-events.ts`, `github-app.ts`, `protect.ts`, `providers.ts`.
- `git/pack-spool.ts`, `proxy-limiter.ts`, `proxy-view.ts`, `proxy-trace.ts`, the built-in git HTTP handler and hooks.
- `packages/shared/src/schemas/repo.ts` (URL validation), `projects/repos.ts`, the SSH key generation route, the parts of `gitea.ts`, `gitlab.ts` and `bitbucket.ts` outside merging.
