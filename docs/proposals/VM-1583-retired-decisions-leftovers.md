# VM-1583: leftovers of the decisions retired on 2026-12-11

Research run `01M9JW972SSAF72473BSZWX8H8`, 2026-12-11. Task: VM-1583 (M8, P2, owner request 2026-12-11 in the
global controller chat). Sibling tasks this audit does not repeat: **VM-1581** (node and run image builds on nodes,
prebuild, `registry.prebuild_node_images`) and **VM-1582** (the self-update pipeline, `updates.auto_apply`).

## 1. Question

On 2026-12-11 the owner retired a set of decisions from memory (marked superseded or deleted). VM-1583 asks for every
piece of code, config, docs, prompts, tests and fixtures that exists **only** because of those decisions, in the
workspace and `internal/` repos. Clearly dead leftovers get removed. Anything big or risky becomes a follow-up task.
Generic product features stay: push mirrors, the built-in registry for projects, and the Gitea git provider.

**Why this run removes nothing itself.** This is a research run. It may write only `docs/proposals/**` and
`docs/research/**`, and `vibem task start VM-1583` was refused ("a research run starts only research tasks"). So every
removal, including the DECISIONS.md entry the acceptance asks for, is a follow-up task below with VM-1583 in it.
This is recorded as assumption 1 on VM-1583.

## 2. Current state (method)

- I searched both repos with `git grep`, tracked files only, skipping `docs/proposals/**` and `docs/research/**`.
  Search terms: the names, keys, task numbers and phrasings of each decision. I spot-checked the hits against the
  files cited below.
- I read the project config with `vibem config get … --explain`. The global layer, global prompts and saved global
  pipelines are not readable for research runs (`config read_global`, `pipelines` edit denied), so they are listed
  as checks for the controller.
- I read lanes (`vibem lane ls --all`) and the open backlog (`vibem task ls --open --all`) for tasks that still
  assume a retired decision.

Classification used in the table:
- **remove**: dead, no live caller.
- **rewrite**: text describes retired behaviour as current.
- **keep**: still live, generic, or history.
- **gap**: code that does not yet do what the *replacing* decision says.

`DECISIONS.md` entries and `CHANGELOG.md` sections are an append-only record and are always **keep**. The fix there
is one new 2026-12-11 entry (follow-up F3).

## 3. Findings (decision → leftover → verdict)

### 3.1 Gitea as the primary remote, GitHub as a public mirror (superseded by "Development moves fully to GitHub"; Gitea mirrors removed 2026-12-11)

The deploy scripts are already clean. Nothing in `internal/deploy/*` uses a `gitea` remote, a Gitea token or
`VIBEM_GITEA_*`. Every fetch uses `origin` = GitHub, for example `internal/deploy/prod-deploy-ssh.sh:71` and
`internal/deploy/images.sh:26` (`ghcr.io/vibemachine-hq`). What is left is text, almost all of it in `internal/`.

