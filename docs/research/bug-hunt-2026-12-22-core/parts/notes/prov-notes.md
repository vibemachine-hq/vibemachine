# prov: git providers, pollers, built-in registry, trackers (VM-2222)

Paths are under `packages/master/src/`. Stopped early at the lead's request (about 5 minutes of work). Findings are in
`candidates/prov-*.json` (2), both proven by a failing test with a passing control.

## Read, no defect found

"Read" means reading only; no test was written for these files unless a finding names them.

- `integrations/git-poll.ts` (from the settings to the end), `git/github-app.ts`, `git/provider-http.ts`,
  `git/push-ancestry.ts`, `git/ref-events.ts`, `git/naming.ts`, `git/builtin.ts`, `git/builtin-adapter.ts`.
- `git/gitea.ts`, `git/gitlab.ts`, `git/bitbucket.ts`: whole files or nearly; leads below.
- `git/mirrors.ts`; `git/merge-scan.ts` in parts (header, options, fetch, scan, answers).
- `git/provider-sync.ts` 170-1010; `integrations/tracker-jira.ts` 1-520, `integrations/tracker-plane.ts` 60-560.
- `registry/builtin/{auth,store,http,host}.ts`, `registry/cleanup.ts`; `registry/catalog.ts` 1-140.

## Refuted

- Two mirror pushes of one repo at the same time (they share a cache): the main job queue of `app.ts` sets no
  `concurrency`, and `JobService` then runs one job at a time.
- Built-in registry, a node token may push every repository: stated as intended in `registry/builtin/auth.ts`.

## Leads

None of these has a test.

- `integrations/git-poll.ts` `MAX_PAGES` 10: 1000 branches on GitHub, GitLab and Bitbucket, 500 on Gitea. Branches past
  that are never seen, and one that slides over the limit is published as deleted. Missing: a scripted 11-page list.
- `integrations/git-poll.ts` `get()`: a 304 returns the cached `Link` header. Whether a provider answers 304 for page 1
  after a page 2 appeared is unknown: the fixtures do not show it.
- `integrations/git-poll.ts` `remotePath()`: for a Gitea or GitLab below a sub-path (`https://host/git/owner/repo`) the
  sub-path becomes part of the repo name, so the API path looks wrong. Missing: how other code splits such remotes.
- `git/gitea.ts` `mergeBranch`: when the create answers "already exists" and the open request is not among the first 50
  (`findOpenPull` reads one page), it returns `up_to_date` although nothing was merged. Missing: a test, and whether the
  callers then take the work for merged. The strongest lead here.
- `git/gitea.ts` `listIssues`: 10 pages of 50 without a sort; the comment in git-poll says the list has none. Issues
  past 500 would no longer sync.
- `git/gitea.ts` `commitChecks`: reads `statuses` of one answer without paging; any state but success and pending counts
  as failure, so a `skipped` state would too. Missing: a recorded answer.
- `registry/builtin/store.ts` `collect()`: an upload's `.json` keeps the time of its start, so the cleanup removes the
  state of an upload that has run for over an hour (then 404 on the last PUT). The same hour applies to layers linked
  before the manifest arrives. Needs the daily cleanup to fall into such a push.
- `registry/builtin/store.ts` `collect()` and `registry/cleanup.ts`: a manifest whose tag was pushed again stays, with
  its layers: cleanup lists tags only, and collect counts every revision as live. SPEC §17.40 does not mention untagged
  versions. Missing: whether that is intended, and who pushes a moving tag.
- `git/builtin.ts` `gitCredential()`: a failed first write of `tokens.json` is cached as a rejected promise until the
  restart; the other providers reset theirs.
- `git/mirrors.ts` `mirrorPushRunner` never looks at `signal`: a cancelled push probably still goes out.

## Not reached

- `git/mirror-scan.ts`, `git/github.ts` (only the lookup of open pull requests, `listIssues` and paging), the adapters
  `gitea-`, `gitlab-`, `bitbucket-`, `github-` and `forgejo-adapter.ts`, `git/protect.ts`, `git/gitlab-registry.ts`.
- Webhooks and poller together; moved or renamed repos; two hosts with the same repo name; lost edits of issue text.
- `registry/catalog.ts` from line 140, `registry/{service,facet,of-row}.ts`; a registry test with real concurrent pushes.
- Linear: the integrations folder has only Jira and Plane as separate trackers.
