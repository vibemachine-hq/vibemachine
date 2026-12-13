# Live smoke test accounts (owner checklist)

Live smoke tests (SPEC §17.44.9 item 3, tasks VM-822 and VM-861) make one free, read-only authenticated call per cloud
provider, so a broken integration shows up before an agent needs it. The master runs them itself: the tokens never enter
a run container. They are never part of the gate. The paid Gemini and OpenRouter checks and their spend caps went with
the providers (VM-1726).

Only **test accounts** belong here. The master refuses a smoke secret whose value equals a secret that an integration,
git provider, AI account or setting already uses. A provider without its secrets is skipped, and one owner-check item
(`Live smoke: N providers need test-account tokens`) lists what is missing.

## How to set it up

1. Create the test account and token for each provider below (only the ones you want checked).
2. Store each value in the vault (the value is read from stdin, never put on the command line):
   `vibem secret set SMOKE_GITHUB_TOKEN`
3. Run the tests once: `vibem integration smoke` (or `vibem integration smoke github`; `--secrets` lists every provider's secret names), then let them run nightly:
   `vibem schedule add live-smoke --global --cron '30 4 * * *' --do integration_smoke`.

## Checklist

| Service                          | Test account                                                                                        | Minimal token / scopes                                                                                                    | Secret names (vault)                                              | What runs against it                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| GitHub and GitHub Container Reg. | A separate GitHub user (a bot account), not a member of your real organisations                     | Classic personal access token with `read:user` and `read:packages` (GHCR's token exchange needs a classic token)          | `SMOKE_GITHUB_TOKEN`                                              | `GET api.github.com/user`; a GHCR pull token for `<login>/vibem-smoke`                     |
| GitLab.com                       | A separate GitLab.com user                                                                          | Personal access token with `read_user` only                                                                               | `SMOKE_GITLAB_TOKEN`                                              | `GET gitlab.com/api/v4/user`                                                               |
| Codeberg (Forgejo)               | A separate Codeberg user, not a member of your real organisations                                   | Access token with `read:user` only (Settings › Applications)                                                              | `SMOKE_CODEBERG_TOKEN`                                            | `GET codeberg.org/api/v1/user`                                                             |
| Bitbucket Cloud                  | A separate Atlassian account with its own workspace                                                 | API token (or app password) with account read only                                                                        | `SMOKE_BITBUCKET_TOKEN`, optional `SMOKE_BITBUCKET_USER`          | `GET api.bitbucket.org/2.0/user` (basic auth with the user when set, else a bearer token) |
| Docker Hub                       | A separate free Docker Hub account                                                                  | Personal access token, **Public Repo Read-only**                                                                          | `SMOKE_DOCKERHUB_USER`, `SMOKE_DOCKERHUB_TOKEN`                   | A pull token for `library/alpine` from `auth.docker.io`                                    |
| Jira Cloud                       | A free Jira Cloud test site and a test user on it                                                   | Atlassian API token of that user (read access to its own profile is enough)                                               | `SMOKE_JIRA_SITE` (`https://<site>.atlassian.net`), `SMOKE_JIRA_EMAIL`, `SMOKE_JIRA_TOKEN` | `GET <site>/rest/api/3/myself`                                                            |
| Slack                            | A free test workspace with a small Slack app installed                                              | The app's bot token (`xoxb-…`); the one scope installing needs (e.g. `users:read`) is enough, `auth.test` needs none      | `SMOKE_SLACK_TOKEN`                                               | `POST slack.com/api/auth.test`                                                             |
| Discord                          | A test application in the Discord developer portal with a bot (it does not have to join a server)   | Bot token; no intents or permissions                                                                                      | `SMOKE_DISCORD_BOT_TOKEN`                                         | `GET discord.com/api/v10/users/@me`                                                        |
| Telegram                         | A test bot created with @BotFather                                                                  | The bot token                                                                                                             | `SMOKE_TELEGRAM_BOT_TOKEN`                                        | `getMe`                                                                                    |

## When a result is not ok

- `skipped`: secrets are missing; the owner-check item lists the `vibem secret set` commands.
- `refused`: a smoke secret holds a main-account credential. Replace it with a test-account token.
- `failed`: the provider rejected the token or did not answer. One health item stays open until a full run passes.