| Leftover | Path | Verdict |
|---|---|---|
| "The owner's Gitea … keeps a private push-only backup of each repo (auto mirror `gitea` after every merge)" | `internal/HOST-RULES.md:32-34` | rewrite: GitHub is the only remote of both repos. Keep the generic test rule (never create repos or tokens on a real git server; tests use `vibem-test-gitea`). F1 |
| "never published (its only mirror is the private Gitea backup)" | `internal/HOST-RULES.md:35-36` | rewrite: "never published or mirrored". F1 |
| "GitHub … is the primary remote" | `internal/HOST-RULES.md:24`, `internal/docs/DOGFOODING.md:27` | rewrite: "the only remote". F1 |
| Gitea backup paragraph (auto mirror `gitea`, VM-1389) | `internal/docs/DOGFOODING.md:35-38` | remove, or one line "Gitea mirrors removed 2026-12-11". F1 |
| "at the time the owner's Gitea over ssh" | `internal/docs/DOGFOODING.md:182-185` | rewrite: "its remote (GitHub since 2026-12-09)". F1 |
| "Repo mirrors (the `gitea` push mirrors) travel with the repos" | `internal/docs/REINSTALL.md:162-163` | rewrite: drop the parenthesis. F1 |
| home-gitea as the external host of the owner's *other* projects | `internal/docs/REINSTALL.md:5-6,70-71,144-150,191,199,209` | keep: not VibeMachine |
| Whole doc: the VM-59 GitHub push mirror, banner still names the `gitea` backup | `internal/docs/GITHUB-MIRROR.md` | remove (or move to `archive/`), and its row in `internal/README.md:17`. F1 |
| Whole doc: the move runbook. Step 5 adds `--mirror gitea=…` (`GITEA_BACKUP_TOKEN`), and the Rollback section relies on "the Gitea backup has every merge" | `internal/docs/GITHUB-MOVE.md:5,10,125-135,198-202` | archive with a top note "Gitea mirrors removed 2026-12-11; no Gitea rollback" (`internal/README.md:16`). F1 |
| "with a private backup mirror on the owner's Gitea"; HOST-RULES description names "the Gitea backup" | `internal/README.md:6,13` | rewrite. F1 |
| Stray 1-byte `testfile`, committed 2026-11-29 (b5d4bc8), from the Gitea era | `internal/testfile` | remove. F1 |
| Owner git host name on the deny list | `internal/public-tree/denylist.txt:9` + hashed `scripts/public-tree-denylist.json` | keep: home-gitea still exists, and the name must not leak |
| History-rewrite runbook naming `agent/VibeMachine` on Gitea | `internal/history-rewrite/README.md:3,39,63`, `internal/archive/CLAUDE.pre-split.md:82` | keep as a record. Add a "Done 2026-12-05" banner (see 3.10). F1 |
| "Backup mirrors of the repo (a Gitea, for example) get `main` with the next mirror push" | `docs/RELEASING.md:169-170` | remove: the project has no mirrors. F3 |
| "A release tag that should start GitHub workflows is pushed to GitHub by hand once the mirror has its commit (`docs/RELEASING.md`)" | `docs/PUBLISHING.md:57-58` | rewrite generically. RELEASING no longer describes this, and pipeline tag steps push tags to auto mirrors (SPEC §17.33, VM-1389). The rest of PUBLISHING.md is the generic mirror guide: keep. F3 |
| Example "the old Gitea after a move to GitHub" for `public: false` | `docs/SPEC.md:5309-5310` | rewrite the example: "e.g. a self-hosted backup". F3 |
| Decision 68 "(push mirror of the primary Gitea's `main`)", "a separate Gitea-only repo" | `docs/DECISIONS.md:190-194` | keep (history; already superseded by the 2026-12-09 entry at `:4322-4326`). Name it in the new entry. F3 |
| VM-1561 "reset a diverged mirror", **merged** (`2fcccd98`, 20 files, +560 lines) although VM-1561 is now cancelled; it was built for the internal → Gitea backup | `packages/master/src/git/mirrors.ts`, `packages/cli/src/commands/admin.ts`, `packages/web/src/pages/repos/Mirrors.tsx`, `docs/DECISIONS.md:4604-4610` … | keep (generic push-mirror feature: diverged detection, owner-approved reset, one-way `force` mirrors). Owner question Q1 |
| Generic Gitea adapter, `gitea-it.sh`, test fixtures with `gitea.example.com` / a `home-gitea` provider name | `packages/master/src/git/gitea*`, `mirrors.test.ts:439,601`, `git-providers.test.ts` … | keep: product feature and neutral fixtures |

### 3.2 "GitHub publication paused" (part of 2026-12-06)

| Leftover | Path | Verdict |
|---|---|---|
| None found. No tracked text in either repo says publication is paused or pending. | — | — |
| "not public yet" runtime check of GHCR package visibility | `.github/workflows/images.yml:311-312` | keep: a live check, not the pause |
| Lane N "GitHub publication" (closed, 6/6 done) | lanes table | keep: closed lane, DB history |

