# UI coverage audit, 22 and 23 December 2026 · VM-2225

**Status: finished. 31 of at most 200 tasks filed, all in the backlog, milestone M33, labels `ui, ui-coverage`.** Build `ffdbd83df`. This report changes
no product code. Runs: `01MAGCBQ` (inventory), `01MAGCZ1` (checks, tasks, verdicts).

The question: what can the owner do only with the CLI, the API, a config file or the database? The answer: 39 API operations
and 44 commands have no UI, 27 and 30 more have a part missing. They come down to 31 tasks. Most of them are maintenance (disk, log, database, settings of a second master) and
fields that a form leaves out.

## Result

| Inventory | Rows | yes | partly | no | excluded |
|---|---|---|---|---|---|
| [API operations](inventory/api.tsv) | 491 | 372 | 27 | 39 | 53 |
| [`vibem` commands](inventory/cli.tsv) | 456 | 317 | 30 | 44 | 65 |
| [Config keys](inventory/config.tsv) | 371 | 342 | 28 | 1 | 0 |

Every row has its verdict in `checked`, the reason or place in `note` and the task in `task`.

How sure a verdict is:

- **no, partly:** read in the web sources. Most were also looked at on a page or in a dialog of a throwaway master. From the code only, because the seed
  has no such data or the control did not open there: Cancel and Verify of a task, Edit repo and the mirror dialogs, the node update button, a run held
  at a limit, containers, CI runs, pull requests and issues, saving a project as a template, the end time of an undo.
- **yes:** the web UI calls the operation, and every field of its request is named in the code of that page. Not every one was clicked through.
- A command has the verdict of the operations it calls. A key is "yes" when a settings page shows its row; "whole master only" stands in the note.

## Tasks

| Task | Priority | What | Order |
|---|---|---|---|
| VM-2819 | P1 | Project settings: edit the description, priority and definition of done, choose the key prefix of a new project, and mark a project done | |
| VM-2820 | P1 | Diagnostics: do the fix of a failing self-test check with a button instead of a printed command | |
| VM-2821 | P1 | Diagnostics: read the master's own log (level filter, live, download) | |
| VM-2822 | P1 | Node page: free disk space, with a preview of what is deleted | |
| VM-2823 | P1 | Updates & backups: export the settings of this master and import them on another one | |
| VM-2824 | P2 | Settings, Safety: add and edit gate webhooks; set a single guard limit for one kind of session | |
| VM-2825 | P2 | Board list: change several tasks at once (status, priority, milestone, lane, labels, delete) | |
| VM-2826 | P2 | Tasks: requirements, "may file tasks", duplicate of, verify without a browser and undo of the last change | |
| VM-2827 | P2 | New task: do something later ("when VM-1 is merged") and ask another project for work | |
| VM-2828 | P2 | Runs page: the list of failure diagnoses with cause, count and outcome | |
| VM-2829 | P2 | Run page: push the branch now, answer a guard hold and manage test machines of the run | |
| VM-2830 | P2 | Node page: delete stored account logins; how long a join line is valid; update that waits for running tasks | |
| VM-2831 | P2 | Repo dialog: push rules and the branch pattern of runs; reset a mirror that has diverged | |
| VM-2832 | P2 | Repos & Git: move a project to another git provider; choose provider and addresses when importing an archive | |
| VM-2833 | P2 | API: import an uploaded folder (zip or tar.gz) as a workshop project | |
| VM-2834 | P2 | Projects, New: import a folder as a workshop with a zip upload | after VM-2833 |
| VM-2835 | P2 | Diagnostics: database maintenance (copies, integrity check, migrations, node status, secret scan) | |
| VM-2836 | P2 | Storage: run the clean-up now, and delete unused pasted secrets | |
| VM-2837 | P2 | Memory: mark entries as replaced, delete old entries of a kind, set lane and expiry | |
| VM-2838 | P2 | Repos: CI runs with their jobs and logs, and start a workflow | |
| VM-2839 | P2 | Repos: list all pull requests and issues of a repo, with comments, and show its branch rules | |
| VM-2840 | P2 | Project settings: rows for the prompt size and preview ports a project may override | |
| VM-2841 | P3 | Machine console: read-only checks, fix plans and single commands on a node, for the owner | after VM-2439 |
| VM-2842 | P3 | Database: read-only SQL query for the owner, with writes behind a second confirmation | after VM-2835 |
| VM-2843 | P3 | Templates: create one from a file, edit it and add files when saving a project as a template | |
| VM-2844 | P3 | Tools: add an own entry to the catalog from a Nix package | |
| VM-2845 | P3 | AI and cloud integrations: which kinds of runs may use an account, and a live test of cloud providers | |
| VM-2846 | P3 | Runbooks, pause points and history: the fields only the CLI has | |
| VM-2847 | P3 | About: the server settings from the environment, read only, with where to change them | |
| VM-2848 | P3 | Texts that send the owner to the CLI although the page can do it | |
| VM-2849 | P3 | Small fields: details of a container, and which task a research task answers to | |

`vibem task similar` ran for each one: no duplicate. Related bugs are named in the tasks (VM-2237, VM-2340, VM-2387, VM-2466, VM-2595).

## What a web UI cannot do (for the owner to decide)

