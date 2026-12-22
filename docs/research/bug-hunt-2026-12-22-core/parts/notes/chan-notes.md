# Notes: chan (notification channels, registry adapters, CI failures and logs, git/poll.ts, git/http.ts)

## Read, no defect found

- `integrations/`: notify-role, notify-discord, notify-webhook, notify-slack (most), notify-telegram, notify-matrix,
  notify-webpush, notify-channels-migration. Read in parts: service.ts (create, delivery health), git-poll.ts.
- `push/`: service.ts 150-684, deliver-channel, integration-channel, discord; matrix in part.
- `registry/`: dockerhub-, ghcr-, harbor-, oci-adapter, tags, facet; `git/gitlab-registry.ts`.
- `git/`: ci-trust, fetch, provider-http, http.ts (its known defects are filed by `hook`), github.ts 770-1210,
  provider-sync.ts (syncChecks, ciPassed); `runs/chat-follow-ups.ts` (ci_finished parts).
- Files with a finding or a lead are named there.

## Refuted

- Telegram/Slack/ntfy/Discord length limits and cut entities: the push service bounds the title to 120 and the body to
  180/400 characters first, so no adapter reaches its limit.
- Web push topic too long: cut to 32 URL-safe characters.
- GitHub repos of projects without `git_provider` not polled: projects always get a provider name.
- CI job task closed while a sibling job still fails: the next poll files it again.
- Registry cleanup reachable by a project controller: the route's scopes are owner and global controller only.

## Leads

None of these has a test; all come from reading.

- `git/ci-workflow-runs.ts` record + `runs/chat-follow-ups.ts` checkWhen: `ci:<workflow>@<unprotected branch>` is
  accepted, though untrusted runs never fire it (VM-2016): the follow-up waits 7 days without a word.
- `integrations/git-poll.ts`: MAX_PAGES 10, so branches past the limit look deleted; a 304 on page 1 uses the cached
  Link header, so a new page 2 may stay unread.
- `registry/catalog.ts` tags() ignores `Link` pagination, repositories() follows it: on a registry that pages without
  being asked, cleanup and usage see only the first tags. The built-in registry answers all; nothing else reads it.
- `git/ci-log-attach.ts` attach(): annotations there but the log not ready yet gives "No log yet", never read again.
- `git/github.ts` ciJobs, failedJobs, checksOf read only the first 100 entries.
- `slice(0, 120)` / `slice(0, 180)` of push titles and bodies can cut a surrogate pair; whether Telegram refuses it
  cannot be shown here.
- Slack's fallback `text` is not escaped although the file header says text is.
- `git/provider-http.ts` jsonRequest: a timeout while reading the body throws a raw TimeoutError, not a
  GitProviderError.
- `inbox/master-down.ts:96` sends `Bearer <secret>` for a built-in ntfy row with user and password too (see
  chan-builtin-channel-ignores-row-config).

## Not reached

- `integrations/notify-smtp.ts`, `smtp-client.ts` (read by `pipe`); `push/slack.ts`, `push/telegram.ts` in full (read
  by `integ`).
- `git/github-app.ts`; CI and check functions of the Gitea, GitLab and Bitbucket providers; `registry/builtin/*`; the
  tail of `git-poll.ts`; tracker adapters.