### 3.3 Account strategy "order until VM-1163" (now order by choice; VM-1178 cancelled)

| Leftover | Path | Verdict |
|---|---|---|
| None in either repo. No text calls `order` a workaround, names VM-1178 as pending, or says to switch back to `balanced`. | — | — |
| VM-1163 mentions (a finished fix) | `docs/SPEC.md:2098,2129,7544`, `packages/master/src/accounts/strategy.ts`, `docs/DECISIONS.md:3955` | keep |
| `balanced` as the shipped default | `packages/shared/src/config/schema.ts:1568`, `docs/CONFIG.md:138`, `docs/SPEC.md:1535` | keep: product default; `order` is this installation's global setting (`limits.account_strategy "order" global`) |

### 3.4 Steam Deck / amd64 joins through the built-in registry with node-side image builds (superseded by "Images come from GHCR only")

Mostly **VM-1581** (in progress): `vibem node image build`, prebuild, the Node images card,
`registry.prebuild_node_images` (`false global`), and the SPEC/API/CONFIG/OPERATIONS text. This audit adds one
leftover outside VM-1581's scope:

| Leftover | Path | Verdict |
|---|---|---|
| The `deck` verb of the prod deploy button: `vibem node image build "$DECK"` (node and `--run`), then `vibem node update`. It breaks once VM-1581 removes `node image build` | `internal/deploy/prod-deploy-ssh.sh:18,84-89`, `internal/deploy/prod-deploy.pipeline.yaml` (step `deck`, header line 5 "update steamdeck through the registry") | remove with the whole button pipeline (3.8). F2 |
| "Steam Deck-class" as a generic amd64 example; `steamdeck` node names in e2e fixtures | `CONTRIBUTING.md:66,96`, `e2e/screens-board-run.spec.ts:1568,2489` … | keep: neutral examples |

### 3.5 Deployment model M-B (typed environments, deploy targets, strategies, promotion) and VM-232 (superseded by "Pipelines replace environments, deploy and deploy targets")

VM-991 removed the model on 2026-12-07: `c3b94289` (shared), `97c23208` (master + migration
`0119_drop_environments.sql` + guard `packages/master/src/db/migration-guards.ts:30`), `f071a14f` (CLI env/deploy/rollback),
`ca06adf3`, `47e4a7fe` (web/e2e/seed), `e0ecd11e` (docs). `packages/master/src/environments/**` and
`packages/web/src/pages/environments/**` no longer exist. Node deploy targets (`deploy-targets.json`,
`capabilities.deploy_targets`, `NodeDeployTargetsCard`, the `deploy` integration kind) are **not** leftovers: SPEC
§17.45.8 keeps them on purpose for pipeline `docker_target` steps.

