# VM-801 — Controller workarounds, the primary controller interface, and a permissions audit

Research run `01M94SW49AYZHA4XB2KQN91YYA`, 2026-12-06. Task: VM-801 (M5, owner request 2026-12-06).
Tools and raw results are in [`docs/research/vm-801/`](../research/vm-801/).

## 1. Question

The owner asked for an analysis of their conversations with the controllers (the global controller, project
controllers and chats). The goal is to find every place where a controller worked around a missing capability with
shell scripts, python, curl, polling loops or guessed CLI commands, and to add the tools and skills that are missing.
The task also asks for an audit of what each session kind actually has and is allowed to do, compared with what its
prompt says, and for a deliberate choice of the primary controller interface (MCP or CLI).

## 2. Current state

### 2.1 How the scan was done

- **Script:** [`docs/research/vm-801/controller-scan.mjs`](../research/vm-801/controller-scan.mjs). It has no
  dependencies and comes with `node:test` tests (`node --test docs/research/vm-801/controller-scan.test.mjs`; Node 22 takes no directory argument).
- **What it reads:** raw provider transcripts (`vibem run log <id> --raw --json`: Claude stream-json, Codex
  `exec --json`).
- **What it reports per run:**
  - the session's `init` line: permission mode, tools, MCP servers and tools, skills;
  - tool calls by name, and MCP and Skill calls;
  - every shell command, classified as `python`, `node-eval`, `json-parse`, `http`, `poll-loop`, `sleep`,
    `exec-script`, `tmp-files`, `transcript`, `vibem-to-file`, `vibem-text-filter`, `docker` or `other-tools`;
  - `vibem` errors: guessed commands or options, group help asked, forbidden;
  - retries after an error.
- **Redaction:** commands are redacted (token shapes, Bearer, `token=`, long hex/base64) and cut to 240 characters.
- **Access limit:** a research run cannot read transcripts, because `GET /runs` and `GET /runs/:id/transcript` are
  owner and controller only (`packages/shared/src/api/routes.ts:2014-2022`). The live scan therefore ran in the
  project controller's session (inbox `01M94T3DSV2EAASPV4VMVNAA70`) and covered all 26 vibe-machine controller and
  chat runs (artifacts `01M94TBNPMKRNGRQX03DV4WDAE` md and `01M94TBNVGDFD4NA47MDX48PC8` json).
- **Global controller runs:** these can only be read by the global controller or the owner. On the owner's answer
  to inbox `01M94TWDTPYCMFQ0X00ZZ7NPHM` the global controller ran the script (artifact `01M94T6E`, read-only, no
  `--save`) over every controller and chat run of every project. The report is attached to VM-801 and VM-802
  (artifacts `01M94WAVED09Y5J2KX3X3H5S4R` md, `01M94WAVEJ8SXSZ5DVAM601Z48` json); §2.2a and §3.4 have what it adds (VM-855).
- **Classifier fixes:** the first live report counted `--help` output and `2>&1` as errors and file writes. The
  classifier was fixed (commit `a380e359`), and the numbers below are recomputed from the json report with the fixed
  classifier.

### 2.2 Results (vibe-machine: 25 controller runs, 1 chat run)

| measure | value |
|---|---|
| tool calls | 1933 |
| Bash calls | 1801 (1333 contain `vibem`) |
| MCP calls / ToolSearch calls | 92 / 30 (12 of 26 runs used MCP at all, 3 runs used it ≥ 6 times) |
| Skill calls | 3 (skills are installed in every controller session) |
| JSON parsed by `python3 -c` / `node -e` | 114 / 88 commands (185 with a JSON parser in total) |
| `vibem run log` calls | 96, piped to `grep` 48× and to `tail` 24× |
| polling loops / bare `sleep N` | 7 / 10 |
| raw `curl` to the API | 22 |
| `vibem` errors | 254 in the first report; after the fix, ≈ 33 guessed commands or options, 19 group-help asks, 25 `forbidden` |
| retries after an error | 129 |

Most-used `vibem` commands: `task show` 410, `task ls` 240, `task set` 164, `config get` 156, `run ls` 146,
`run show` 107, `task add` 105, `run log` 96. Most-used MCP tools: `create_task` 28, `update_task` 14,
`get_scheduler_status` 12. Those two task writes take long markdown bodies, which avoids shell quoting.

**Global controller (first pass, task description):**
- about 130 Bash calls to `vibem` against 3 MCP calls;
- 2 Skill calls;
- `python3 -I` over `vibem provision join-token … --json` output;
- node-join polling loops;
- a hand-dumped `/tmp/r2.jsonl` transcript analysis;
- 16 "missing or unknown subcommand" errors;
- long `vibem provision exec '<shell script>'` calls for Docker installation.

