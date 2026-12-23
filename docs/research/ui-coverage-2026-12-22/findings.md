# UI coverage audit, 22 December 2026 · VM-2225

**Status: not finished. Part 1 (run `01MAGCBQ`, 2026-12-23) made the machine inventory and a first list of gaps. No task is filed yet: 0 of at
most 200.** Build `081963fc4`. This report contains no product changes.

Owner decisions that apply: every task goes to the backlog (2026-12-22), at most 200 tasks for all runs together, P1 first, small gaps of one
page in one task, no test run (2026-12-23). Security findings go only into their task; here they get one neutral line.

## Inventory

| File | What | First machine answer |
|---|---|---|
| [`inventory/api.tsv`](inventory/api.tsv) | 491 API operations: route, scopes, in the CLI, first call in the web UI, fields not seen in that call | 237 auto-yes, 138 auto-partly, 108 auto-no, 8 deprecated |
| [`inventory/cli.tsv`](inventory/cli.tsv) | 456 `vibem` commands with 1,303 options | none yet, the column `checked` is empty |
| [`inventory/config.tsv`](inventory/config.tsv) | 371 config keys, with a row on a global or project settings page | global: 279 row, 28 folded into a default row, 64 no row seen |

**The machine answers are not verdicts.** `auto-partly` is mostly noise: a body passed as a variable hides its fields. `auto-no` holds raw
`fetch` calls too (cordon, uncordon, drain, uploads, file and artifact contents are in the UI). Whoever checks a row fills `checked` with yes, partly,
no or excluded, then `note` and `task`; `tables.py` keeps these three columns when it runs again.

## Gaps found so far

"Code" = read in the web sources. "Page" = seen in a browser on a throwaway master. None has been compared with `vibem task similar` yet, and each
still needs its page check before filing (only G11 had one).

| Id | Gap | Today | Seen in | Place in the UI |
|---|---|---|---|---|
| G1 | Description, priority and definition of done of a project cannot be changed; only the name can. The definition of done is shown nowhere | `vibem project set` | Code: `ProjectPage.tsx:1061` sends only `name`; `ProjectSettings.tsx:362` shows the description | Project settings › General › Project |
| G2 | A project cannot be marked done | `vibem project done` | Code: no call of `completeProject` | Project settings › Danger zone, beside Archive |
| G3 | A project cannot be moved to another git provider | `vibem project move-git` | Code: no call of `moveProjectGitProvider` | Project settings › Repos & Git (expert) |
| G4 | A folder cannot be imported as a workshop; the New menu prints the command | `vibem project import-folder` | Code: `ProjectsPage.tsx` New menu | Projects › New |
| G5 | Import of an archive: no choice of git provider, no other address for a repo | `vibem project import --git-provider --remote` | Code: `body()` in `ProjectArchive.tsx` | Import dialog |
| G6 | New project: no key prefix | `vibem project new --key-prefix` | Code: `NewProjectDialog`, `FirstProjectFields` | New project dialog |
| G7 | Repo: push rules (allow, deny) and the branch pattern of runs are shown but cannot be changed | `vibem repo set --push-allow --push-deny --agent-branch-pattern` | Code: `RepoDialog` | Repo dialog (expert) |
| G8 | A diverged mirror cannot be reset | `vibem repo push-mirror --reset` | Code: `PushDialog` sends only `branch` | Push to mirror dialog |
| G9 | Templates cannot be created from a bundle or edited; saving a project cannot add files | API only; `vibem template save --from` | Code: no call of `createTemplate`; `Templates.tsx` sends no `files` | Settings › Templates |
| G10 | The settings of the master cannot be exported or imported | `vibem settings export`, `import` | Code: no call of either | Settings › Updates & backups |
| G11 | Gate webhooks cannot be switched on: the key has no row while it is empty, so its "Turn on" never shows | `vibem config set gate_hooks` | Page: `/settings/general?setting=gate_hooks` shows no row and no note; `explain` has no entry for an empty record | Settings › General › Safety |
| G12 | A single guard number can be set only through a link to its key; the list hides it until a layer sets it | `vibem config set guards.…` | Page and code: `guardExceptionRows` in `ui/config.ts` | Settings › General › Safety, "+ exception" as for modes |
| G13 | Own tools: a custom catalog entry cannot be added | `vibem tool catalog add` | Code: no call of `addCatalogEntry` | Settings › Tools |
| G14 | Tasks: "may file tasks", requirements, duplicate of (cancel), verify without a browser, undo of the last write | `vibem task set`, `cancel --duplicate-of`, `verify --no-browser`, `revert` | Code: fields not sent, no call of `revertTask` | Task form, action dialogs |
| G15 | Several tasks cannot be changed at once | `vibem task bulk` | Code: no call of `bulkTasks` | Board › List |
| G16 | Follow-ups ("do X when Y is merged") and requests to another project cannot be created | `vibem followup`, `vibem request` | Code: no calls | New task dialog |
| G17 | The list of failure diagnoses is not shown | `vibem diagnosis ls` | Code: no call of `listDiagnoses` | Project › Runs |
| G18 | A run's page cannot push its branch now, nor decide a guard hold (check first what the Inbox card offers) | `vibem run push`, `vibem guard decide` | Code: no calls | Run page |
| G19 | Test machines of a run are not shown and cannot be removed | `vibem test-machine ls`, `rm` | Code: no calls | Run page, node page |
| G20 | Node: free disk space, delete stored account logins, run a command, apply an update plan as root | `vibem node gc`, `wipe-accounts`, `exec`, `update` | Code: no calls | Node page (expert, existing confirmations) |
| G21 | How long a join or provision token is valid cannot be chosen | `--ttl` | Code: `expires_in_s` is in no web file | Add node dialog |
| G22 | Inspect a machine and apply a fix | `vibem diag inspect`, `fix` | Code: no calls | Settings › Diagnostics (expert) |
| G23 | The master's own log cannot be read | `vibem system logs` | Code: no call of `getSystemLogs` | Settings › Diagnostics |
| G24 | Database maintenance: copies, integrity check, migrations, node status repair, secret scan, SQL | `vibem admin db …` | Code: eight operations without a call | Settings › Diagnostics (expert) |
| G25 | Clean-up job (garbage collection), unused pasted secrets | `vibem gc`, `vibem secret cleanup` | Code: no calls | Settings › General › Storage; Settings › Secrets |
| G26 | Memory: mark entries as replaced later, delete old entries of a kind, lane and expiry of an entry | `vibem memory supersede`, `prune`, `set --lane --until` | Code: no calls, fields not sent | Project › Memory |
| G27 | Repo host: pull requests, issues, CI runs and their logs, start a workflow, rulesets | `vibem pr`, `issue`, `ci`, `repo rulesets` | Code: no call of `callIntegrationOp` | Project page (check what `Reviews.tsx` shows) |
| G28 | Integrations: allowed run modes, live smoke test | `vibem integration set --run-modes`, `smoke` | Code: `run_modes` not sent, no call | Integrations (expert) |
| G29 | Pause point: allowed tasks and fix-ups | `vibem pause-point add --allow --fixups` | Code: `fixups` is in no web file | Pause dialog |

