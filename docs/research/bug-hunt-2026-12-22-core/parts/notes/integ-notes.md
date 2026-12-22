# VM-2222 reviewer `integ`: notes for a later run (stopped early, 11:22 UTC)

Paths are under `packages/master/src/`. Findings are in `integ-*.json` (6). Everything under "Leads" comes from
reading only: **no test was run for any of them**, and `vibem task similar` was not run for them either.

## Leads
Stronger
- `push/ntfy.ts:102`, `telegram.ts:166`, `deliver-channel.ts:44`, `slack.ts:106`, `discord.ts:41`, `matrix.ts:40`: `configured()` asks the local vault only (`vault.get(name)`), so a channel whose credential is an external Vault ref looks "not set up" and its notifications are dropped silently, though Test (adapter path) passes. Check: that create/PATCH accepts an external ref for these providers (SPEC §17.44.4), then route an event.
- `integrations/service.ts:442`: external refs `<integration>:<path>#<key>` resolve by current name only, so renaming a `secrets` integration breaks every ref to it (pipelines, integrations, MCP servers, node env). Check: `patch()` rewrites no refs; SPEC §17.44.1 promises the usual alias.
- `integrations/service.ts:1208`: `delete()` refuses only for project roles. Check: deleting an integration a pipeline step or an external ref names is neither refused nor reported.
- `pipelines/service.ts:394` and `:732` (also `:368`): `integrations.byName` ignores former names, the run's lookup follows them. Check: after renaming a deploy integration the dry-run errors and any later PATCH of the pipeline is refused while runs work.
- `pipelines/targets/docker.ts:205`, `targets/portainer.ts:135`: the rollback point (previous images, previous stack file) is only in memory. Check: deploy step, then a `resume_after_restart` step, master restart, that step fails, `rollback_steps` run without `VIBEM_PREVIOUS_IMAGE_*` / the recorded stack.
- `api/jobs.ts:55` retryJob: retry of a failed `pipeline_run` job may end `succeeded` without running a step, and has no pipeline rule (same family as `integ-job-cancel-bypasses-global-pipeline-rule`). Check with the setup of that repro.
- `history/service.ts:363`: a revert is not validated: it can bring back a secret name from before a rename, or a removed integration. `/history/undo` uses the same apply(); my undo test proved nothing (the range began with the pipeline's create, which undo skips) and is deleted: retry with `since` after the create.

Smaller
- `pipelines/executor.ts:629` rerun(): no manual-trigger check for run tokens, unlike manual() at `:377` (SPEC §17.45.6 "Runs start only `manual` runs").
- `pipelines/executor.ts:1192` `pipeline-failed:<id>` and `triggers.ts:167` `pipeline-loop:<id>`: check that deleting the pipeline resolves these open items.
- `pipelines/executor.ts:525` decide(), `:551` tickWindows(): a run waiting when its pipeline is disabled may still start; a queued run is not checked against the window again at dispatch.
- `push/service.ts:681`: the quiet-hours digest goes to web push devices without checking that a held kind is routed to `webpush`; every other channel checks.
- `integrations/service.ts:1565`: a Test with `ok: false` and missing scopes updates neither health nor capabilities (gap in VM-2187). Check which adapters answer that.
- `app.ts:5385`: an approval counts only with `item.answer.by === 'owner'`. Check what `by` is for answers through ntfy, web push, Telegram and Slack (all pass `actor: 'owner'`); otherwise approve becomes reject.
- `auth/permission-routes.ts:266` testIntegrationDraft needs `integrations.create`: check whether a controller can send an existing vault secret (`auth.secret: NAME`) to a URL of its choice.
- `pipelines/service.ts:877,931`: merge triggers use `run.integrated`, not `run.merged` with a run id. Check held merges approved later, retried merges and merges finished after a restart.
- `pipelines/targets/ssh.ts:147`, `docker.ts:325`: a dry-run of an unpinned host pins its key on the pipeline (a new version), and runs may dry-run. Check whether SPEC §17.45.5 intends that.
- `pipelines/executor.ts:165`: values under 4 characters, base64 and URL-encoded forms are not redacted. Check against the SPEC before calling it a bug.
- Not checked at all: renaming a repo or node versus `triggers[].repo`, `git.repo`, `node.node`, `via_node`.

## Read, nothing wrong found beyond the findings and leads
Read in full, not tested unless a finding says so: `pipelines/executor.ts`, `service.ts`, `triggers.ts`, `rules.ts`, `secret-uses.ts`, `targets/{ssh,docker,http,login-http,host-keys,shell}.ts`; `integrations/service.ts`, `legacy-bridge.ts`; `inbox/health.ts`; `push/service.ts`, `ntfy.ts`, `telegram.ts`, `slack.ts`, `discord.ts`, `matrix.ts`, `deliver-channel.ts`, `integration-channel.ts`, `channel-rows.ts`, `answer-links.ts`; `secrets/{vault,renamed,inline,external}.ts`; `jobs/service.ts`; `history/service.ts`; `api/{pipelines,secrets,jobs,push,history}.ts`.
- ssh/docker: strict pinned host key, credentials in 0700 temp dirs removed afterwards, plain tcp refused; the dry-run runs only `true` / `docker version` / `GET /version`.
- http: redirects not followed, no credentials in URLs, answer redacted before the cut. login-http: certificates verified unless the kubeconfig itself says insecure.
- Telegram, Slack: presses from another chat or channel are refused, approvals are checked again on the press.

## Not reached
`pipelines/targets/{kubernetes,portainer,via-node,node,agent,git}.ts` (portainer: header comment only), `pipelines/node-scripts.ts`; `integrations/` ops, mcp-proxy, mcp-run-tokens, issue-intake, live-smoke, tracker-*, notify-*, smtp-client, legacy.ts, registry-migration; `secrets/session.ts`, `transfer.ts`; all of `registry/`, `mcp/`, `gates/`, `preview/`; `api/{integrations,mcp,preview}.ts`; `packages/node/src/mcp-check.ts`, `mcp-sidecar.ts`. So VM-2191 (registry test), VM-2193 (MCP re-check) and the kubernetes/portainer half of VM-2192 were not hunted.