| Leftover | Path | Verdict |
|---|---|---|
| Node protocol `health_checks` (VM-258) and `ScriptRunResult.health`; no master caller sets them (only the optional param in `pipelines/node-scripts.ts:87,224,272`) | `packages/shared/src/schemas/node-protocol.ts:1616-1620,1683-1684`, `packages/node/src/runs.ts:1578,1675ff`, `NodeHealthCheck`/`HealthCheckResult` in `packages/shared/src/schemas/deploy-target.ts:19-55` | remove (node protocol: cluster-it), or wire into pipelines on purpose. F6 |
| Node protocol `env` "A deployment's environment variables (protocol 32, VM-259)"; the master never sends it (pipelines use `session_env`) | `node-protocol.ts:1621-1622`, `packages/node/src/runs.ts:1519` | remove. F6 |
| `PER_OBJECT_CHECKS` includes `environment`; the doctor has no `environment.<id>` check any more | `packages/web/src/pages/InboxPage.tsx:252-260` | remove the value and the comment. F7 |
| Container/volume kind `environment` | `packages/shared/src/schemas/inventory.ts:30`, `packages/master/src/nodes/prune.ts:27`, `packages/web/src/pages/containers/model.ts:28` | remove from the prune set and the UI group. Keep the inventory enum value only if old labelled containers must still parse. F7 |
| Job kind `deploy` (no job of it is created) | `packages/shared/src/schemas/job.ts:22` | remove. F7 |
| UI text: "an environment with a target deploys only on a node that lists it" | `packages/web/src/pages/NodeDeployTargetsCard.tsx:3,19` | rewrite: pipeline node steps with `docker_target`. F7 |
| UI text: "environment-deploy images", "Environment deploys pull the exact image" | `packages/web/src/pages/settings/RegistrySettings.tsx:126,215` | rewrite. F7 |
| UI text: "owner-only parts (automations, environments, security)" | `packages/web/src/pages/settings/ConfigSyncPanel.tsx:41` | rewrite. F7 |
| UI text: "Runs, test stacks and environments…" (+ test) | `packages/web/src/pages/containers/ContainersPanel.tsx:151,220`, `ContainersPanel.test.tsx:219` | rewrite. F7 |
| CLI help: "throwaway volumes (test stacks, environments, …)" | `packages/cli/src/commands/ops.ts:374`, `job.ts:206`, `prune.ts:4` | rewrite. F7 |
| Comments "a deployment to an environment with `deploy.target`" | `node-protocol.ts:119-120,131,1605,1681`, `packages/node/src/runs.ts:1424,1452,1492,1588`, `packages/node/src/clone-plan.ts:27`, `packages/node/src/workspace.ts:213` | rewrite to "pipeline node step". F6 |
| SPEC: permission groups list `environments`; entity history lists environments; Containers kinds/prune list environments; "environment-deploy images"; "a deployment one" (registry token); "its environments" in the op scope | `docs/SPEC.md:3191,4466,4663,4677,4695,5960,5980,6868` | rewrite. F7 |
| DESIGN / SECURITY / click-QA text: Containers grouped by "environment"; scope-matrix row with `/environments`, `/deployments`; "Environments › Deployments", "Environments cards", "Automations + Environments" | `docs/DESIGN.md:509` (check `:372`, likely terminal runtime), `docs/SECURITY.md:79`, `docs/design/CLICK-QA.md:104,112`, `docs/design/CONFORMANCE.md:71` | rewrite. F7 |
| Test fixtures using a `deploy` gate as the example gate name (gates are free-form, so they work) | `e2e/screens-chat.spec.ts:1557`, `packages/shared/src/config/config.test.ts:243,263,284`, `refs.test.ts:26-31`, `packages/master/src/db/repositories/system.test.ts:61`, `test/inline-secrets.test.ts:346-354`, `secret-rename.test.ts:89,148`, `danger.test.ts:99`, `packages/master/src/config/service.ts:165` | optional rename to `publish` in F7; harmless |
| Compat: `RETIRED_CAPABILITY_GROUPS = ['environments']`; `environments: max(0)` refusals in config-sync / template / archive schemas; tests that `deploy`/`script` automation actions are refused; API "Environments (removed)" note | `packages/shared/src/permissions-catalog.ts:352`, `schemas/config-sync.ts:50`, `project-template.ts:71`, `project-archive.ts:154`, `docs/API.md:986-992` | keep: old files and layers load or are refused loudly |
| Migrations `0030_environments` … `0090`, `0119_drop_environments` | `packages/master/drizzle/` | keep: migration history |
| VM-111 deployment proposal | `docs/proposals/deployments.md` | keep: already marked superseded |
| Design mockups (VM-248, VM-1426 snapshot) | `docs/design/mockups/**`, `docs/design/proposals/**` | keep: frozen design history |

There is no `/environments` redirect in the web router, so old links simply 404. Nothing to remove there.

### 3.6 Parallel test sessions / `parallel.concurrent_test` beside dev (superseded by "Test runs back to exclusive")