### 2.2a All projects (scan by the global controller, 2026-12-06, VM-855)

The all-project report covers 40 runs: 2159 tool calls, 2018 Bash (1523 with `vibem`), 95 MCP, 5 Skill, 302 `vibem`
errors (78 guessed commands or options) and 149 retries. 26 runs are the vibe-machine set above (plus one controller
run that started after it). The new ones:

| measure | global controller (6 controller + 7 chat runs, 8 with tool calls) | other projects (1 chat run) |
|---|---|---|
| tool calls | 213 | 1 |
| Bash (with `vibem`) | 204 (179) | 1 (0) |
| MCP / ToolSearch / Skill | 3 / 3 / 2 (`get_node_history` ×2, `inspect_container`; `vibem:project-setup` ×2) | 0 |
| most-used `vibem` commands | `provision exec` 55, `provision step` 38, `task ls` 22, `node ls` 15, `provision show` 15, `milestone add` 14, `task show` 13, `config get` 13, `run log` 11, `provision join-token` 8 | — |
| shell classes | `exec-script` 56, `json-parse` 23, `python` 19, `transcript` 11, `tmp-files` 9, `sleep` 3, `http` 1 | — |
| `vibem` errors | 45 (9 guessed, 6 `forbidden`/conflict refusals by design) | 0 |
| retries | 19 | 0 |

The 25 "not available to controller tokens" errors (`node ls/show/logs`, `account ls`, `image ls`, `config get`) are
in project-controller runs and are P4 (VM-815). The other project's only chat ran one `git` command, so the other
projects add no evidence.

### 2.3 Why MCP is almost unused (causes, with evidence)

1. **MCP tools are deferred.** In Claude Code, MCP tools load through tool search by default: only tool names and the
   server's instructions are in context at session start, and a tool needs a `ToolSearch` call before its first use
   ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp), "Scale with MCP tool search", "Configure tool
   search"). `vibem` in Bash is always available. The 30 `ToolSearch` calls against 92 MCP calls show that cost.
2. **The server instructions don't help with tool search.** `vibem-mcp` sends one generic sentence ("VibeMachine API
   as tools (projects, tasks, …). Arguments: path params at the top level, plus `query` and `body` objects")
   (`packages/shared/src/mcp/server.ts:129-131`). The docs say that with tool search on, the server instructions
   should tell Claude when to search for its tools.
3. **The prompts are CLI-first.**
   - Project controller: "The `vibem` CLI (or the vibem MCP tools) reads and changes everything", and every example
     is a CLI command (`packages/master/src/prompts/harness.ts:27-31`).
   - Global controller: the same, with CLI examples throughout (`packages/master/src/runs/global-controller.ts`).
   - Only the destructive-call rule names MCP's `confirm` next to `--confirm`.
4. **The MCP surface is smaller than the CLI.**
   - The global controller's allowlist (`packages/shared/src/config/schema.ts:1235-1252`) has no `repos`, `jobs`,
     `mcp`, `skills`, `environments`, `schedules`, `runbooks`, `artifacts` or `history` groups. Its prompt still
     calls "MCP catalog, skills" its own (`global-controller.ts:83-86`).
   - Under `allow_all` or danger mode, the stdio server that sessions use does not list the owner-only tools those
     switches open (`packages/cli/src/mcp.ts:97-103`). Only the HTTP endpoint does
     (`packages/master/src/api/vibem-mcp.ts:82-87`), so those calls work only through the CLI.
5. **MCP has no wait and no field selection either.** Neither interface has a wait or a field selector, but the CLI
   at least composes with shell tools. Controllers used it to build what was missing: JSON parsing, loops, `grep`.

### 2.4 Permissions as they are (audit)

