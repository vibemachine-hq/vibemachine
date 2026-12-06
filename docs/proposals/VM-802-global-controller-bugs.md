# VM-802 — What the global controller lacks for investigating and filing VibeMachine bugs

Research run `01M94X575XEHP2XDGPEN43E414`, 2026-12-06. Task: VM-802 (M5, P2, owner request 2026-12-06). It follows
VM-801 ([`VM-801-controller-interface.md`](VM-801-controller-interface.md)) and is limited to the global controller.
Raw material:
- the all-projects controller scan the global controller ran on 2026-12-06: attachments
  `051325-controller-scan-all-projects-2026-12-06.{md,json}` on VM-802, made by `docs/research/vm-801/controller-scan.mjs`;
- the global controller's own list, in VM-802's description, from its run `01M94SP0BYQGRH9ZEA91A9KN2D`.

Tasks to file: [`docs/research/vm-802/new-tasks.bulk.json`](../research/vm-802/new-tasks.bulk.json).

## 1. Question

The owner uses the global controller to investigate VibeMachine problems and turn them into precise bugs ("you have
full access to this VM, so you can formulate problems and see bugs more correctly"). The task asks for:
1. the gaps, with evidence, including the controller's own answer;
2. a permissions table: permission mode, tools, MCP groups, skills, token scope and git access, compared with the
   prompt;
3. the small fixes (multi-status/open filter, bug-filing skill, prompt notes) and read-only source access (approved
   by the owner, delivered by VM-804);
4. the rest filed as backlog.

This research run changes no product code, so the fixes are tasks. Two of them already exist: VM-854 (the filters)
and VM-804 (source access).

## 2. Current state

### 2.1 What the scan shows for the global controller

13 of the 40 scanned runs belong to the global controller's internal project (6 controller, 7 chat; 5 of them failed
at start on 2026-11-30 with no calls). Together:
- **Calls:** 213 tool calls: 204 Bash (179 of them `vibem`), 3 MCP, 2 Skill (`vibem:project-setup`).
- **Errors:** 45 flagged `vibem` errors, 9 of them guessed commands (the scan still counts `--help` output and
  multi-command lines, so the real number is lower).
- **Workaround classes:** `vibem` piped to filters 144×, written to files 148×, python or JSON parsing 42×, transcript
  dumps 11×, polling loops 9×, temp files 9×.
- **Most used commands:** `provision exec` 55, `provision step` 38, `task ls` 22, `node ls` 15, `milestone add` 14,
  `task show` 13, `config get` 13, `run ls` 11, `run log` 11.

The pattern matches VM-801 (CLI first, MCP almost unused) with three additions: the global controller provisions
machines, investigates node and master memory, and files work in other projects.

### 2.2 Permissions table

| aspect | what the session has (evidence) | what the prompt says | mismatch → where |
|---|---|---|---|
| Permission mode | `bypassPermissions`, Claude Code 2.1.337, model `claude-opus-5-5` (scan `init` of `01M94SP0`) | — | — |
| Built-in tools | 25: Task, Bash, Read/Edit/Write, NotebookEdit, WebFetch, WebSearch, Skill, ToolSearch, Monitor, Cron*, Workflow, … (scan `init`) | — | — |
| MCP | 1 server `vibem`, 173 tools, all deferred behind ToolSearch; allowlist `vibem_mcp.tools.global_controller` = tasks, milestones, inbox, memory, search, config, runs, prompts, projects, nodes, doctor, automations, accounts (`packages/shared/src/config/schema.ts:1235-1252`) | "The `vibem` CLI (or the vibem MCP tools)"; "Yours: … MCP catalog, skills" (`packages/master/src/runs/global-controller.ts:22-26, 83-86`) | No mcp, skills, repos, jobs, artifacts or history groups → **VM-812**. Primary interface decided: CLI (VM-801) → **VM-814** |
| Skills | 7 `vibem:*` (inbox-triage, node-and-accounts, owner-checks, project-config, project-setup, roadmap-planning, troubleshoot-runs) + deep-research + 18 bundled (scan `init`) | — | No bug-filing skill → **new task 1** |
| API token | `controller:global` (`packages/master/src/runs/dispatch.ts:784-789`): every project, nodes, accounts, global config, standing rights (VM-346). Owner-only refused: the VM-801 probe and the VM-803 probe (`docs/research/vm-803/rights-probe.out.md`, column `gctl`) | "Yours, like the owner's" / "The owner's" lists (:82-91) | Matches the API, except that the prompt calls "join and provision tokens" the owner's. Since VM-437 the global controller creates them and the value goes to the owner's inbox → **new task 1** (prompt line) |
| Git | Read token for its own workspace only. Cloning vibe-machine fails: "could not read Username" (`01M94SP0`, `git clone http://<internal gitea>/…/VibeMachine.git`) | Not mentioned | Owner approved read access to every project's repos → **VM-804** (acceptance 3) |
| Chats of its project | `run:<id>` confined to the internal project (dispatch.ts sessionEnv); `vibem node image ls` → "forbidden: this endpoint is not available to run tokens" (`01M8SECQ`) | The task suggests asking "the global controller" in a chat | A chat does not have global rights → **new task 4** |
| Long text | `-d @file` / `-d -` work | Not in the prompt | → **VM-814** (command reference with long-text forms) |