| Leftover | Path | Verdict |
|---|---|---|
| `parallel.concurrent_test` (default `false`, owner-only), the scheduler path, `CONCURRENT_TEST_BLOCK` prompt, tests | `packages/shared/src/config/*`, `packages/master/src/scheduler/service.ts`, `packages/master/src/prompts/builder.ts:117,133,371`, `scheduler/service.test.ts:1661ff`, `docs/CONFIG.md:308`, `docs/SPEC.md:5493,5563-5579` | keep: a generic product setting, off by default. The project no longer sets it (`parallel.concurrent_test false default`). The retired decision was the project's *value*, and that is already gone |
| `parallel.max_test_sessions = 2` on the project (VM-333, owner 2026-12-01: several test sessions split the review queue, never beside dev without `concurrent_test`) | project config, `docs/SPEC.md:5584ff` | keep. This is a separate decision from "tests beside dev", and the 12-03 decision does not retire it. Owner question Q2 in case the owner meant both |

### 3.7 Earlier branch flows (develop→main merge inside release; the 12-09 branch flow; superseded by "Release flow: main = nightly-tested, release = tag on main, version bumped on develop", 2026-12-10)

The release pipeline itself already follows the new flow (`docs/pipelines/release.yaml:1-8`: nothing merged, main
never pushed). The leftovers are CI behaviour that still assumes the old flow, plus text.

| Leftover | Path | Verdict |
|---|---|---|
| A tag `v*.*.*` **rebuilds** the images (`on: push: tags`), but the replacing decision says "a release is a tag on main (the tested commit, no rebuild)" | `.github/workflows/images.yml:7-8,16,31-33`, `.github/workflows/release.yml:2`, `docs/RELEASING.md:36-37,171` | gap: retag the main commit's tested `sha-<short>` images as `vX.Y.Z` / `latest`. F5b |
| "One commit, one publisher (VM-1474): the release pipeline pushes main and the tag" plus the skip of a main push whose commit carries `v<version>`. This exists only for the old merging release | `images.yml:20-25`, `scripts/image-release.mjs:15-19,54,75`, `docs/RELEASING.md:38-40` | remove with F5b (with retagging there is one publisher by construction) |
| Nightly git tag moved with `git tag -f` / `git push -f`: "a second main push on the same day moves that day's tag". The decision says immutable `X.Y.Z-nightly.YYYYMMDD` tags | `images.yml:358-361,388-392`, `docs/RELEASING.md:60-61`, `docs/SPEC.md:7468-7470` | gap: refuse or skip an existing tag. F5a |
| Fallback "its commit = the git tag `nightly` if any" (the moving tag, now deleted by the workflow) | `packages/master/src/updates/release-check.ts:12,43-44` (`NIGHTLY_REF`), `docs/SPEC.md:7461`, `docs/API.md:1057` | remove. F5a |
| "Up to v0.5.0 the release pipeline merged develop into main itself" | `docs/SPEC.md:7198`, `docs/RELEASING.md:156-157` | remove from SPEC (history belongs in DECISIONS); RELEASING may keep one line. F3 |
| By-hand release: `git merge --ff origin/develop` then tag and `git push origin main v$v` | `docs/RELEASING.md:163-164` | rewrite: the by-hand release only tags the promoted main commit; promotion stays separate. F3 |
| "`v0.5.0` stays the latest release" | `docs/RELEASING.md:59` | rewrite: "the newest stable release stays Latest". F3 |
| Citations "owner decision 2026-12-09" for the flow | `docs/RELEASING.md:13`, `docs/pipelines/nightly-promote.yaml:1`, `docs/pipelines/release.yaml:2`, `.github/workflows/nightly.yml:1`, `scripts/nightly.mjs:2`, `internal/docs/DOGFOODING.md:86` | rewrite to the 2026-12-10 decision and the new DECISIONS entry. F3 / F1 |
| "Pull requests … against `main`" | `CONTRIBUTING.md:8` | rewrite: against `develop` (the GitHub default branch). F3 |
| Project config `prompt_builder.merge.extra`: "Stay current with main … `git fetch origin main` … if origin/main is not an ancestor…", plus "prod builds before VM-237". The workspace merges into `develop` since 2026-12-09 | project config (controller) | rewrite: "the repo's `merge_to`". Controller request C1 (research runs cannot write config) |
| Test fixtures that merge develop into main | `git.test.ts`, `pipeline-release.test.ts` | keep: they test nightly-promote |