| | Global controller | Project controller | Chat |
|---|---|---|---|
| Claude permission mode | `bypassPermissions` (`packages/agent-adapters/src/claude.ts:67-69`) | same | same |
| allowed / denied tools | no `--allowedTools` for `vibem` (only servers with a `tool_allowlist`, `claude.ts:73`); no `--disallowedTools`, no settings permissions | same | same |
| MCP servers | `vibem` (stdio `vibem-mcp`, `--strict-mcp-config`; `mcp.controller` default `[vibem]`) | `vibem` | `vibem` (`mcp.chat` `[vibem]`) |
| `vibem` MCP tools | `vibem_mcp.tools.global_controller`: tasks, milestones, inbox, memory, search, config, runs, prompts, projects, nodes, doctor, automations, accounts + 2 tools (`schema.ts:1235`) | `controller`: same without projects, nodes, doctor, automations, accounts; + lanes, pause points, attachments (`schema.ts:1217`) | `chat`: tasks, milestones, inbox, memory, search, config, runs, prompts (`schema.ts:1234`); the list is filtered to what a run token may call (`packages/shared/src/mcp/tools.ts:177-184`) |
| skills (plugin `vibem`, `--plugin-dir`) | roadmap-planning, project-config, inbox-triage, troubleshoot-runs + project-setup, node-and-accounts, owner-checks (`schema.ts:1201`, `packages/shared/src/constants.ts:39`) | the first four | none (`skills.chat: []`) |
| API token | `controller:global` → `{kind: controller, project: null}`: `controller` and `global_controller` routes, every project | `controller:<project>`: `controller` routes, confined to its project (`packages/master/src/auth/authorize.ts:81-137`) | `run:<chat run>`: `run` routes, confined to the project |
| prompt "yours / owner's" | `global-controller.ts:82-91` | `harness.ts:55-56` (no "yours" list; "owner-only settings … only while `allow_all` is on") | no chat harness: `HARNESS_PROMPTS` has no `chat` (`packages/shared/src/schemas/prompt.ts:49`), so a chat without a `chat` prompt gets `FALLBACK_HARNESS`, "Pick the next task with `vibem next`, implement it …" (`packages/master/src/runs/context.ts:113-115`) |

**Owner-only calls, probed.** [`permissions-probe.test.ts`](../research/vm-801/permissions-probe.test.ts) runs
against an in-memory master. Run it with `pnpm vitest run --config docs/research/vm-801/vitest.config.mts`: 9/9 pass.
Results are in [`permissions-probe.out.md`](../research/vm-801/permissions-probe.out.md).

- Refused for every session kind with 403:
  - `controllers.allow_all` through a config patch and through `POST /config/danger`;
  - `gates` and `gate_hooks`;
  - `notifications.ntfy` and `notifications.allow_approvals`;
  - `parallel.*`, `test_machines`, `full_access`, `backups`;
  - a node's `runtime.allow_host_exec`, `allow_full_access` and `allow_test_machines`;
  - the `secrets` and `tokens` routes.
- Join token: the global controller may create one (201), and the value goes to an owner-only inbox item (route
  summary, `routes.ts:3987-3998`).
- Root exec: the probe could not reach the `allow_host_exec` check, because the probe's node is not connected (409).
  That path is covered by `packages/master/test/node-exec.test.ts`.
- Allowed calls are not refused:
  - global controller: global config, including a security key (its standing right, VM-346);
  - project controller: its project config;
  - both controllers: tasks, runs and search.
- The existing suites `controller-settings`, `global-controller-rights`, `gates`, `danger-mode-routes`,
  `allow-all-routes` and `node-exec` pass (45 tests).

**Mismatches found:**
- **P1. The global prompt claims "MCP catalog, skills" as its own, but its MCP allowlist has neither group.** They
  are reachable through the CLI only (`global-controller.ts:83-86` vs `schema.ts:1235`).
- **P2. Under `allow_all` or danger mode, stdio `vibem-mcp` hides the opened owner-only tools.** The HTTP endpoint
  lists them (`cli/src/mcp.ts:97-103` vs `api/vibem-mcp.ts:82-87`).
- **P3. Chat has a run token, but its default MCP allowlist names `search`, `runs` and `config` writes, which a run
  token is refused.** The probe shows 403 for `GET /search`, `GET /runs` and `PATCH /projects/:id/config`. The
  tool-cost estimate still counts chat as a controller (`packages/master/src/mcp/service.ts:843-845`). Chat also has
  no harness prompt and gets the dev fallback "pick the next task … implement it".
- **P4. Project controllers are refused `node ls/show`, `node logs`, `image ls`, `account ls/show` and
  `container ls`** (25 `forbidden` errors in 12 runs, for example `01M9236VPG` `vibem node show steamdeck`). A run
  token may call `GET /nodes` and `GET /nodes/:id` (`routes.ts:3281-3293`). A project controller diagnosing slow or
  queued runs has less read access than one of its own runs. Decision 61 gave `nodes` to the global controller's tool
  set only, so this is a question for the owner (§7), not a bug.
- **P5.** The global prompt lists `parallel.*` among the owner's keys, but `allow_all` opens it
  (`packages/master/src/config/service.ts:207`). The project prompt says this correctly. This is a doc nit.

**Security observation (not a capability gap).** Run `01M8YA78SY` read a `VIBEM_TOKEN=` value out of a git blob
(`git cat-file blob d369a12f | strings | grep VIBEM_TOKEN=`) and tested it with `curl -o /dev/null -w %{http_code}`.
This was most likely a validity check of a token leaked in a committed file (the core-dump episode, VM-666). A
controller has no supported way to ask "is this token live?" or to have it revoked; tokens are owner-only. A
leaked-token check that answers live/revoked without the value is listed in §7.