Looked at and **not** a gap: the read-only switch of a repo, cordon and drain of a node, renaming a project, trash restore and purge, flaky-test
quarantine, export of a project by parts, secrets export and import.

## What a web UI cannot do (for the owner to decide)

First list, the nearest help in the UI is still to be checked: `vibem-master reset-password`, `token create`, `restore`, `migrate` (dry run, rollback,
retry), `doctor --fix` on a master that does not start; `install.sh --update` and `--uninstall`; `vibem self-update` of a native install; every
`VIBEM_*` variable of `docs/INSTALL.md` (ports, public hosts, trusted networks and proxies, key file, memory limit, log level), which need a restart.

## Excluded so far

Meant for agents inside runs: `next`, `handoff`, `summary`, `assume`, `ask`, `propose`, `approve-request`, `notice`, `verdict`, `controller request`,
`guard raise`, `chat request` and its relatives, `diagnosis done`, `provision plan|step|exec|join|finish`, `repo clone|fetch|cat|heads`, `artifact preview`.
For scripts: the `wait` commands, `completion`, `version`, `login`, `logout`. Node and machine protocol: `joinNode`, `getNodeCa`, `registerProbe`.

## What is left

1. Check the `auto-no` and `auto-partly` rows area by area, and give every command, operation and key its verdict. Not looked at in detail: integrations and
   MCP, AI accounts, pipelines, automations, schedules, runbooks, inbox filters and bulk actions, lanes, milestones, usage, workbench, containers, history.
2. Compare simple and expert mode: what simple mode hides without a way to reach it. `surface.mjs` writes every control of 152 screens per mode.
3. State only visible in the database or logs: `fields.mjs` lists response fields no page reads. Read the past tasks and memories, `INSTALL*.md` and
   `internal/` for steps that need a command.
4. Look at each gap on a page, run `vibem task similar`, then file by priority, one task per page or group.

## Tools

After `pnpm install` and `pnpm build`; masters and browser come from `../bug-hunt-2026-12-22-ui/` (`start-master.sh`, `live-node.sh`, `drive.mjs`, `do.sh`).

- `tools/ops.mjs`, `tools/cli.mjs`, `tools/config.mjs`: operations, commands and keys as JSON, a few seconds each.
- `tools/settings-pages.js`: sent to `drive.mjs`, the keys each settings page shows (15 s). It does not open the collapsed Advanced section or the run
  access ladder: this run opened them in a second pass and added those rows to the JSON by hand.
- `tools/tables.py <dir>`: writes `inventory/*.tsv` from that JSON.
- `tools/surface.mjs <port> <expert|simple> <out>`: every control of every screen, about a minute; a second start takes only what is missing.
- `tools/fields.mjs`: response fields whose name is in no web file.