### 2.3 Gap list with evidence

"Own words" means the gap is from the global controller's own list in VM-802 (run `01M94SP0`). Run ids are shortened
to 10 characters.

| # | gap | evidence (run · command · error) | covered by |
|---|---|---|---|
| G1 | No read access to VibeMachine source; bug reports stay symptom-level | own words; `01M94SP0` · `git clone --depth 1 http://<internal gitea>/agent/VibeMachine.git` · "could not read Username" | **VM-804** (owner approved 2026-12-06) |
| G2 | MCP tools are deferred; the controller defaults to the CLI | own words; scan: 3 MCP vs 179 `vibem` calls | Decided: CLI primary (VM-801, option C). **VM-812** (server instructions, allowlist), **VM-814** (prompts) |
| G3 | No transcript analysis across runs | own words; `01M94SP0` · `for r in $(vibem run ls … --all); do vibem run log $r --raw > $r.log; done` then python over the dumps; `01M8Z2E33C` · `vibem run log … --raw > /tmp/r2.jsonl; python3 -I …` | **VM-811** (`run log --tools/--errors/--grep`, `run scan`) |
| G4 | `task ls --status` takes one status; no "open" filter; paging hides tasks from grep | own words; `vibem task ls --status ready --status backlog` returns backlog only (VM-854) | **VM-854** (in progress: comma lists, `--open`, paging hint on stderr), **VM-807** |
| G5 | No reliable duplicate search for a draft bug | own words; `GET /search` ANDs every word (`packages/shared/src/schemas/search.ts:12`) and has no status filter | **new task 2** (`search --open --any`, `task similar`) |
| G6 | Master and agent memory over time not stored → leaks cannot be confirmed afterwards | own words; `01M8Z2E33C` · four `vibem node exec master -- … /proc/*/status VmRSS …` sampling loops | Stored now: **VM-684** (agent heap in node history, done) and **VM-723** (`GET /system/history`, done). Missing: a CLI/MCP reader → **new task 3** |
| G7 | No bug-filing skill; the same workflow is done by hand every time | own words; troubleshoot-runs covers runs only (`packages/master/src/skills/builtin.ts:302`) | **new task 1** |
| G8 | No direct way to read the master's own log or process stats | own words; `GET /nodes/:id/logs` is the node agent's log; no endpoint for the master's own log; event-loop delay and handles are not sampled | **new task 3** (`GET /system/logs`, stats in `/system/history`) |
| G9 | `-d @file` not in the prompt | own words | **VM-814** |
| G10 | Chats of the internal project have run rights only | `01M8SECQ3S` · `vibem node image ls` · "forbidden: this endpoint is not available to run tokens" | **new task 4** (decide with VM-864's roles) |
| G11 | `vibem artifact add --task <other project's KEY>` fails | VM-855 (global controller, 2026-12-06) · "task not found in the run's project"; `vibem task attach -p` works | **new task 5** |
| G12 | Prompt calls join/provision tokens the owner's; the API lets the global controller create them (value to the owner's inbox) | `global-controller.ts:87-91` vs DECISIONS 2026-12-02 (VM-437) | **new task 1** |
| G13 | Guessed command names and group help (`vibem node show master`, `vibem project --help`, `vibem node list`) | `01M94SP0`, `01M8Z2E33C`, `01M8YS7EJ0`, `01M8PV7HH1`, `01M8SECQ3S` · "missing or unknown subcommand" | **VM-807** (group help, did-you-mean, aliases) |
| G14 | JSON parsing for single fields; join-token script written through python | `01M94SP0` · `vibem config get --global --json \| python3 -I -c …`; `01M8SECQ3S` · `vibem provision join-token $ID --json > j.json && python3 …` | **VM-808** (`--field`, `join-token --out`) |
| G15 | Sleep and poll loops (node exec samples, Claude background-task files in `/tmp/claude-*/…/tasks/*.output`) | `01M8Z2E33C` · `until [ $(grep -c holds $f) -ge 4 ]; do …` | **VM-809** (waits) |
| G16 | Owner-only refusals hit in practice | `01M8PV7HH1` · `vibem project new … --git-provider …` · "only the owner picks the git provider of a project" | Correct (owner-only); no change |