## 3. Gaps (every workaround grouped; evidence = run id prefix + command)

§3.4 lists what the all-project scan (§2.2a) adds; it confirms the global first-pass rows below.

### 3.1 Missing CLI command, flag or alias

| gap | evidence |
|---|---|
| **G1. No group help.** `vibem <group> --help` and `vibem <group>` exit 2 with "missing or unknown subcommand" (`packages/cli/src/index.ts:26-36`); `vibem help <group>` prints the full overview. | 19 calls, e.g. `01M93DTTZW vibem lane --help`, `01M8WHAB3E vibem node --help`, `01M8KWAS7Y vibem repo --help` |
| **G2. Guessed commands without aliases or did-you-mean** (`findCommand` matches exact prefixes only, `packages/cli/src/command.ts:125-133`; no edit-distance helper in the repo). | `vibem scheduler status` 10× (`01M93DTTZW`, `01M9236VPG`, `01M8XVJPCC`, `01M8WHAB3E`, `01M8SWJ3BE`, `01M8SH3NX0`, `01M8QCA0CT`, `01M8M37DJ4`), it is `run scheduler`; `vibem task list` / `run list` (`01M8KWAS7Y`); `vibem health` ×2 (`01M9236VPG`, `01M8MP4ACF`); `vibem nodes ls` (`01M8XVJPCC`); `vibem pause ls` (`01M8V8CET5`), it is `pause-point`; `vibem revert` (`01M93DTTZW`), it is `history revert`; `vibem memory show`/`memory ls` (`01M8SWJ3BE`, `01M8M37DJ4`, `01M8RJ8PST`); `vibem config history` (`01M8SWJ3BE`); `vibem provider ls` (`01M8KWAS7Y`); `vibem run transcript` (`01M8M37DJ4`, global first pass), it is `run log`; `vibem doctor last` (`01M8MZHY7C`) |
| **G3. Guessed options.** | `task ls --search` ×5 (`01M8YA78SY`, `01M8V3G7P6`, `01M8QCA0CT`, `01M8MP4ACF`), it is `-q/--query`; `task ls --status ready,backlog` (global first pass; `01M8SH2PGE`, `01M8M37DJ4` "invalid request query"), multi-status works only through `--filter status=a,b`; `task add --status ready` ×2 (`01M93DTTZW`, `01M8XVJPCC`); `task ls --parent`, `--kind`, `--source` (`01M8SWJ3BE`); `task reject --note` (`01M8XVJPCC`); `inbox resolve -m` (`01M8MP4ACF`); `inbox answer <id> done` "unknown option done" (`01M8V8CET5`); `config get --sources` (`01M8MP4ACF`) |
| **G4. No field selection on `show`/`get`.** `--fields` exists on lists only (`packages/cli/src/context.ts:161-222`); there is no raw single value. The agents also had to guess the JSON shape (`d.get('task', d)`). | 185 commands parse `--json`. Sources: `task show` 79 (fields `description` 21, `status` 15, `key`, `milestone_id`, `handoff`, …), `task ls` 39, `config get` 13, `run show` 11, `lane show` 8, `milestone ls` 6. E.g. `01M93DTTZW vibem task show VM-785 --json \| python3 -c "…print({k:t.get(k) for k in ['status','run_id',…]})"`, `01M9236VPG vibem config get prompt_builder.test.extra --json \| python3 -I -c '…["data"]["prompt_builder"]["test"]["extra"]'`, global `vibem provision join-token <id> --json > f.json; python3 -I -c 'import json…'` |
| **G5. No wait.** Nothing waits for a run to end, a node to join, a provision step, an artifact or a job outside `--wait` on a few job commands (`packages/cli/src/commands/ops.ts:53-105`). | `01M8MZHY7C until s=$(vibem run show 01M8NQ4N… \| sed -n 2p); ! echo "$s" \| grep -q 'running…'; do sleep 30; done`; `01M8QCA0CT timeout 100 bash -c 'until vibem run show … do sleep 5; done'`; `01M8SWJ3BE for i in $(seq 1 18); do … vibem run ls \| grep …; sleep 10; done`; `01M8SWJ3BE for i in $(seq 1 24); do vibem artifact ls --task VM-350 \| grep …; sleep 10; done`; `01M8XVJPCC sleep 45; vibem run ls`; global `for i in $(seq 1 30); do vibem node ls \| grep -qi steamdeck && break; sleep 5; done`, `sleep 45; vibem provision exec …` |
| **G6. `run start` has no `--lane`** (the API takes `lane`); `next` has no `--lane`. | `01M8V8CET5 curl -s -X POST … "$VIBEM_API/api/v1/projects/vibe-machine/runs" -d '{"mode":"dev","lane":"C"}'` (4×, also lanes B, D); `01M8SWJ3BE vibem run start --mode dev --lane B` "Unknown option" |
| **G7. `lane set --task` replaces the list** and refuses done tasks, so controllers rebuild the list in shell. | `01M8WHAB3E args=""; for k in VM-1 VM-5 …; do args="$args --task $k"; done; vibem lane set B $args` → "task VM-189 is already done"; `01M8V8CET5 args=$(vibem lane show B --json \| node -e '…l.task_ids.map(i=>"--task "+i)…')`; shell functions `add()`/`set_lane()` in `01M8ZVQP34`, `01M8WHAB3E`; 36 `lane set` calls in total |
| **G8. No transcript analysis.** `run log` has no filter, tail, tool or error view (`packages/cli/src/commands/runs.ts:923-963`); normalised tool events carry no result or `is_error` (`packages/agent-adapters/src/claude.ts:170-172`). | 96 `run log` calls, 48 piped to `grep` and 24 to `tail`; `01M8MZHY7C cat /tmp/claude-1001/…/tasks/b0pjacrmp.output`; global `python3 -I` over a dumped `/tmp/r2.jsonl`; this task needed a separate script |
| **G9. Appending to a task description** needs read-modify-write through JSON. | `01M93DTTZW d=$(vibem task show VM-787 --json \| python3 …['description']); vibem task set VM-787 -d "$d Second occurrence …"`, also `01M8KWAS7Y`, `01M8QCA0CT` |
| **G10. Secret-safe join-token handover.** The token is only inside `script`, printed in clear and in `--json` (`packages/cli/src/commands/provisions.ts:98-115`). | global `01M8SECQ…`, `01M8SF7H…`: `--json > f.json; python3` "to keep the token out of the transcript" |

