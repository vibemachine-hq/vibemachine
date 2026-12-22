# gitx: git provider adapters, registry adapters, integration migrations (VM-2222)

Paths are under `packages/master/src/`. Findings are in `candidates/gitx-*.json`, each with a failing test and a passing
control. "Read" means reading only. Findings and leads about rights and guards are in the private notes of this area.

## Read, no defect found

- The area list, whole files: `git/bitbucket-adapter.ts`, `git/factory.ts`, `git/gitea-adapter.ts`,
  `git/github-adapter.ts`, `git/github-permissions.ts`, `git/gitlab-adapter.ts`, `git/provider-ref.ts`,
  `git/ssh-git.ts`, `inbox/notice.ts`, `push/webpush.ts`, `integrations/ai-run-modes-migration.ts`,
  `integrations/mcp-modes-migration.ts`, `integrations/removed-providers-migration.ts`, `registry/dockerhub-adapter.ts`,
  `registry/ghcr-adapter.ts`, `registry/tags.ts`. `integrations/registry-migration.ts`: sound in itself; the row it
  writes breaks on a rename (finding `gitx-integration-rename-breaks-registry`).
- Whole, from the "Not reached" lists: `git/gitlab-registry.ts`, `git/forgejo-adapter.ts`, `git/provider-http.ts`,
  `git/fetch.ts`, `registry/facet.ts`, `registry/builtin/auth.ts`, `webhooks/git.ts`.
- With findings, whole: `git/gitea.ts`, `git/github.ts` (but for a few type blocks), `integrations/git-poll.ts`,
  `registry/{catalog,cleanup,service}.ts`, `registry/builtin/{store,http}.ts`.
- Later, whole: `registry/harbor-adapter.ts`, `git/ci-failures.ts`, `git/ci-logs.ts`, `git/ci-log-attach.ts`,
  `git/ci-trust.ts`, `git/poll.ts`, `git/merge-scan.ts`, `git/mirror-scan.ts`, `git/mirrors.ts`, `integrations/ops.ts`,
  `inbox/controller-requests.ts`, `inbox/design-review-router.ts`, `inbox/refs.ts`, `projects/template-builtins.ts`,
  `tasks/design-variants.ts`, `nodes/exec.ts`, `nodes/vram.ts`, `tools/list.ts`, `pipelines/targets/http.ts`; in
  `packages/node/src/`: `docker/deploy-targets.ts`, `docker/run-control.ts`, `run-peaks.ts`.
- Later, whole, with findings: `git/ci-workflow-runs.ts`, `pipelines/targets/node.ts`.
- With defects filed before: `git/github-app.ts` (VM-2315).
- In part: `git/gitlab.ts` and `git/bitbucket.ts` (all but the first type blocks and issue helpers),
  `git/protect.ts`, `git/providers.ts` (80-420), `git/provider-sync.ts` (CI checks, issues, comments),
  `api/git-links.ts` (webhook install), `runs/merge.ts` (485-640, 1050-1260), `pipelines/targets/git.ts`,
  `pipelines/service.ts` (validation, `triggerMatches`), `jobs/service.ts` (cancel), `projects/repos.ts` (310-560),
  `db/data-migrations.ts`, `integrations/{legacy,legacy-bridge}.ts`, `integrations/service.ts` (patch, find),
  `registry/of-row.ts`, `app.ts` (wiring of these).

## Refuted

- Data migrations stopping half-way: each runs in one transaction together with its record.
- The legacy mirror overwriting registry values of a git row: it keeps them (`registry-migration.test.ts`).
- GitHub and Bitbucket mergeBranch answering `up_to_date` for an unmerged branch: only after a compare or merge base.
- GitLab ignoring the fast-forward wish: documented (the project's merge method decides).
- `wait_ci` taking an older run when `run_ci` got no run id: an empty `run_id` fails the step (`fillAll`).
- Cleanup taking `shop-api-web` for an image of `shop`: longest slug first; the project-scoped case is VM-2403.
- Redirects carrying a token to another host: `redirect: 'error'` in `provider-http.ts`, the registry catalog of
  GitLab and the App calls; the job log is fetched from its second address without the token.
- GitLab and Bitbucket `commitChecks`: read page by page, a refused list is an error (unlike GitHub's, a finding).
- A secret in the URL of an `http` pipeline step: a placeholder that names a secret is refused at save.
- Pushes past the tenth branch page not reported: the limit is in SPEC §17.44.3; the false "deleted" is the finding.

## Leads

- `git/gitea.ts` listComments() reads `/issues/<n>/comments` with `pages()` (`limit`, `page`). If Gitea ignores paging
  on that endpoint, a thread of 50 or more comments comes back up to ten times and each new comment is noted ten times
  in the task's handoff (`provider-sync.ts` newComments() does not dedupe). The fixtures have one comment only: check
  once against a live Gitea with 50 comments.
- `git/gitea.ts` commitChecks(): one request to `/commits/<sha>/status` without paging, and every state other than
  success and pending is a failure (Gitea's newer `skipped`). No recorded answer of that endpoint in the fixtures.
- `registry/catalog.ts` tags() ignores the `Link` header. The Gitea fixture sends one, but with all tags in the first
  answer. The effect would be a cleanup that misses versions, not one that deletes too much.
- `git/gitea.ts` pages() ends at the first page with fewer than 50 items: a server with a lower `MAX_RESPONSE_ITEMS`
  gives one page of everything (issues, hooks, reviews). No recorded answer.
- `webhooks/git.ts` ciFailureOf(): takes `branches[0]` of a GitHub status. With several branches on the commit the
  merge branch may be a later entry, and the failure is ignored until the provider sync polls (minutes).
- `webhooks/git.ts` gitlabCiFailureOf(): no fork check as for workflow runs; a merge request pipeline has the source
  branch as `ref`. Whether a fork's `main` can arrive that way needs a recorded delivery.
- `tag` triggers of pipelines never fire for a provider repo without webhooks: `git-poll.ts` reads no tags. The SPEC
  lists the sources of `repo.tagged` without it, so a gap, not a defect; the editor does not say it.
- `integrations/registry-migration.ts` rowFor(): an owner's own row named `registry` or `registry-<slug>` with the same
  provider is overwritten when there is no mirrored row.
- `usage/insights.ts` throughput counts `run.merged` only, so work merged on review (the usual way now) is missing from
  "merged" on the Usage page. SPEC §17.8 names `run.merged`, but that sentence is older than VM-1603: SPEC and code.
- `pipelines/targets/node.ts`: a first node step with its own `ref` records its commits too, so a later step without
  `ref` checks those out and not the trigger's. SPEC says "the first node step", so ask what is meant.
- `git/merge-scan.ts` fetchPair(): one cache per repo without a lock; `probeBuild()` runs outside the merge queue. Two
  fetches that both move the merge branch may fail one of them: with `block` a merge blocked for nothing. Not tried.
- `git/mirrors.ts` and `git/merge-scan.ts` never prune their caches: a cached branch `release` that is gone on the server
  blocks the fetch of a later `release/1.0` (git cannot create the ref), so that push or scan fails each time. Not tried.
- `git/github.ts` listIssues() / `git/gitea.ts` (1000 and 500 newest): a finished task whose issue is further back is not
  reported on it. Only in very large repos.

## Not reached

- `integrations/notify-smtp.ts`, `integrations/smtp-client.ts`, `push/slack.ts`, `push/telegram.ts` (read by other
  hunters); repos renamed on the server.