## 3. Options

- **Bug-filing skill.**
  - (a) A new built-in skill `file-bug`, available to both controller kinds.
  - (b) Extend `troubleshoot-runs`. Its scope is "why a run failed", and adding a cross-project filing workflow would
    make it longer for every run diagnosis.
  - (a) costs one skill's description in context (about 60 tokens) and keeps both skills focused.
- **Duplicate search.**
  - (a) Status filter plus an any-words mode on the existing FTS search, with a `task similar` wrapper.
  - (b) A new embedding-based similarity service. It needs a model and a dependency, and it is not justified by about
    one bug filing a day.
  - (a) uses SQLite FTS5 bm25, which is already in use (`packages/master/src/db/repositories/search.ts`).
- **Master observability.**
  - (a) A CLI/MCP reader for `/system/history`, two more sampled values, and a log ring endpoint.
  - (b) Tell the controller to use `vibem node exec master`. It runs as the node user without docker, sees only
    `/proc`, and gives no history.
  - (a) is small and closes G6/G8 for good.
- **Chats of the internal project.** Either a read-only global grant, or only labelling the chat's rights. This is a
  rights question for VM-864's roles, not a CLI fix.

## 4. Recommendation

File the five tasks in [`new-tasks.bulk.json`](../research/vm-802/new-tasks.bulk.json):
1. `file-bug` skill + harness section + tokens line (P2);
2. duplicate search (P2);
3. master observability (P2);
4. chats of the internal project (P3 bug);
5. cross-project artifact link (P3 bug).

The rest is already covered by VM-804, VM-807, VM-808, VM-809, VM-811, VM-812, VM-814 and VM-854. Order:
- VM-854 and VM-804 first: they make the dedup and code-reading steps of the skill possible.
- Then tasks 2 and 1 together, because the skill's dedup step uses task 2.
- Then 3; 4 and 5 when convenient.

This run already used its one task-guard raise (12 tasks filed for VM-803), so the five tasks go to the project
controller as a ready, schema-checked bulk file (`vibem task bulk -f docs/research/vm-802/new-tasks.bulk.json` after
the merge). This is exactly the case VM-880 (bulk create for runs) addresses.

### 4.1 Draft of the `file-bug` skill (for new task 1)

```markdown
---
name: file-bug
description: Turn a VibeMachine problem into one precise, deduplicated bug - reproduce, collect evidence, read the code, search for duplicates, file it in the right project and tell the owner in two lines. Use when the owner reports a problem, when you find one while diagnosing, or before filing any bug.
---

# Filing a bug

## 1. Reproduce and pin down
- State the symptom in one line: what happened, what was expected, since when.
- Reproduce with the smallest command or click path; note the exact command, ids and time (UTC).
- If it does not reproduce, say so and collect what is there anyway.

## 2. Evidence (ids, not prose)
- Runs: `vibem run show <id>`, `vibem run log <id> --errors` / `--tail 50` (`--system` for setup).
- Jobs and nodes: `vibem job logs <id>`, `vibem node logs <node>`, `vibem node history <node>`.
- Master: `vibem system history`, `vibem system logs -n 200`, `vibem doctor --last`.
- Machine: `vibem diag inspect --node <n> -- <read-only command>`, `vibem node exec <n> -- <command>`.
- Copy only the lines that matter; never secrets or tokens.

## 3. Read the code
- `vibem repo clone -p vibe-machine` (read-only) and find the function behind the symptom: name file:line.
- Say what the code does, not only what the UI shows; propose the likely cause as a hypothesis.

## 4. Duplicates
- `vibem task similar "<draft title>" -p <project>` and `vibem search "<key words>" --open`.
- A match: add the new evidence to it (`vibem task note <KEY>` or a short description edit) instead of filing.

## 5. File
- `vibem task add "<symptom in one line>" -p <project> --type bug --priority <0-3> -d @bug.md --acc "<observable fix>"`
  with sections: Symptom, Repro, Evidence (ids, lines), Likely cause (file:line), Acceptance.
- Priority: 0 = data loss, security or everything stuck; 1 = a main flow broken; 2 = workaround exists; 3 = cosmetic.
- Files and screenshots: `vibem task attach <KEY> <file> -p <project>`.

## 6. Tell the owner
- Two lines: what is broken, the key of the bug, and whether anything needs them now.
```

The skill names commands that some tasks still have to deliver (`run log --errors` VM-811, `node history` VM-807,
`system history/logs` task 3, `task similar` task 2, `task note` VM-879, `repo clone` VM-804). Task 1 must ship with
the commands that exist at the time, plus fallbacks: `run log | tail`, `search` without `--open`, a description edit
instead of a note.

## 5. Phased plan