### 3.8 Self-update pipeline in prod (superseded by "Dropped 2026-12-11": prod updates only with `deploy-prod.sh --tag vX.Y.Z`)

The self-update pipeline itself is **VM-1582**: `docs/pipelines/self-update.yaml`, `scripts/self-update*.sh`, Update
now / `updates.auto_apply`, and DOGFOODING §1a. This audit found one more prod path that the same decision retires.
VM-1582 does not cover it:

| Leftover | Path | Verdict |
|---|---|---|
| The **`prod-deploy` button pipeline** (owner 2026-12-07): pause → backup → `git reset --hard origin/main` + `deploy-prod.sh --tag` (a **build** of origin/main) → wait → `deck` (node image builds, 3.4) → resume → rollback. It goes against "prod only `deploy-prod.sh --tag vX.Y.Z`" and DOGFOODING's own "Prod never redeploys itself: nothing inside VibeMachine runs `deploy-prod.sh`" (`internal/docs/DOGFOODING.md:22`) | `internal/deploy/prod-deploy.pipeline.yaml`, `internal/deploy/prod-deploy-ssh.sh` (forced command), `internal/docs/DOGFOODING.md:158-160` | remove both files and the DOGFOODING sentence. On the host (owner): delete the saved global pipeline `prod-deploy`, the `authorized_keys` line of the forced command, and the vault secret `PROD_DEPLOY_SSH_KEY`. F2 |
| `v0.5.0` in the self-update setup steps | `internal/docs/DOGFOODING.md:150-151` | goes with VM-1582's DOGFOODING §1a rewrite |

### 3.9 Nightly heavy GitLab suite (VM-1149 cancelled)

Fact check: the memory says "the GitHub Actions nightly (full gate + e2e) covers it". The Nightly does **not** run
the live GitLab suite. Nothing in `.github/workflows/*.yml` mentions `gitlab` or `--heavy`, and the gate starts no
services (CLAUDE.md, "Integration test kit"). The gate covers GitLab only through the recorded-fixture contracts
(`fixtures/integrations/gitlab-*.json`). The live GitLab CE suite now runs on demand only. That is the owner's
trade-off, but the docs should say so rather than claim nightly coverage.

| Leftover | Path | Verdict |
|---|---|---|
| "GitLab CE only heavy (… nightly runbook VM-1149)" | `CLAUDE.md:103-104` (`AGENTS.md` symlink) | rewrite: on demand with `--heavy` on a machine or runbook that fits it. F4 |
| "only from a runbook that reserves them (…), nightly via a `runbook` schedule; task VM-860" | `CLAUDE.md:186-187` | rewrite: drop "nightly via a runbook schedule"; keep the reservation mechanism (VM-860, generic). F4 |
| "nightly through the heavy runbook (VM-1149)", "(nightly, VM-1149)", "only nightly on a node that fits them", "Nightly = a project schedule with action `runbook`" | `docs/SPEC.md:6520-6521,6628,6999-7000,7007-7008` | rewrite / remove. F4 |
| "the nightly runbook of VM-1149" | `packages/master/test/gitlab.contract.test.ts:5-6` | rewrite the comment. F4 |
| Usage and refusal messages: "nightly from a runbook that reserves them", "e.g. nightly" | `scripts/it-services.mjs:10,475,877,909` | rewrite. F4 |
| Backlog **VM-1182** "Add the harbor suite … to the nightly heavy runbook (VM-1177)" waits on VM-1149, which is now cancelled | backlog | cancel or rescope to "on demand". Controller request C2 (research runs cannot cancel) |
| Runbook reservations (`--reserve-memory`/`--reserve-pids`, VM-860), `docs/API.md:859`, `docs/DECISIONS.md:3357` | | keep: generic feature |

