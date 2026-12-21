# Integration setups accepted half-done (VM-2178), 21 December 2026

## 1. Question

The owner asked on 2026-12-21 (VM-2178): which integration setups can be saved "half-done" and only fail later, far
from where they were configured? The trigger was VM-2176: a repo with an SSH URL could be added without a key, and
the first run failed to clone. Every setup path the owner uses was in scope: UI, CLI, New project, install. Each case
was to be reproduced in the web UI of a fresh install at 1280 and 390 px. For each case the report records what the
UI shows at setup time and where the failure finally shows up, and proposes a fix. Each fix is filed as a
deduplicated task.

## Method

- **Fresh install.** A master built from this tree (`b59abb88`, the run's base) on test port 3101 with an empty data
  dir (`start-master.sh`). The setup wizard was walked in the browser with its setup code and a password, then every
  case went through the regular pages.
- **Real counterparts, all throwaway, memory-capped and removed afterwards.** All came from `scripts/it-services.mjs`
  in the run's Docker:
  - Gitea 1.22: an org `vibem-it`, a private repo `app`, a private repo `locked` whose `main` allows no push, an admin
    token, a regular user's write token, and a read-only token of that user.
  - ntfy 2.11, with a reader account (`read-only` on `vibem-locked`).
  - registry:2 with htpasswd.
  - An OpenSSH server (password login).
- **Runs that really clone, push and merge.** A node in the scripted replay mode (`scripted-node.sh`: `VIBEM_TESTING=1`
  + `VIBEM_TEST_FAKE_RUNTIME=scripted`, VM-1546). Sessions are the testkit's mock CLIs as child processes in a really
  cloned workspace, so no provider is called and no limits are spent. `replay-dev-code.yaml` makes the session commit
  and push in every code repo too, not only the workspace.
- **Browser.** Chromium (Playwright, the run's cached headless shell) at 1280 × 860 and 390 × 844 with touch
  (`walk.mjs`, `steps/*.mjs`, `shoot.sh`, `elshoot.sh`). Screenshots are in [`shots/`](shots/). The name says the
  case and the width: `*-form-*` is the setup step, `*-after-*` / `*-card-*` the answer at setup time, and the rest is
  where the failure surfaced.
- **CLI/API only as a second path** (marked "API"): preconditions such as the run profile of a project, the replay
  account and starting a run by hand, plus the node join from the new machine's side.
- **Not reproduced live (marked "code"):** cases that need a real provider call (AI accounts), a node with Docker
  pulling an image, or a provider that delivers webhooks to the master. For those the UI step was walked and the later
  failure point was read in the code (path:line).

## 2. Current state

The integration model is good where it was built last:

- An **integration** (Integrations › any tab) is tested right after Add, and the card shows the result
  (`IntegrationsPage.tsx:716`). A periodic health tick re-checks enabled integrations every 15 min and opens
  "Integration X is failing" after two failures (`integrations/service.ts:1592`, `:1545`).
- **Add repo** auto-runs "Test access" after save (`ReposPage.tsx:476`).
- A missing branch is shown as "saved; its remote is not ready yet" (`projects/repos.ts:67-90`).
- An **SSH remote without a key** warns in the form since VM-2176.
- **Setup failures of runs** (clone, auth) hold the project after two identical failures and open "X: runs fail before
  the agent starts" with a fix hint (`runs/setup-hold.ts:134`).

The gaps share three patterns:

1. **Read checked, write assumed.** Every check proves that VibeMachine can *read*, never that it can *push*, *merge*
   or *publish*:
   - Repo "Test access" is `git ls-remote` (`git/repo-access.ts:140`).
   - Integration tests list missing scopes but keep health green (`integrations/service.ts:1468-1474`).
   - The registry test pulls with the write login (`registry/oci-adapter.ts:150`), while nodes pull anonymously without
     a pull token (`registry/of-row.ts:38`).
2. **Later failures without an owner-facing signal.** Some failures happen after the run, outside the setup-failure
   path:
   - A push the remote refuses (`runs/dispatch.ts:788`; `pushRefused` at `:586` only knows the node's own refusals).
   - A merge that branch protection refuses (`runs/merge.ts:1580-1597`).
   - A notification that fails to send (`app.ts:5196`: a log line).

   These end up as a word in a run's reason, a log line, or nothing at all.
3. **Checks exist but nobody runs them at the right moment.**
   - The draft test `POST /integrations/test` has no web caller (`api/integrations.ts:83`).
   - New project never tests its existing repo (`projects/service.ts:220-236`).
   - An MCP server's "Check now" is never run on save (`McpDrawer.tsx:99-103`).
   - The pipeline dry-run checks only the SSH host key (`pipelines/service.ts:604`).
   - A secret's "used by" misses pipelines (`api/secrets.ts:164-186`).

## Findings

"Shows at" = when and where the owner first learns about the mistake. Severity: **P1** = silent loss of work or
spend in a loop; **P2** = a likely mistake that surfaces only far from setup; **P3** = less likely, or the failure is
clear when it comes. Fix kinds: **V** validate on save, **T** Test button / test after save, **E** a clear error with
a fix hint, **H** a health check or inbox item. Task keys are in [§5](#5-phased-plan); the case ids are in each task's description.

### Git repos (Project › Settings › Repos & Git, Projects › New › Existing repository)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| R1 | New project with a **private https repo and no credential** | Created without a word: no access check, no warning (New project skips the remote inspection and Test access that Add repo has). The first run fails `clone failed (app): … could not read Username … terminal prompts disabled`. After 2 runs the project is held with a clear inbox item "App: runs fail before the agent starts", which points to the Repos page. | First run, then the inbox after the 2nd failed run (2 runs used) | **VM-2185** · **T/V** New project tests the remote like Add repo before it creates the project (http and ssh), and refuses or asks to confirm on "not found / auth required" | [form](shots/r1-newproj-private-nocred-form-1280.png) · [390](shots/r1-newproj-private-nocred-form-390.png) · [created](shots/r1-newproj-private-nocred-after-1280.png) · [runs](shots/r1-runs-1280.png) · [inbox](shots/r1-inbox-1280.png) · [inbox 390](shots/r1-inbox-390.png) |
| R2 | Repo credential is a **read-only token** (Gitea token with `read:repository` only; the same holds for a read-only deploy key or a GitHub fine-grained token without Contents: write) | Accepted. **Test access: "Access ok: the remote lists 1 branch."** Every dev run clones, works and then fails to push (`git: app: git push failed: remote: Forbidden … 403`). The run is still marked **succeeded**, the task goes back to ready, and the scheduler starts the next run **every ~5 s: 25 dev runs in 2 minutes** (32k tokens counted for the project that day) until the project was paused by hand. No inbox item, no stall cooldown, and the Projects list shows "last run: succeeded". | Never: only in each run's reason text | **VM-2182, VM-2184** · **E/H (P1 bug)** A refused upstream push ends the run failed (not succeeded), counts as a setup failure (hold + inbox "push refused: the credential cannot write") and never restarts the task at once. **T** Test access also checks write: `git-receive-pack` ref advertisement with the credential (the remote answers 401/403 without push rights) | [form](shots/r2-newproj-readonly-token-form-1280.png) · [390](shots/r2-newproj-readonly-token-form-390.png) · [Test access ok](shots/r2-test-access-passes-1280.png) · [390](shots/r2-test-access-passes-390.png) · [run loop](shots/r2-runs-loop-1280.png) · [390](shots/r2-runs-loop-390.png) |
| R3 | **merge_to protected** on the remote (Gitea branch protection without push; the same holds for GitHub rulesets and GitLab protected branches) | Accepted, and Test access is ok. The run pushes its branch, then the merge into `main` is refused: `Gitea: Not allowed to push to protected branch main`. This shows only as one failed "Merge" row deep in the run's Log tab, whose hint names a "merge task the master created" that does not exist. The run header says succeeded, **the task is marked done**, and the code repo's change never lands. No inbox item. | Never, unless the owner opens the run log | **VM-2183, VM-2184** · **E/H (P1 bug)** A refused merge keeps the task out of done (review / "merge blocked"), opens an inbox item naming the protection and the fixes (let the VibeMachine user push, use PR mode, or another merge_to), and the hint stops naming a merge task that does not exist. **T** Test access reads branch protection through the provider API where an integration is linked | [form](shots/r3-newproj-protected-branch-form-1280.png) · [Test access ok](shots/r3-test-access-passes-1280.png) · [390](shots/r3-test-access-passes-390.png) · [run: succeeded](shots/r3-run-1280.png) · [390](shots/r3-run-390.png) · [log: merge failed](shots/r3-run-log-1280.png) · [390](shots/r3-run-log-390.png) · [task](shots/r3-task-done-1280.png) |
| R4 | New project with an **SSH URL and no key** (the VM-2176 case) | Fixed by VM-2176: the form shows the SSH key field and a warning ("No SSH key: runs use the project's deploy key … and fail to clone until it is added on the remote"). | Setup | none (control case) | [form](shots/r4-newproj-ssh-form-1280.png) · [390](shots/r4-newproj-ssh-form-390.png) |
| R5 | Add repo with a **typo in the URL** (repo not found) | Saved, but the automatic Test access right after save says "The remote has no such repository (or hides it from this key)". | Setup (right after save) | **VM-2185** · **V** (small) Ask before saving a remote that answers "not found", instead of reporting it after the save; covered by the New project task R1 | [form](shots/r5-addrepo-typo-form-1280.png) · [390](shots/r5-addrepo-typo-form-390.png) · [after](shots/r5-addrepo-typo-after-1280.png) |
| R6 | Add repo with a **merge target that does not exist** (`develop`) | Saved with a clear note: "appdev is saved; its remote is not ready yet · the remote has no develop branch (it has main): the first run starts without history and its merge creates develop". | Setup | none (by design) | [form](shots/r6-addrepo-nobranch-form-1280.png) · [after](shots/r6-addrepo-nobranch-after-1280.png) |

### Git providers (Integrations › Git)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| G1 | Gitea integration with a **token that cannot push** (`read:repository`, no `write:repository`) | Added. The add dialog has no Test; one runs after save. The integration's own test records `ok` with `push: token lacks write:repository` among missing scopes, and **health stays ok** (missing scopes never count as failing, `integrations/service.ts:1468-1474`). The Git providers card's Test (legacy path) instead shows a red **"unreachable"** with `Gitea refused GET /orgs/vibem-it (403): … [read:organization]`, so the two checks disagree, and neither says "this token cannot push". Fine-grained GitHub tokens and GitLab tokens without scope names pass as "checked on use" (`git/github-adapter.ts:203-213`, `git/gitlab-adapter.ts:206`). | Setup, but misleading; the real failure comes later as R2/R3 | **VM-2187, VM-2186** · **H/E** Missing scopes that the integration's roles need (git: push/merge; notify: publish) make health "degraded" with an inbox item naming the scope; the legacy card says "missing scope" instead of "unreachable" | [form](shots/g1-gitea-readonly-form-1280.png) · [390](shots/g1-gitea-readonly-form-390.png) · [card](shots/g1-gitea-readonly-card-1280.png) · [390](shots/g1-gitea-readonly-card-390.png) |
| W1 | Git integration in **"Webhooks" mode where the provider cannot reach the master** (or the webhook was never installed) | Accepted. The card shows "Events: webhook" and no warning. Installing webhooks is only `POST /projects/{id}/git/webhooks` (`api/git-links.ts:42`), with no caller in the web app. It never checks that the provider can reach `base_url`, and a delivery with a wrong signature answers 401 and is recorded nowhere (`webhooks/git.ts:436-453`). In "Webhooks" mode polling never starts, so pushes and CI events are simply missed; "Automatic" mode falls back to polling after 24 h (`integrations/git-poll.ts:5`). | Never (code); the UI walk shows the accepted state | **VM-2195** · **T/H** An "Install webhooks" action in the UI that sends a ping and waits for it; the card shows "no delivery since install" after N hours, and rejected signatures are counted and shown | [form](shots/w1-gitea-webhooks-form-1280.png) · [390](shots/w1-gitea-webhooks-form-390.png) · [Git tab](shots/w1-git-tab-1280.png) |

### AI accounts (Integrations › AI › Account)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| A1 | **Wrong Anthropic/OpenAI API key** (a typo) | "claude-key added · Runs can use it now." Test is offered but optional. The account list shows **ok · health ok** although nothing was checked: account health reads only the stored state (`integrations/ai-accounts.ts:133-140`). The first run that uses it fails on auth; only then is the account set invalid and the urgent "Re-login account …" item opened (`accounts/service.ts:1103`, `:1345`). The same fake key on a Codex account was stored with state `ok` (API). | First run on the account (code; not run against the real provider to spend no limits) | **VM-2189** · **T/V** API-key accounts are checked on save with a free call (the provider's model list, no tokens), and the account shows "not checked" instead of "ok" until a check or a run proves it | [form](shots/a1-apikey-form-1280.png) · [390](shots/a1-apikey-form-390.png) · [added](shots/a1-apikey-after-1280.png) · [list: ok](shots/a1-accounts-list-1280.png) · [390](shots/a1-accounts-list-390.png) |

Subscription logins that expire or are revoked behave like A1: only a run finds out. The doctor check `account`
(`doctor/checks.ts:379-436`) catches a missing vault secret and "logged in on no node", not an expired login. That is
part of the A1 task. VM-1855 (done) already stopped Codex "Add and log in" from ticking the checklist before the
login is confirmed.

### Notifications (Integrations › Notifications, Settings › Notifications)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| N1 | ntfy channel whose **token may read but not publish** the topic | Added. Test: "ok", with "Missing scopes: write:vibem-locked" in small print; health ok. (A self-hosted ntfy that allows anonymous publishing was a control: correct.) | Setup, easy to miss | **VM-2187** · **H** as G1: a missing publish scope makes the channel degraded, with an inbox item | [form](shots/n1-ntfy-readonly-form-1280.png) · [390](shots/n1-ntfy-readonly-form-390.png) · [card](shots/n1-ntfy-readonly-card-1280.png) · [390](shots/n1-ntfy-readonly-card-390.png) |
| N2 | The same channel routed to "Inbox · blocking or urgent", "Run failed" and "System health" | Every send fails `ntfy answered 403 forbidden`, which goes **only to the master log** (`app.ts:5196`). The card still says ok, "Last test ok", with no inbox item and no health change. The owner believes they get alerts and gets none. | Never | **VM-2188** · **H** A failed send counts as a failed health check of the channel (degraded → failing → inbox item, also over web push / another channel); Settings › Notifications shows the last delivery result per channel | [routing](shots/n2-routed-1280.png) · [card after failed sends](shots/n2-ntfy-after-failed-send-1280.png) · [390](shots/n2-ntfy-after-failed-send-390.png) |
| N3 | Channel **added but never routed** | The dialog says "Gets notifications once routed … Open routing", and the card says "Used by: not routed". Nothing goes to it by default. | Setup (small print) | **VM-2194** · **T** After Add, the dialog offers the routing in place ("Send these here: urgent inbox, run failed, …", preselected) and the test sends one real message | [card](shots/n1-ntfy-noauth-after-1280.png) · [tab](shots/n2-notify-tab-1280.png) |

### Registries (Integrations › Registry)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| Reg1 | Private registry (login required) **without a pull token** | Added; Test ok with `registry.pull`, because it pulls with the write login. The field says "empty = anonymous pulls". Nodes and deploys pull anonymously (`registry/of-row.ts:38`), and the registry answers 401 to anonymous `/v2/` (checked with curl). Run and deploy pulls fail later; "manifest unknown"-like errors go to the setup hold (`runs/setup-retry.ts:25`). | First pull on a node or deploy (code: the scripted node has no Docker) | **VM-2191** · **T/V** The test also pulls anonymously when no pull token is set; when that is refused it says so in the dialog ("nodes will not be able to pull: add a pull token") | [form](shots/reg1-oci-nopull-form-1280.png) · [390](shots/reg1-oci-nopull-form-390.png) · [card](shots/reg1-oci-nopull-after-1280.png) |

The registry push credential has the same "assumed" problem: the integration test reports push as "assumed: the
login grants push" (`registry/oci-adapter.ts:150`). The Registry settings Test (`registry/service.ts:430`) really
pushes and pulls a 1-byte image through a node, but only when the owner presses it there.

### MCP servers (Integrations › MCP)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| M1 | http MCP server with a **wrong URL** (or a header secret the server rejects) | Saved as "unchecked". "Check now" in its drawer finds `HTTP 400 from …/mcp` on the node, but nothing runs it on save and there is no periodic check. A server enabled for dev runs fails inside sessions, and a missing `{{secret:…}}` at run time silently drops the server (`mcp/service.ts:744`, log only `app.ts:2605`). | Only when "Check now" is pressed, else inside runs | **VM-2193** · **T/H** Run the check after save when a node is connected; enabled servers are re-checked daily; a server dropped from a run for a missing secret is a run-log warning plus a health item | [form](shots/m1-mcp-wrong-url-form-1280.png) · [390](shots/m1-mcp-wrong-url-form-390.png) · [saved: unchecked](shots/m1-mcp-wrong-url-after-1280.png) · [Check now](shots/m1-mcp-check-1280.png) · [390](shots/m1-mcp-check-390.png) |

### Pipelines and secrets (Project › Automation, Settings › Secrets)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| P1 | SSH deploy target with a **wrong password** (or a key not on the host) | Saved. The dry-run "Test" says **"ready to run … ok · host key … offers the pinned …"**: it checks only the host key. The real run fails `Permission denied (publickey,password,keyboard-interactive)` with a clear inbox item "Pipeline deploy-staging failed". Kubernetes and Portainer targets get no live check in the dry-run at all. | First pipeline run (e.g. the first deploy) | **VM-2192** · **T** The dry-run logs in (SSH `true`, Docker `version`, Kubernetes `auth can-i`, Portainer `/api/status` with the token) and reports each target | [form](shots/p1-pipeline-ssh-form-1280.png) · [390](shots/p1-pipeline-ssh-form-390.png) · [dry-run ok](shots/p1-pipeline-dryrun-1280.png) · [390](shots/p1-pipeline-dryrun-390.png) · [run failed](shots/p1-pipeline-run-failed-1280.png) · [runs 390](shots/p1-pipeline-runs-390.png) |
| S1 | **Deleting a secret a pipeline uses** | The secret list shows it as used by "—" (`used_by` misses pipelines, global MCP servers and external refs). The delete dialog says only "Runs, accounts and repos that use this secret stop working". It is deleted; the pipeline fails at its next run (`pipelines/executor.ts:986`), and the project's secrets hold does not cover pipelines (`projects/secret-needs.ts:10`). | Next pipeline run | **VM-2190** · **V** `used_by` includes pipelines and global MCP servers; the delete dialog names them; the pipeline page shows "needs secret X" | [secrets list / confirm](shots/s1-delete-secret-confirm-1280.png) · [390](shots/s1-delete-secret-confirm-390.png) |

### Nodes (Nodes › Add node)

| # | Mistake | What happens now | Shows at | Proposed fix | Screens |
| --- | --- | --- | --- | --- | --- |
| Nd1 | Join line with a **master address the new machine cannot reach** (NAT, the wrong interface, DNS) | The dialog already warns when the master was opened over loopback ("this line uses <address>, an address of the master's host — check the new machine reaches it"). On the new machine the join prints only **`vibem-node: join failed: fetch failed`**: no URL, no cause (refused / timeout / DNS / TLS), no hint (API). On the master the token stays unused until it expires; nothing tells the owner. | On the new machine, unclear; never on the master | **VM-2196** · **E** The join names the URL and the cause and gives the next step (check reachability, `VIBEM_PUBLIC_HOSTS`, the CA pin); the dialog shows "not joined yet" with these hints after a few minutes | [manual join line](shots/nd1-add-node-1280.png) · [390](shots/nd1-add-node-390.png) |

Clear today, so no task: a node without Docker shows "Docker unavailable … start Docker on the machine" on the Nodes
page within seconds (seen on the scripted node). A node's clock skew is a doctor check (`doctor/checks.ts:83-84`,
`:345-351`).

### Not walked here

- **install.sh / macOS / native installs.** The onboarding audit VM-1749
  ([findings](../onboarding-2026-12-13/findings.md)) walked install.sh on fresh test machines five days ago, and its
  gaps (VM-1848..1857) are tasks already. macOS install is new (VM-2165/2166) and needs real hardware.
- **Rate limits** (GHCR, Docker Hub anonymous pulls) and **image architecture** need real registries and foreign
  hosts. They surface as pull errors, which the setup hold already reports.
- **Trackers (Jira, Plane), deploy integrations, secrets backends:** same integration model. Their Test runs after
  save, and the G1 fix (missing scopes count) applies to them too.

## 3. Options

1. **Fix case by case** (one task per row). Low risk, and each ships alone. The three patterns stay, so new
   integrations repeat them.
2. **A generic "Test connection" contract for every integration-like setup**, plus case fixes:
   - Every form that stores a credential (integration, account, repo, registry, MCP server, pipeline target) runs the
     same three steps: a test before save (draft), "Save anyway" when it fails, and a test after save.
   - The test checks the **capabilities the roles need** (write for git, publish for notify, anonymous pull for
     registries), not only reachability.
   - Missing role capabilities make health degraded.
   - Later failures of the same capability (a push, a merge, a send) feed the same health item, so a setup that
     worked once and broke later is visible too.

   The building blocks exist: `POST /integrations/test` (draft test, no caller), the capability lists of integration
   tests, `HealthItems`, and the setup-hold path. More effort, but it closes the class.
3. **Block saving** whenever a test fails. Simple, but wrong for offline-at-setup cases (a node not connected yet, a
   remote created later, a branch the first merge creates, R6). It conflicts with the existing "saved; not ready yet"
   design.

## 4. Recommendation

**Option 2.** Fix the two P1 bugs (R2, R3) now and on their own, then build the generic test pattern and apply it per
area. The P1 bugs lose work silently or spend limits in a loop, whatever the setup UI says. The pattern keeps "save
anyway" for legitimate half-ready setups (R6) and makes every other half-done one visible at the form and in health.

## 5. Phased plan

Each step ships alone. The bugs (VM-2182, VM-2183) are filed in M30 Bug cleanup, the rest in M13 Integrations core (label `integrations`).

| Phase | Task | Priority | Covers |
| --- | --- | --- | --- |
| 1 · stop silent loss | VM-2182 A refused upstream push of a code repo ends the run failed, holds the project and opens an inbox item; no restart loop | P1 | R2 |
| 1 · stop silent loss | VM-2183 A merge refused by branch protection keeps the task out of done and opens an inbox item | P1 | R3 |
| 2 · write access at setup | VM-2184 Repo Test access checks push (receive-pack) and, with a linked integration, branch protection of merge_to | P2 | R2, R3 |
| 2 · write access at setup | VM-2185 New project › Existing repository tests the remote before it creates the project | P2 | R1, R5 |
| 3 · generic pattern | VM-2186 "Test connection" pattern: draft test in the add/edit dialogs, Save anyway, test after save; role capabilities | P2 | all |
| 3 · generic pattern | VM-2187 Missing scopes a role needs make integration health degraded, with an inbox item; the legacy git card says "missing scope", not "unreachable" | P2 | G1, N1 |
| 4 · later failures visible | VM-2188 Failed notification sends count as failed channel health checks; show the last delivery per channel | P2 | N2 |
| 4 · later failures visible | VM-2189 API-key accounts checked on save with a free call; "not checked" instead of "ok" until proven | P2 | A1 |
| 4 · later failures visible | VM-2190 Secrets used_by covers pipelines and global MCP servers; the delete dialog names them | P2 | S1 |
| 4 · later failures visible | VM-2191 Private registry without a pull token: the test tries an anonymous pull and warns | P2 | Reg1 |
| 5 · polish | VM-2192 Pipeline dry-run logs in to each target (SSH, Docker, Kubernetes, Portainer) | P3 | P1 |
| 5 · polish | VM-2193 MCP server check after save and a daily re-check; a server dropped for a missing secret is visible | P3 | M1 |
| 5 · polish | VM-2194 Notification channel: offer routing right after Add | P3 | N3 |
| 5 · polish | VM-2195 Webhooks: install from the UI with a ping; "no delivery since install" and rejected signatures on the card | P3 | W1 |
| 5 · polish | VM-2196 Node join errors name the URL, the cause and the next step; the dialog shows "not joined yet" hints | P3 | Nd1 |

## 6. Open questions

- None block the plan. One choice is made in the tasks, as an assumption the owner can overrule there: on a refused
  push or merge (R2/R3), the task goes to **review with a "merge blocked" note**, not back to ready. Ready would
  restart the loop; failed would hide the work.

## 7. Sources

All inside facts cite `path:line` at base `b59abb88`. Live reproduction: this run (`01MACFYXAJ5693BWYR0HTVAGCR`),
throwaway master and services. Outside facts:

- Gitea 1.22 token scopes (`read:repository` / `write:repository`, `read:organization`) and branch protection
  (`enable_push`): Gitea API documentation, <https://docs.gitea.com/development/oauth2-provider#scopes> and
  <https://docs.gitea.com/usage/protected-branches>, as observed live on `gitea/gitea:1.22` (version 1.22.6).
- ntfy access control (`ntfy access`, tokens, `auth-default-access`): <https://docs.ntfy.sh/config/#access-control>,
  observed live on `binwiederhier/ntfy:v2.11.0`.
- registry:2 htpasswd auth (anonymous `/v2/` → 401): <https://distribution.github.io/distribution/about/deploying/#native-basic-auth>.
- Git smart HTTP: the `git-receive-pack` ref advertisement needs push permission on the major hosts, which is the
  basis of the R2 check proposal. See <https://git-scm.com/docs/http-protocol#_smart_clients>; GitHub, Gitea and
  GitLab answer 401/403 to `info/refs?service=git-receive-pack` without write access (observed on Gitea 1.22 in this
  run: the read-only token gets 403 on receive-pack and 200 on upload-pack; to be confirmed per provider in VM-2184).