### 3.2 Missing or hidden MCP tools

| gap | evidence |
|---|---|
| **M1. Global controller allowlist lacks `repos`, `jobs`, `mcp`, `skills`, `artifacts`, `history`, …** (P1) | `vibem repo …`, `vibem job …`, `vibem history task …` (7), `vibem artifact …` used via the CLI only |
| **M2. Stdio `vibem-mcp` hides the owner-only tools that `allow_all` and danger mode open** (P2) | — (code) |
| **M3. Tools are deferred and the server instructions are generic** | 30 ToolSearch per 92 MCP calls; 14 of 26 runs never called MCP |

### 3.3 Missing skill or unclear prompt/docs

| gap | evidence |
|---|---|
| **D1. No command reference in the controller prompt or skills.** Real names are not stated: `run scheduler`, `pause-point`, `history revert`, multi-status `--filter status=a,b`, `inbox answer <id> <option> -m`, `-q` for search. | G2/G3 rows |
| **D2. No rule against `curl` to the API, parsing `--json` with python, or `sleep` loops** (once G4 and G5 exist) | 22 curl, 202 JSON parses, 17 sleeps |
| **D3. Chat has no harness prompt and no skills** (P3) | `01M8QCB6NZ` (chat): `sleep 240; cat /tmp/claude-1001/*/*/tasks/….output` |
| **D4. Provisioning via `vibem provision exec '<long script>'`** (Docker install, `daemon.json`, `vibem-node`, volume inspection). The `node-provision` skill exists (`packages/master/src/skills/builtin.ts:452`), but the steps are free-form shell. | confirmed by the global scan, see G11 and G12 in §3.4 |

### 3.4 Added by the all-project scan (VM-855)