### 3.10 Lane decisions of closed lanes (51), one-off v0.5.0 decisions, M5 pause, main history rewrite

| Leftover | Path | Verdict |
|---|---|---|
| Closed lanes A–Y with owned-path globs, some naming removed paths (`E`/`I`/`X`: `packages/master/src/environments/**`, `packages/web/src/pages/environments/**`) | lanes table (DB) | keep: closed lanes are history and match nothing. Only lane Z is open (42/43 done). No tracked doc, config or prompt names a project lane as current |
| `internal/history-rewrite/README.md` reads as a pending cut-over runbook. The rewrite was pushed 2026-12-05T14:58Z (`history-rewrite/archive/20261205T1456Z/PUSHED`) | `internal/history-rewrite/README.md`, `internal/README.md:21` ("cut-over runbook, later the old-history bundle…") | rewrite: "Done 2026-12-05" banner, and README row to "done; archive/ holds the bundle and the maps". Keep the 21 MB directory: the old-history bundle is the only copy of pre-rewrite history. F1 |
| `--tag v0.5.0` examples | `internal/README.md:33`, `internal/docs/DOGFOODING.md:69-70` | rewrite to `vX.Y.Z`. F1 |
| "As of 2026-12-11 none of v0.5.0 … has [native bundles]" | `internal/docs/REINSTALL.md:20` | keep: dated, a current gate of the reinstall |
| `v0.5.0` as a sample version | `install.sh:6-7`, `docker-compose.release.yml`, `docs/INSTALL*.md`, `RELEASING.md:53,68,195-197` | keep (optional later cleanup) |
| M5 pause | `docs/DECISIONS.md:84-88`, `docs/ROADMAP.md:17` | keep: history/roadmap; nothing current refers to a pause |
| M10 "Public release v0.5.0" milestone, open 108/109 | milestones | controller check: close it once its last task is decided (not a repo leftover) |

## 4. Options

- **A. One big cleanup task.** Simple to file. But it mixes a node-protocol change (cluster-it), a CI workflow
  behaviour change, internal docs and public docs, so its review and test run would be heavy. A failure in one
  part blocks all the others.
- **B. Small follow-ups by repo and risk (recommended).** Text-only changes per repo (F1, F3, F4) are each one run
  with no product risk. The two CI behaviour gaps (F5a small, F5b bigger) and the two code cleanups (F6 node
  protocol, F7 web/shared/docs) ship on their own. The prod-deploy retirement (F2) needs an owner step on the host.
  Each one fits CLAUDE.md's "small commits" and keeps the gate green.
- **C. Docs only, leave dead code.** Cheapest, but it leaves dead protocol fields and UI groups that confuse later
  agents (the VM-1567 lesson: stale labels cost a real investigation).

There are no licence or dependency questions. Nothing here adds a dependency or a migration: F7 deliberately keeps
`0119` and the compat refusals.

## 5. Recommendation

**Option B.** Ship F3 first, because it carries the DECISIONS.md entry that VM-1583's acceptance asks for. That entry
should also name VM-1581 and VM-1582 so there is one 2026-12-11 retirement entry, not three overlapping ones; the
sibling tasks can then add only their technical entries. Then ship F1 and F2 in `internal/` (F2 before VM-1581 merges,
or the `deck` verb breaks the button anyway), F4, F7, F5a, and finally F5b and F6, which need the most care.

## 6. Phased plan (follow-ups, each ships alone)

