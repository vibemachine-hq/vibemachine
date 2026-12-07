# Live smoke test accounts (owner checklist)

Live smoke tests (SPEC §17.44.9 item 3, tasks VM-822 and VM-861) make one cheap, read-only authenticated call per cloud
provider, so a broken integration shows up before an agent needs it. The master runs them itself: the tokens never enter
a run container. They are never part of the gate.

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

| Service                          | Test account                                                                                        | Minimal token / scopes                                                                                                    | Secret names (vault)                                              | Spend cap                                                                                                                             | What runs against it                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| GitHub and GitHub Container Reg. | A separate GitHub user (a bot account), not a member of your real organisations                     | Classic personal access token with `read:user` and `read:packages` (GHCR's token exchange needs a classic token)          | `SMOKE_GITHUB_TOKEN`                                              | Free                                                                                                                                  | `GET api.github.com/user`; a GHCR pull token for `<login>/vibem-smoke`                     |
| GitLab.com                       | A separate GitLab.com user                                                                          | Personal access token with `read_user` only                                                                               | `SMOKE_GITLAB_TOKEN`                                              | Free                                                                                                                                  | `GET gitlab.com/api/v4/user`                                                               |
| Codeberg (Forgejo)               | A separate Codeberg user, not a member of your real organisations                                   | Access token with `read:user` only (Settings › Applications)                                                              | `SMOKE_CODEBERG_TOKEN`                                            | Free                                                                                                                                  | `GET codeberg.org/api/v1/user`                                                             |
| Bitbucket Cloud                  | A separate Atlassian account with its own workspace                                                 | API token (or app password) with account read only                                                                        | `SMOKE_BITBUCKET_TOKEN`, optional `SMOKE_BITBUCKET_USER`          | Free                                                                                                                                  | `GET api.bitbucket.org/2.0/user` (basic auth with the user when set, else a bearer token) |
| Docker Hub                       | A separate free Docker Hub account                                                                  | Personal access token, **Public Repo Read-only**                                                                          | `SMOKE_DOCKERHUB_USER`, `SMOKE_DOCKERHUB_TOKEN`                   | Free (only a login, no image is pulled)                                                                                               | A pull token for `library/alpine` from `auth.docker.io`                                    |
| Jira Cloud                       | A free Jira Cloud test site and a test user on it                                                   | Atlassian API token of that user (read access to its own profile is enough)                                               | `SMOKE_JIRA_SITE` (`https://<site>.atlassian.net`), `SMOKE_JIRA_EMAIL`, `SMOKE_JIRA_TOKEN` | Free                                                                                                         | `GET <site>/rest/api/3/myself`                                                            |
| Slack                            | A free test workspace with a small Slack app installed                                              | The app's bot token (`xoxb-…`); the one scope installing needs (e.g. `users:read`) is enough, `auth.test` needs none      | `SMOKE_SLACK_TOKEN`                                               | Free                                                                                                                                  | `POST slack.com/api/auth.test`                                                             |
| Discord                          | A test application in the Discord developer portal with a bot (it does not have to join a server)   | Bot token; no intents or permissions                                                                                      | `SMOKE_DISCORD_BOT_TOKEN`                                         | Free                                                                                                                                  | `GET discord.com/api/v10/users/@me`                                                        |
| Telegram                         | A test bot created with @BotFather                                                                  | The bot token                                                                                                             | `SMOKE_TELEGRAM_BOT_TOKEN`                                        | Free                                                                                                                                  | `getMe`                                                                                    |
| Gemini API (paid)                | A separate Google Cloud project with billing, used only for this key                                | An API key restricted to the Generative Language API; a budget with alerts on the project                                 | `SMOKE_GEMINI_API_KEY`                                            | VibeMachine: `integrations.smoke_spend_cap_usd.gemini` (default 1 USD, counted by the master's ledger of smoke costs this month)       | The model list (`GET …/v1beta/models?pageSize=1`), which costs nothing                     |
| OpenRouter (paid)                | Its own API key, never the key your AI accounts use                                                 | A key created with a **credit limit** (e.g. 1 USD) on OpenRouter                                                          | `SMOKE_OPENROUTER_API_KEY`                                        | VibeMachine: `integrations.smoke_spend_cap_usd.openrouter` (default 1 USD, measured by OpenRouter's usage of the key); plus the key's limit | The key info (`GET openrouter.ai/api/v1/key`), which costs nothing                         |

## Spend caps of paid APIs

Before calling a paid API the master reads what its test account has spent: OpenRouter reports the key's usage; for
Gemini, which has no usage API, the master adds up the costs the smoke checks reported this calendar month (UTC). At or
above `integrations.smoke_spend_cap_usd.<provider>` the provider is reported as **capped** and not called; `0` means
never call it. An unknown spend (the meter is unreachable) does not stop the check, because today's checks are free.
Change a cap in the global config, e.g. `vibem config set integrations.smoke_spend_cap_usd.gemini 2`.

## When a result is not ok

- `skipped`: secrets are missing; the owner-check item lists the `vibem secret set` commands.
- `refused`: a smoke secret holds a main-account credential. Replace it with a test-account token.
- `failed`: the provider rejected the token or did not answer. One health item stays open until a full run passes.
- `capped`: the paid API's spend cap is reached. Raise the cap or wait for the next month (Gemini's ledger) or for
  more credit on the key (OpenRouter).