| gap | evidence | where |
|---|---|---|
| **G11. Three calls per provisioning step.** Every plan step is `provision step $S sN running && provision exec $S --step sN '<script>' && provision step $S sN done --note '…'`; a wrong order gives `conflict: step s7 is done` / `the plan is not approved yet`. 93 of 204 global Bash calls are `provision exec`/`step`. | chats `01M8PPT1R5`, `01M8SECQ3S`, `01M8SF7H23`, `01M8SF45X1` | VM-867 |
| **G12. The join script passes through the agent's shell.** `provision join-token $S --json > j.json; python3 -I -c '…write(d["script"])' j.json s.sh; provision exec $S --step s7 "$(cat s.sh)" \| sed -E 's/[A-Za-z0-9_-]{32,}/***/g'` | `01M8SECQ3S`, `01M8SF7H23`, `01M8PPT1R5` | VM-808 (`--out`), VM-867 (master-run join step) |
| **G13. The server's hint names an option the CLI lacks.** A done step answers "report it failed with a note (`vibem provision step <id> <s> failed -m "<why>"`)", but `provision step` has only `--note`. | code, `provision-sessions.ts:712` | fixed in VM-855 |
| **G14. The global controller cannot link an artifact to another project's task.** `vibem artifact add --task VM-801 -p vibe-machine` → "task not found in the run's project": artifacts belong to the run's project, the internal `global-controller` one. `vibem task attach -p` works. | owner answer on inbox `01M94TWDTPYCMFQ0X00ZZ7NPHM` | VM-866 |
| **G15. Process and memory diagnosis through `/proc` loops over `node exec`.** RSS of node processes, cgroup `memory.current`, `NODE_OPTIONS` from `/proc/<pid>/environ`, sampled four times in a shell loop. | `01M8Z2E33C` `for n in master steamdeck; do vibem node exec $n -- sh -c 'for p in /proc/[0-9]*; do … VmRSS …'` | VM-802 ("master logs and process stats"), VM-684 (metrics history) |
| **G16. Guessed commands of the global controller.** `vibem node history` (the API and MCP have `getNodeHistory`, the CLI has no command), `node show`/`node get` without an argument, `vibem repo`, `vibem project`, `vibem node list`, `vibem registry --help`, `vibem run transcript --help`. | `01M94SP0BY`, `01M8Z2E33C`, `01M8YS7EJ0`, `01M8SECQ3S` | VM-807 (group help, aliases); `node history` is an API op without a CLI command, for VM-807/VM-812 |
| **G17. Cross-project loops and scripted planning.** `for p in <6 projects>; do vibem inbox ls -p $p --all --json > /tmp/inbox-$p.json; done; python3 …` although `inbox ls` without `-p` already lists every project; a planning pass generated tasks from a python file calling `subprocess.run(['vibem', …])` per task although `vibem task bulk` takes a JSON op list. | `01M94SP0BY` | VM-814 (command reference: all-project defaults, `task bulk`) |
| **G18. Transcripts dumped to `/tmp` and parsed with python** (the same gap as G8, also for this task's scan). | `01M94SP0BY` `for r in $(vibem run ls -p global-controller --all \| awk '{print $1}'); do vibem run log $r --raw > $r.log; done; python3 -I -`; `01M8Z2E33C` `/tmp/r134.jsonl`, `/tmp/r2.jsonl` | VM-811 |

Not gaps: `project new --git-provider` refused for controllers ("only the owner picks the git provider", by design);
`node image` refused to a chat's run token (P3/VM-813); the node-volume ownership fixes the chats did by hand
(`chown -R vibem:vibem` on `vibem-node-data`, runs from before 2026-12-01) are done by the join script since VM-293.

## 4. Options for the primary controller interface

| option | what | cost / risk | fit with DECISIONS |
|---|---|---|---|
| **A. MCP primary** | Make the `vibem` tools load upfront (`alwaysLoad: true` in the rendered `--mcp-config`, [docs](https://code.claude.com/docs/en/mcp) "Exempt a server from deferral"); complete the allowlists (M1, M2); add wait and field options to the tools; rewrite the prompts and skills MCP-first. | ≈ 12–16k context tokens per session upfront (SPEC §13.1 estimates); parity work on every new CLI flag; quoting-free writes. The evidence shows controllers prefer the CLI even where MCP exists. | Literal decision 28 / SPEC §1.1 principle 2 ("controllers use the built-in MCP") |
| **B. CLI primary, MCP optional** | Prompts and skills name CLI commands only; MCP stays enabled for external clients (Claude Desktop, SPEC §13.1). | Cheapest context; one surface to document. Long text bodies need `-d @file` or `-d -` (already supported) instead of shell quoting. | Amends decision 28 (owner) |
| **C. CLI primary for reading and operating; MCP for structured writes** | The prompt says: use `vibem` for reads, lists, waits and operations; use the MCP task, memory and inbox write tools for long markdown bodies (what controllers already do: `create_task` 28, `update_task` 14). `vibem` server instructions name exactly those tools, so tool search finds them. | Matches observed behaviour; small prompt change; no upfront context. Two surfaces stay, with a clear split. | Refines decision 28 (owner) like decision 28 refined principle 2 |

## 5. Recommendation

**Option C: CLI primary, MCP for structured writes.** The data shows controllers use the CLI for 93% of their
calls and turn to MCP when it actually helps, for long markdown in `create_task` and `update_task`. Option A would
pay context and parity costs to fight that preference. Option B would throw away the one place where MCP is better.
The workarounds also go away more cheaply on the CLI side: field selection (G4), waits (G5), aliases and group help
(G1–G3) remove most of the python, `node -e`, loops and retries.

Decision 28 is the owner's, so the choice is filed as an inbox question with option C as the default. The project
memory is written after the answer.

## 6. Phased plan

Each phase ships on its own. Tasks are filed as backlog (M5, labels `cli`/`controllers`/…) with this proposal's evidence. G9 (appending to a task description) is left to VM-808 or a later task; G9 alone is 3 occurrences.

1. **CLI discoverability (G1–G3, D1 part), VM-807:**
   - group help with exit 0 for `vibem <group>`, `vibem <group> --help` and `vibem help <group>`;
   - `list`→`ls` and `get`→`show` verb aliases;
   - did-you-mean for unknown commands, subcommands and options (edit distance ≤ 2, plus a small alias table:
     `scheduler`→`run scheduler`, `nodes`→`node`, `pause`→`pause-point`, `revert`→`history revert`,
     `run transcript`→`run log`, `health`→`status`);
   - `task ls --search` as an alias of `-q`;
   - multi-value `--status a,b` on `task ls`/`job ls`, mapped to the existing `filter[status][eq]=a,b`.
2. **Field selection on `show`/`get` (G4, G10), VM-808:**
   - `--fields a,b` on every show command, and `--field <name>` printing one raw value (no JSON, no quotes) for
     `task/run/lane/node/inbox/memory show` and `config get <path>`;
   - document the `--json` shapes;
   - `provision join-token --out <file>` (mode 0600), so the token never reaches the transcript.
3. **Waits (G5), VM-809:**
   - `vibem run wait <id> [--until ended|running] [--timeout s]`;
   - `vibem node wait <name> [--status online] [--timeout s]`;
   - `vibem provision wait <id> [--state …|--step n]`;
   - `vibem job wait <id>` (alias of the existing follow);
   - `vibem artifact wait --task <KEY> --name <glob>`;
   - matching MCP tools or `wait: true` bodies.
4. **Lane ergonomics (G6, G7), VM-810:** `run start --lane <lane>` and `next --lane`; `lane set --add-task/--remove-task`
   (done tasks skipped with a note instead of failing the call).
5. **Transcript view (G8), VM-811:**
   - `vibem run log <id> --tools | --errors | --grep <re> | --tail <n>`, using raw lines for tool results;
   - `vibem run scan [--mode controller,chat] [--project …]`, the report of this proposal's script as a command (or
     `GET /runs/:id/transcript/stats`).
6. **MCP parity (M1–M3, P1, P2), VM-812:**
   - add `repos`, `jobs`, `mcp`, `skills`, `artifacts`, `history` to `vibem_mcp.tools.global_controller`, or drop
     "MCP catalog, skills" from its prompt;
   - make stdio `vibem-mcp` list the tools opened by `allow_all` and danger mode, as HTTP does;
   - write server instructions that say when to search for the tools (structured writes).
7. **Chat session fixes (P3, D3), VM-813:** a built-in `chat` harness (free work in the project, not "pick the next task");
   the default chat MCP allowlist limited to what a run token may call; `callerOf('chat')` → `run` in the cost
   estimate.
8. **Prompt and skill text (D1, D2, option C), VM-814 (after VM-808 and VM-809):**
   - controller and global harnesses: CLI primary, MCP task, memory and inbox writes for long bodies;
   - a short command reference of the real names;
   - "no `curl` to the API, no JSON parsing in python/node: `--field`, no sleep loops: `wait`" once phases 2–3
     have shipped;
   - fix the `parallel.*` wording (P5).
9. **Provisioning ergonomics (D4, G11, G12), VM-867 (backlog):** `provision exec --step` that marks the step running and
   done/failed by exit code, and a master-run join step that keeps the token out of the agent's shell.
10. **Project controller read access to nodes (P4), VM-815 (owner review):** read-only `nodes` reads (`node ls/show/logs`, `image ls`) for
    project controllers, if the owner agrees (§7).

## 6a. Acceptance status (2026-12-06 09:55Z, research run `01M95C7QBJ9KYSTV8TBC97BJEE`, main at `2b01296e`)

Attempt 1 was rejected because two of the minimum fixes are product code that a research run may not write. They
belong to other tasks, so VM-801 was made to depend on VM-809 (waits) and VM-814 (prompts and skills). VM-809 is done
and merged. VM-814 is in review (its commit `d1fadd5a` is not on main yet). Every item below was checked again on main
`2b01296e` in this run.

| Acceptance item | Delivered by | State, how it was checked |
| --- | --- | --- |
| Repeatable scan with tool-call stats, non-vibem commands, CLI errors | `docs/research/vm-801/controller-scan.mjs`; `vibem run scan` (VM-811, `99d8c4a1`) | done: `node --test docs/research/vm-801/controller-scan.test.mjs` 7/7, `packages/cli/test/run-scan.e2e.test.ts` green |
| Gap report with run id and command per workaround | §3 of this proposal, plus §2.2a/§3.4 from the all-project scan | done |
| Did-you-mean, aliases, group help | VM-807 (`72f8b6a1`), VM-854 | done on main: `packages/cli/src/resolve.test.ts` covers `run transcript`→`run log`, `node list`→`node ls`, `scheduler status`→`run scheduler`, `task ls --search`→`-q`, typo suggestions, `vibem <group> --help`; `repo`, `node show` and `registry` now exist (`packages/cli/src/commands/admin.ts:597`, `nodes.ts`, `nodes.ts:1031`) |
| Field selection on show commands | VM-808 (merge `f4448653`) | done on main: `packages/cli/test/show-fields.e2e.test.ts` green. Not deployed yet: the run's `vibem task show --field` still answers "Unknown option" |
| Wait option for node join, job and provision step | VM-809 (merge `fceb8b05`) | done on main: `run|node|provision|job|artifact wait` (`packages/cli/src/commands/waits.ts:41-105`), `packages/cli/test/waits.e2e.test.ts` green |
| Larger gaps filed | VM-807..VM-815, VM-854, VM-867 | filed; all done except VM-814 (review) and VM-815 (ready, project-controller node/image/account reads, open question 4) |
| Permissions table, owner-only calls refused | §2.4 and `docs/research/vm-801/permissions-probe.test.ts` | done: `pnpm vitest run --config docs/research/vm-801/vitest.config.mts` 9/9 on main |
| Primary-interface decision in memory | memory `01M94VZGDTPK26JHMSCXHJ95B4` (option C, CLI primary) | done |
| Controller prompt and skills match the decision | VM-812 (`9066e9dc`), VM-854, VM-813 (`2231eefc`) on main; VM-814 (`d1fadd5a`, review) | mostly on main: the global harness says the CLI does everything, MCP is "the small set for long structured writes", and `run wait`/`node wait` replace sleep loops (`packages/master/src/runs/global-controller.ts:23-29`); the chat harness teaches `run|job|artifact wait` (`packages/master/src/prompts/harness.ts:70`). VM-814 adds the command reference of guessed names, "no curl, no JSON parsing (`--field`)", and the `parallel.*` fix |

How the reviewer verifies VM-801: after VM-814 is merged, `grep -n "Commands\|curl\|--field" packages/master/src/runs/global-controller.ts packages/master/src/prompts/harness.ts`
shows the command reference and the rule. Run `pnpm vitest run packages/master/src/prompts` too. Nothing in this research needs to change.

Seen in this run, already covered: this research run could not `git fetch`. The session credential helper had an empty
repo list and `VIBEM_GIT_TOKEN` was unset. VM-804 (git fetch for every run type) covers that.

## 7. Open questions (owner)

1. **Primary interface.** Answered: option C, CLI primary (inbox `01M94V2S5JG9W01Y82JMZ6ZK8R`, memory
   `01M94VZGDTPK26JHMSCXHJ95B4`).
2. **Global scan.** Answered (inbox `01M94TWDTPYCMFQ0X00ZZ7NPHM`): the global controller ran it; results in §2.2a
   and §3.4 (VM-855).
3. **Research-run transcript read access.** Should research runs get read-only transcript access to their project
   (`getRunTranscript` with `R` for research mode only), so a scan like this one runs without a controller?
4. **P4.** Should project controllers get read-only node, image and account reads? Decision 61 kept `nodes` for the
   global controller.
5. **Leaked-token check.** Should there be a supported "is this token live/revoked" check for controllers that never
   returns the value, instead of a controller testing a found token with `curl`?

## 8. Sources

- Claude Code docs, "Connect Claude Code to tools via MCP": sections "Scale with MCP tool search", "Configure tool
  search", "Exempt a server from deferral", "Tool search for MCP server authors". https://code.claude.com/docs/en/mcp
  (read 2026-12-06).
- Scan report of the vibe-machine controller and chat runs: VM-801 artifacts `01M94TBNPMKRNGRQX03DV4WDAE` (md) and
  `01M94TBNVGDFD4NA47MDX48PC8` (json), produced by `controller-scan.mjs` artifact `01M94T6EZHDSYKY4DXZXQRSATV` in the
  project controller session `01M94TA9` (2026-12-06 04:38Z).
- First-pass evidence for the global controller: the VM-801 task description (controller:global, 2026-12-06).
- Repository at `4250c6c4` plus this run's commits; every path is cited inline.
- `docs/DECISIONS.md` decisions 28 and 61; `docs/SPEC.md` §1.1 and §13.1.