| # | Task | Repo | Milestone | Risk |
|---|---|---|---|---|
| F1 (VM-1584) | internal docs: drop the Gitea mirror/backup text; archive GITHUB-MIRROR/GITHUB-MOVE; history-rewrite "done" banner; `vX.Y.Z` examples; remove `testfile` | internal | M8 | none |
| F2 (VM-1585) | Retire the `prod-deploy` button pipeline and `prod-deploy-ssh.sh` (+ owner host steps) | internal | M8 | low (owner step) |
| F3 (VM-1586) | DECISIONS 2026-12-11 retirement entry + public doc leftovers (RELEASING, PUBLISHING, SPEC mirror example, SPEC v0.5.0 merge note, CONTRIBUTING `develop`, flow citations) | workspace | M8 | none |
| F4 (VM-1587) | Heavy suite text: CLAUDE.md, SPEC, `it-services.mjs` messages, gitlab contract comment | workspace | M12 | none |
| F5a (VM-1588) | Immutable nightly tags; drop the moving `nightly` git tag fallback (`NIGHTLY_REF`) | workspace | M8 | low (CI) |
| F5b (VM-1589) | A release tag retags the tested `sha-<short>` images instead of rebuilding; drop the VM-1474 skip | workspace | M8 | medium (CI, build stamp) |
| F6 (VM-1590) | Node protocol: drop the unused `health_checks`/`health` and `env` script fields, and the node's health-check runner | workspace | M19 | medium (node protocol, cluster-it) |
| F7 (VM-1591) | Environments leftovers in web/shared/CLI text, kinds and docs | workspace | M19 | low |

Filed as VM-1584…VM-1591 (backlog, label `followup`). Controller requests (rights a research run lacks): **C1** (01M9JWSNAPSVMQNH5BGV4JZP6F) fix `prompt_builder.merge.extra` (`main` → the repo's
`merge_to`, drop the VM-237 note); **C2** (01M9JWSNMM2WBBR07Z613KWA70) cancel or rescope VM-1182; and a check of the global prompts and saved
global pipelines for the same leftovers (research runs cannot read the global layer; 01M9JWSNWBMG2YEXGK95AVWR37).

## 7. Open questions (owner)

Asked as inbox group `VM-1583-retired` (01M9JWT47PGDTEWHBHQBH5GAP3, 01M9JWT4G0MESFNDJY5HY5KDJR; both default a).

- **Q1.** VM-1561 is cancelled, but its code was merged on 2026-12-11 (`2fcccd98`: diverged-mirror detection, an
  owner-approved "Reset mirror to source", one-way `force` mirrors). Keep it as a generic push-mirror feature
  (recommended), or revert it?
- **Q2.** The retired item "parallel test sessions beside dev" is read here as `parallel.concurrent_test` only. The
  project still runs `parallel.max_test_sessions = 2` (VM-333: several test sessions split the review queue, never
  beside dev). Keep it (recommended), or set it back to 1?

## 8. Sources

All inside facts, as of `dce7d32c` (workspace) and `c45efdd` (internal), 2026-12-11:
- Memory: `01M9JW7YWHTMGKZ35PJAJDD8A5` (Dropped 2026-12-11), `01M966RGYRN2RPYPHC6SYDV4T2` (Pipelines replace
  environments), `01M8WKTEFK7P5GFB1V57MV2PPV` (Test runs back to exclusive), `01M9G6NF5S3WVSA1ARXXR95ZHD` (Release
  flow), "Accounts are used in order, not balanced", "Images come from GHCR only".
- Tasks: VM-1581, VM-1582, VM-1561 (cancelled; `2fcccd98`), VM-1575, VM-1149, VM-1178 (cancelled), VM-1163 (done),
  VM-1182 (backlog), VM-991 commits `c3b94289`, `97c23208`, `f071a14f`, `ca06adf3`, `47e4a7fe`, `e0ecd11e`.
- `vibem config get parallel|limits.account_strategy|registry|prompt_builder --explain` (project vibe-machine,
  2026-12-11 15:45Z); `vibem lane ls --all`; `vibem milestone ls`.
- File paths and lines as cited in §3.