1. **Now (no code):** the controller files the five tasks from the bulk file. VM-854 and VM-804 continue in their
   lanes.
2. **Dedup and source:** new task 2 (duplicate search), and VM-804 (read-only clone for the global controller).
3. **Skill and prompt:** new task 1. Its acceptance includes the tokens line and the cross-project hints.
4. **Observability:** new task 3.
5. **Rights and polish:** new task 4 (with VM-864's roles) and new task 5.
6. **Check:** after these ship, re-run `controller-scan.mjs` over the global controller's runs. The python/JSON and
   transcript-dump classes and the guessed commands should fall to near zero.

**Status 2026-12-06 11:10Z (attempt 2, run 01M95GGHBY9X9815AMQ3A6W6BB).** The five tasks are filed: VM-890 (skill +
harness section), VM-891 (duplicate search), VM-892 (observability), VM-893 and VM-894 (bugs). On main c3bf51ed,
step 1 and the multi-status `task ls` are in. Steps 2–3 are not: VM-890, VM-891 and VM-804 are `ready` with no commit
on main. VM-802 now depends on them (`depends_on` VM-801, VM-890, VM-891, VM-804). Its acceptance items 3–5 are
checked once they merge: the `file-bug` entry in `packages/master/src/skills/builtin.ts`, a test for `search --open`
(or `task similar`), and a read-only `git clone` of vibe-machine from a global-controller run.

**Status 2026-12-06 12:05Z (attempt 3, run 01M95K6AY41TEYA5HK3ZW4DCXD).** Steps 2–3 have shipped:
- VM-890 (fc380791) and VM-891 (cc046d04) are on main 002151e8. The `file-bug` skill
  (`packages/master/src/skills/builtin.ts`, `FILE_BUG`) is in `GLOBAL_CONTROLLER_SKILLS`
  (`packages/shared/src/constants.ts:41`). The global controller harness has the section "Finding and filing
  VibeMachine bugs" (`packages/master/src/runs/global-controller.ts:78`).
- `vibem search --open --any` and `vibem task similar` give a duplicate search over open tasks. `task ls` takes a comma
  or repeated `--status` and `--open` (VM-854).
- Checked on main in this run: `pnpm vitest run` of `packages/master/test/search.test.ts`,
  `packages/cli/test/knowledge.e2e.test.ts`, `packages/master/test/skills.test.ts`,
  `packages/cli/test/builtin-skills.test.ts`, `packages/master/src/prompts/harness.test.ts`,
  `packages/shared/src/mcp/mcp.test.ts` and `packages/cli/test/list-flags.e2e.test.ts`: 7 files, 62 tests, all passed.

VM-804 (read-only clone; the global controller reads every project's repos) is implemented and in review (run
01M95HNGPTWCQGHN489JYV2BJ9, commits 8e170730, b9f31788, cec0b88a), but not on main yet. When it lands, the skill and
the harness should name `vibem repo clone` instead of the `--help` hedge: task VM-926 (backlog, depends on VM-804).
Step 6, re-scanning the global controller's runs, makes sense only after a week of runs with these changes.

## 6. Open questions (for the owner)

- **Chats of the global controller's project (task 4):** should they act with read-only global rights, or stay
  run-scoped and only say so? Default in the task: decide with VM-864's role model.
- Nothing else needs the owner. Source access is already approved (VM-804).

## 7. Sources

- Scan attachments on VM-802 (2026-12-06 05:13Z, made by the global controller with
  `docs/research/vm-801/controller-scan.mjs`): 40 runs; the 13 of project `01M8PN85HRX53EN1SP6PZRTZNH` are the
  global controller's.
- VM-802 description: the global controller's own list from run `01M94SP0BYQGRH9ZEA91A9KN2D`.
- `packages/master/src/runs/global-controller.ts` (harness, "What you can and cannot do" :82-91).
- `packages/master/src/runs/dispatch.ts:778-790` (session tokens).
- `packages/shared/src/config/schema.ts:1196-1252` (skills note, MCP allowlists).
- `packages/master/src/skills/builtin.ts` (built-in skills; troubleshoot-runs :302).
- `packages/shared/src/schemas/search.ts:11-41`, `packages/master/src/db/repositories/search.ts:41-45` (search
  semantics).
- `packages/shared/src/api/routes.ts:3168-3176` (`/system/history`), :3297-3305 (`/nodes/:id/logs`).
- DECISIONS 2026-12-02 (VM-346 standing rights, VM-437 join/provision tokens).
- VM-801 proposal and probe (`docs/research/vm-801/`); VM-803 probe (`docs/research/vm-803/rights-probe.out.md`).
- Tasks VM-684, VM-723 (done); VM-804, VM-807, VM-808, VM-809, VM-811, VM-812, VM-814, VM-854, VM-855, VM-864 (open).