The master is down or nobody can log in. Nothing is filed for these; the last column is a proposal.

| What | Command | Help in the UI today | Proposal |
|---|---|---|---|
| Lost owner password | `vibem-master reset-password` | none: the login page does not mention it | Login page: "Forgot the password?" shows the command for Docker and standalone |
| A token when nobody can log in | `vibem-master token create` | none | the same place |
| Restore a backup | `vibem-master restore <dir> --force` | Settings › Updates & backups shows the commands with the newest backup | enough; the backup file could carry the same text |
| Master does not start | `vibem-master doctor [--fix]`, `docker logs` | one sentence on Settings › Diagnostics, which cannot be opened then | the installer prints the two commands at the end, and the "master cannot be reached" page shows them |
| Undo a migration | `vibem-master migrate rollback`, `retry`, `--dry-run` | none | the database card of VM-2835 shows the command beside each migration |
| Update the master | `install.sh --update`, `vibem self-update` | Settings › Updates & backups shows the command; `updates.command` gives a button | enough |
| Uninstall | `install.sh --uninstall [--purge]` | none | Settings › About: a link to the guide |
| Values from the environment | `VIBEM_*` in the compose or .env file, then a restart | none | VM-2847 shows them read only; changing them stays outside |

## Looked at and not filed

- **Simple mode.** The first comparison said that simple mode has no way to the import of an archive, the project export, the fields of a task and the
  details of Usage. In the browser all of them are there, behind "More options", "More fields", "More status actions", "More: save as template, export"
  and "Details". The crawler does not open these folds. Inbox, Nodes, Integrations, Pipelines and Activity need the switch "Expert mode", which stands on
  every page. Whether reports and digests come back to simple mode is inbox item 01MACMYSKR1G150FY1ZQVTHQEP.
- **Danger switches without an end** (`--until-off`): the page always sets 1 hour, 8 hours or 7 days. A safe limit, so left as it is.
- **Raw calls of an integration** (`integration ops`, `call`): the useful ones are in VM-2838 and VM-2839.
- Seen in the first list and there after all: the tool allowlist of an MCP server, the device trigger of a runbook, "Undo skip" of an update, node
  environment variables and mounts, the clean-up of containers, both answers to a guard hold (Inbox card; the run page is in VM-2829).

## Excluded

- For agents inside runs: `next`, `handoff`, `summary`, `assume`, `verdict`, `ask`, `propose`, `notice`, `approve-request`, `controller request`,
  `guard raise`, the `chat` cards, `test flaky`, `diagnosis done`, `artifact preview`, `repo clone|fetch|heads|cat`, creating and using test machines.
- For the provisioning agent: `provision plan|step|exec|join|finish|join-token`. The owner follows and approves on Nodes.
- For scripts: the `wait` commands, `completion`, `version`, `login`, `logout`. Protocol of nodes and machines: `joinNode`, `getNodeCa`, `registerProbe`.
- Replaced: the old git provider and account operations (Integrations does it), `node image` (removed).

## Texts that name a command (VM-2848)

`AccountsPage.tsx:168`, `ProjectsPage.tsx:372` (goes with VM-2834), `NodeSettingsCard.tsx:189-190`, `NodesPage.tsx:385-386, 1368, 1498`, `ProjectPage.tsx:1416`,
`JoinTokensCard.tsx:43`, `tools/ProjectTools.tsx:143`, `templates/Templates.tsx:172`, `memory/MemoryPage.tsx:971`, `provisions/ProvisionPages.tsx:531`,
`settings/DiagnosticsSettings.tsx:157`, `settings/BackupsSettings.tsx:70, 213`, `settings/SecretsTransfer.tsx:96, 228`, `projects/ProjectArchive.tsx:359`,
`runs/RunArtifacts.tsx:104`, `inbox/reasons.ts:144`, `pipelines/PipelineEditor.tsx:193`, `ui/SettingField.tsx:766`. Some of them are right as a hint.

## Not covered

- Pages with real data of a repo host, a registry or a tracker: the throwaway master has only the test integration.
- The macOS and standalone installs: only their documents were read.
- Past tasks were searched by title (2,038 done ones), not read one by one. The cases found there have their UI by now (VM-664, VM-2099, VM-2195).

## Tools

After `pnpm install` and `pnpm build`; masters and browser come from `../bug-hunt-2026-12-22-ui/` (`start-master.sh`, `live-node.sh`, `drive.mjs`, `do.sh`).

- `tools/ops.mjs`, `cli.mjs`, `config.mjs`, `cliops.mjs`: operations, commands, keys, and the operations each command calls, as JSON; a few seconds each.
- `tools/settings-pages.js`: the keys each settings page shows. `tools/tables.py <dir>`: writes `inventory/*.tsv` and keeps the verdicts.
- `verdicts.json` with `tools/verdicts.py <cliops.json> [--review]`: the rules of the verdicts, and what they give for each row.
- `tasks.json`, `filed.json` with `tools/file.py [--similar|--dry] [ID ...]`: the texts of the tasks, the duplicate check and the filing.
- `tools/surface.mjs <port> <expert|simple> <out>`: every control of 152 screens; does not open the folds of simple mode.
- `tools/fields.mjs`: response fields whose name is in no web file.
