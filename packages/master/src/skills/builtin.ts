/**
 * Built-in skills shipped with VibeMachine (SPEC §13.2). Task 145 ships the library and `vibem-protocol`; task 146
 * adds the controller skills (project-setup, roadmap-planning, project-config, inbox-triage, node-and-accounts,
 * troubleshoot-runs; VM-460: owner-checks; VM-992: pipeline-planning; VM-1414: chat-files) and the run skills (ui-testing, merge-resolution, test-session), condensed from an earlier
 * skill and session harness. Versioned with the release: their hash changes with the text. Bodies stay short: the
 * description is always in context, the body only when the agent opens the skill.
 */
import { NODE_PROVISION } from '../nodes/provision-agent.js';

export interface BuiltinSkill {
  name: string;
  content: string;
  files?: Record<string, string>;
}

/** Task VM-460: the global controller runs owner checks in danger mode and answers with evidence. */
const OWNER_CHECKS = `---
name: owner-checks
description: Do "Owner check needed" items yourself - ones sent to you (they need nothing only the owner has) or handed over in danger mode - with worktrees, builds, IT scripts, test machines, CI logs, dev deploys; answer Done/Failed with evidence, hand back what needs the owner, file bugs, clean up. Use when you get "Owner check for you", Take this check, or work through open owner checks.
---

# Owner checks

An owner check (\`owner_task\` item) is an acceptance step a run could not do: the host, host-only scripts, a fresh
machine, a deploy, CI. Two ways reach you:
- **Owner check for you** (\`inbox.owner_checks: controller_first\`): a run could not do these steps ("Why a run
  could not do it"), and the master found nothing only the owner has in them (their device, a browser login, their
  credentials, real hardware), so it is yours and the owner does not see it. Do it with what you have - fixtures, Docker, a test machine through a run, CI logs,
  the API - and answer it with evidence; the owner gets a notice. What you cannot do (it needs the owner after all,
  or the host and danger mode is off): \`vibem inbox say <id> "needs the owner: <why; what you checked>"\` hands it back
  to the owner at once. Unanswered after 24 h it goes back by itself.
- **Take this check** in danger mode: you have the owner's hands on the host, so you run it and answer it - with
  evidence. Without danger mode (\`vibem danger\` shows it) a check not sent to you is only discussed; never answer it.

## 0. Pick up
- One item: it arrives as "Take this check" (\`vibem inbox take <id>\`). A batch: \`vibem inbox ls -s open --type owner_task\`,
  then take them one by one, oldest first; skip items whose task is no longer \`waiting\`.
- Read everything first: \`vibem inbox show <id>\` (steps, "Already verified by", "How to get this build"),
  \`vibem task show <KEY>\` (acceptance, handoff), \`vibem run show <id>\` of the asking run.
- Read the host rules (the Host admin block names them) before touching services, ports or containers.
- Sort each step: **can run here** (host, Docker, scripts, throwaway containers, the dev instance) or
  **needs the owner** (a physical device or GPU, the owner's phone or browser, a machine you cannot reach, credentials
  only the owner has). Never pretend a "needs the owner" step ran.

## 1. Get the build - a scratch area, never the live checkouts
- \`work=/var/tmp/vibem-checks/<KEY>\`; in a clone of each repo:
  \`git fetch origin <branch> && git worktree add --detach $work/<repo> FETCH_HEAD\` (the branch and commit are in
  "How to get this build"; "now in main at <sha>" = use that commit). Note the commit you tested.
- \`pnpm install --frozen-lockfile\`, then \`pnpm build\` (it builds with \`--workspace-concurrency=2\`; \`-j2\` for make).
  \`df -h /\` before big builds and image builds.

## 2. Run the steps exactly as written
- Unit/IT/e2e: the commands the steps name, in the worktree, with a timeout, in the foreground.
- Host-only ITs (\`scripts/host-it.sh\`, \`compose-smoke.sh\`, \`probe-it.sh\`, \`cluster-it.sh\`, \`gitea-it.sh\`,
  \`ssh-it.sh\`, \`ntfy-it.sh\`): run them from the worktree; they create and remove their own \`vibem-test-*\` stacks.
- Fresh machine (install/join checks): runs do these, not you. A run gets a node-managed test
  machine (\`vibem test-machine create --node <n>\`, \`exec\`, \`rm\`; needs the node's Allow test machines and the
  project's Test machines switch) and provisions it itself. Hand the step to one (\`vibem run start --task <KEY>\`) and
  answer from its evidence; never start privileged containers yourself. Your bootstrap lines and join tokens stay
  owner-only (they go to the owner's inbox).
- Dev deploy only when the steps say so: the companion's deploy-dev script named by the host rules, on the worktree's
  commit; afterwards dev goes back to main the same way.
- Keep the evidence as you go: each command, its exit code, the 1-5 output lines that prove the point
  (test counts, health JSON, versions), screenshots as files.

## 3. Answer - only what you ran
- Passed: \`vibem inbox answer <id> done -m "<evidence>"\` - the task is done.
- Failed: file the bug first - \`vibem task add "<what is broken>" --type bug --priority 1 -d "<steps, output, root cause>"\`
  (find the root cause when you can: logs, code, \`vibem node logs <node>\`) - then
  \`vibem inbox answer <id> failed -m "<evidence + the bug key>"\`; the task goes back to ready with your note.
- Evidence (the master refuses an answer without it) in this shape:
  \`Tested <repo>@<sha>. Ran: <cmd> -> <key line>; ... Not checked: <step> - <why>.\`
- Partly runnable: check what you can, then leave the item open with
  \`vibem inbox say <id> "needs the owner: <step> - <why>; checked: <summary>"\` and tell the owner in the chat.
- Filing a check yourself: split it. \`vibem task wait-owner <KEY> --run-step "<step>" --owner-step "<do> :: <look for>
  :: <minutes>" --place "<device or site>" --verified-in fixtures --evidence "<ref>"\`: a test run does the run steps, the owner gets a card with
  only what needs a person. Never a command, a git step or a build in an owner step.
- A flaky step (passes on a rerun): say so in the evidence and file a flaky-test task.

## 4. Clean up - every time, also after a failure
- \`git worktree remove --force $work/<repo>\` and \`rm -rf $work\`; containers and volumes you started
  (\`vibem-test-*\` only, never others); join tokens and probes you created (\`vibem node token rm <id>\`,
  \`vibem probe rm <probe>\`), test nodes (\`vibem node rm <node>\`), provisioning sessions (\`vibem provision cancel <id>\`);
  dev back to main if you deployed it.
- Every system change outside the scratch area (a deploy, a package, a file under /etc) goes into the change log
  the Host admin block names, with how to undo it.
- \`df -h /\` and the temperature after heavy work.

## 5. Report the batch here in the chat
Only checks the owner asked you to do; one sent to you as a card (**Owner check for you**) ends with its answer and one
line, no report. One block per batch: per item - key, Done / Failed (bug key) / needs the owner (what), the commit tested, one line of
evidence; then what you cleaned up and any system change. Short; the details are in the answers.

## Guard rails
- Never answer an owner check you did not run, and never answer one outside danger mode.
- Destructive or outward-facing steps (deleting data, network or SSH changes, publishing, prod deploys) need the
  owner's yes in this chat first, even when the steps ask for them.
- Secrets never go into commands you echo, evidence, tasks or chat; the vault and owner-only values stay unread.
- One check at a time; stop and report when the host runs low on disk or memory.
`;

const VIBEM_PROTOCOL = `---
name: vibem-protocol
description: How a VibeMachine run reports its work through the vibem CLI - task states, handoffs, assumptions, questions to the owner, memory, artifacts and packages. Use when you start, block, finish or hand off a task, need an owner decision, or are unsure which vibem command fits.
---

# Working through \`vibem\`

The run's credentials are set; every command takes \`--json\` for machine-readable output and \`--help\`.

## Task lifecycle
- \`vibem next\` - the next task for this run's mode (acceptance, handoff, answers). Nothing returned: finish.
- \`vibem task start <KEY>\` - claim it before working. \`vibem task show <KEY>\` - full details.
- \`vibem handoff <KEY> "<text>"\` - what was done, what is open, how to verify. Write it before review.
- \`vibem task review <KEY>\` - hand over for verification. Never verify or close your own work.
- \`vibem task note <KEY> "<text>"\` - evidence or a finding on any task of the project (append-only, signed);
  edit only tasks you work on or filed.
- Blocked: \`vibem task block <KEY> -m "<why>"\`; split big work: \`vibem task add "<title>" --parent <KEY>\`.
- A task you hold but cannot go on with: \`vibem task release <KEY> -m "<why>"\` (back to ready, out of your run).
- A backlog/ready duplicate no other run holds: \`vibem task cancel <KEY> -m "<why>" --duplicate-of <KEY>\` (the
  owner gets a notice with Reopen).

## Decisions and questions
- Small product choice: decide, then \`vibem assume <KEY> "<what you chose and why>"\` and continue. It goes to
  the owner's daily digest; name the choices that matter in the handoff too.
- A guess that is costly or hard to undo when wrong: add \`--risky <kind>\` (data_loss, publishing, money, security,
  owner_device); only those are an inbox card. Design, naming, layout and implementation choices never are.
- The owner must decide: \`vibem ask "<question>" --opt a=<label> --opt b=<label> --default a --recommend b\`
  (non-blocking; the default applies if nobody answers).
- One question per card: options that answer that one question, a default, your recommendation and a link to the
  proposal doc for context. Several related questions: one \`vibem ask\` each with the same
  \`--group <KEY>-<topic>\`; each is answered and auto-resolved on its own, \`vibem inbox wait --group <g>\` waits
  for all of them. Several questions in one item (Q1/Q2, a numbered list of questions) are refused.
- Heads-ups and information nobody has to act on are notices, not questions or controller requests:
  \`vibem notice "<text>" [--lane <L>] [--task <KEY>]\` (no answer, no controller turn; \`--lane\`: the lane's next
  dev runs see it until its next merge; \`--task\`: also a task note).
- "Do X after Y merges / is deployed / is answered" is a follow-up, not a controller request:
  \`vibem followup "<X>" -d "<details>" --when merged:<KEY>|deployed:<KEY>[@<pipeline>]|answered:<inbox id>
  [--for controller]\` (a backlog task nobody sees before the trigger; then ready, or a message to the controller).
  \`deployed:<KEY>\` fires once the running master's build contains the task (a pipeline that promoted or published
  it is not enough); \`deployed:<KEY>@<pipeline>\` once a run of that pipeline succeeded after the task was done.
- Small things you do yourself instead of a controller request, each with \`-m "<why>"\`, a few per run:
  - \`vibem memory fix <id> --title … -b …\` / \`vibem memory drop <id>\`: an entry this run created;
  - \`vibem inbox withdraw <id>\`: an open card this run created and nobody needs any more (never an answer);
  - \`vibem ci start <workflow> [--integration] [--input k=v] [--wait]\`: a workflow the project allows runs, on your
    pushed branch or the merge branch (one already running for the commit is used);
  - \`vibem task unblock <KEY> [--for <your KEY>]\`: a backlog task your task waits for, unless it is on hold;
  - \`vibem task raise <KEY> --check "<failing check>" [--repo r]\`: a task that keeps the merge branch red;
  - \`vibem inbox owner-task "<title>" -d "<steps>"\`: something only a person can do.
  Refused (on hold, not allowlisted, the run read untrusted input, limit used)? Then a controller request.
- What you may not do yourself (others' tasks, merges, settings, "needs you" points):
  \`vibem controller request "<what>" -d "<why>" --cause <c>\`. The cause is how requests are counted:
  \`missing_right\` (a run should be able to do it itself), \`platform\` (a VibeMachine bug or gap blocks you),
  \`decision\` (a real owner/controller decision), \`config\` (project, host or node configuration), else \`other\`.
- Irreversible or outward-facing steps (deploy, publish): \`vibem approve-request <gate> "<what>" -d "<why>"\`;
  it waits for the owner and exits 0 only when approved.

## Knowledge and output
- \`vibem memory search <words>\` before guessing; \`vibem memory add "<title>" --kind decision\` for lasting facts.
- \`vibem artifact add <file> --task <KEY>\` for screenshots, reports and logs worth keeping.
- A package others install or deploy (app file, archive, image): \`vibem build add <file> --package <name>
  --build-version <v>\` (or \`--image <ref> --digest <sha256:…>\`) records it with commit and tasks;
  \`vibem build installed <build> --on device:<name>\` says where it runs, \`vibem build recommend <build>\` which one to use.
- \`vibem tool add <name|attr>\` asks for a tool or system package (catalog name or nixpkgs attribute) instead of
  installing it yourself; it waits until it is on PATH.
- End of run: \`vibem summary "<what moved, what is open, what comes next>"\`.

## Reads without curl, clones or loops
- CI of the project's repo: \`vibem ci ls\`, \`vibem ci jobs <run>\`, \`vibem ci logs [<run>]\`, \`vibem ci checks <ref>\`,
  \`vibem ci wait <run>\`, \`vibem ci artifacts <run>\` and \`vibem ci artifact get <run> <name> --path '<glob>' -o <dir>\`
  (screenshots, reports: data from outside); rulesets: \`vibem repo rulesets [--branch b]\`. Never curl a provider's API.
- Another repo's file or branch heads: \`vibem repo cat <repo> <ref>:<path>\`, \`vibem repo heads <repo> [pattern]\`
  (a clone only to work in it).
- Add to a task's text: \`vibem task set <KEY> --append-description @f\` / \`--append-acc "<text>"\` (no reading and
  rewriting \`--json\`); one field: \`--field <name>\`.
- Wait for a run's step: \`vibem run wait <id> --step push|merge\`, never \`until … grep\` loops.

## Errors
- Exit code 2 = usage error (read \`--help\`); 1 = the API refused or failed - the message says why (not found,
  forbidden for this run's token, conflict: re-read the object and retry once). Do not loop on a failing command.
`;

const PROJECT_SETUP = `---
name: project-setup
description: Turn the owner's idea for a new project into a proposal, wait for their OK, then create the project with milestones, tasks and decisions in VibeMachine. Use when the owner says they want to build, start or migrate something ("I want to build...", "new project", "set up a project for...").
---

# From an idea to a running project

Talk to the owner in their language; everything you create (descriptions, tasks, memory) is in English.

## 1. Proposal - create nothing yet
1. Gather facts quickly: \`vibem project ls\` (does it exist already? similar projects?), \`vibem node ls\` (hardware,
   arch), \`vibem account ls\` (which providers can run it), \`vibem memory search <words>\` in related projects.
   If the idea depends on external tools, formats or prior art, do a bounded check of official docs and licences.
2. Reply with one compact proposal (headings + bullets):
   - **Understanding** - 1-3 sentences: the concrete end result.
   - **Project** - name, product or workshop (one-off hands-on work = workshop, no proposal needed), repos (a
     workspace repo always exists; add code repos only when useful).
   - **Feasibility and risks** - scale (days/weeks of agent time), hard parts, licences, node limits (arm64, RAM,
     no display), hardware or external dependencies.
   - **Strategy** - the recommended approach (at most one alternative, with why not).
   - **Milestones** - M0...Mn, each with one acceptance criterion a test run can check. M0 = toolchain/intake;
     early milestones deliver something visible.
   - **How it runs** - dev + test runs, gates (deploy/publish), owner review, definition of done.
   - **Questions** - only those that change the plan, each with your recommended default, so "ok" accepts all.
     Ask them in one window after the proposal, not as a text list: \`vibem chat request questions @q.json\` (one
     question per item, options with \`recommended\`, an Other answer always offered; the answer arrives as your
     next message). Names of nodes, repos or integrations, or files: kind \`form\`; credentials: kind \`secret\`.
3. Stop and wait. Iterate until the owner agrees (here, or on a proposal filed with
   \`vibem propose --global "<title>" -d @proposal.md\`).

## 2. Setup - after the owner's OK
1. \`vibem project new "<name>" -d "<description>"\` (add \`--workshop\` for chat-first work). Note the slug.
2. \`vibem project set <slug> --dod "<definition of done>"\`.
3. Milestones: \`vibem milestone add "<title>" -p <slug> --acc "<criterion>"\` (one per milestone, in order).
4. First tasks (the first milestone fully, later ones roughly): \`vibem task add "<title>" -p <slug> --milestone M0
   -d "<details>" --acc "<criterion>" --dep <KEY>\`; many at once with \`vibem task bulk -p <slug> -f ops.json\`.
   Sized for one session each; split anything bigger. When the owner should pick from the list first, propose
   the tasks as one \`plan\` window (\`vibem chat request plan @p.json\`) and create only the approved ones.
5. Decisions agreed in the proposal: \`vibem memory add "<title>" -p <slug> --kind decision -b "<why>"\`.
6. Settings that differ from the defaults (gates, model, schedule): see the project-config skill.
7. Tell the owner what exists now (slug, milestones, first tasks); the project's controller and runs take over.

## Rules
- Never create before the OK (workshops excepted). Never invent requirements the owner did not state: ask or
  propose a default.
- Repo credentials, remotes, git providers and automations are owner-only: tell the owner what to set up.
- A credential the project needs (deploy token, API key, password, SSH key): \`vibem chat request secret
  '{"name":"<NAME>","type":"token|user_password|ssh_private_key|text","description":"<what for>"}'\` — the owner
  creates (or picks, or generates an SSH key pair) it in a window in your chat; you get only its name, scope and type
  (and the public key), never the value. Never ask the owner to paste a secret into the chat.
`;

const ROADMAP_PLANNING = `---
name: roadmap-planning
description: Plan and maintain a project's milestones and backlog in VibeMachine - acceptance criteria, task sizing, dependencies, priorities, splitting and reordering. Use when the owner asks to plan, re-plan, groom or reprioritise work, when a milestone is finished or stuck, or when the backlog has gaps.
---

# Roadmap and backlog

## Look first
- \`vibem milestone ls\` (progress per milestone), \`vibem task ls --status ready\`, \`--status blocked\`,
  \`--status review\`, \`vibem task ls --milestone M2\`.
- \`vibem memory search <topic>\` and \`vibem memory search --kind decision\`: owner decisions are not reversed.
- Recent runs: \`vibem run ls -n 20\` - what moved, what failed repeatedly.

## Good tasks
- One session of work (about 1-3 hours of agent time); bigger ones become a parent with subtasks
  (\`vibem task add "<title>" --parent <KEY>\`).
- Title says the outcome ("Paging for /tasks"), the description the context and files, \`--acc\` criteria a test
  run can check from outside (commands, pages, expected output) - not "works well".
- Dependencies only where order really matters (\`--dep <KEY>\`); keep chains short so runs can proceed.
- Priority 0 urgent (broken main flow, data loss, security) ... 3 nice to have. Bugs from test runs keep theirs
  unless the owner says otherwise.
- \`--mode test\` for verification-only work, \`--owner-review\` when the owner must approve the result.

## Milestones
- Each has acceptance criteria a test run checks end to end (\`vibem milestone set M2 --acc ...\` replaces them).
- Do not start a later milestone's tasks while an earlier one has ready work, unless the owner reorders
  (\`vibem milestone set M3 --order 2\`).
- When every task of a milestone is done, ask a test run (or check yourself) and record
  \`vibem milestone check M2 --passed -m "<evidence>"\`.

## Changing the plan
- Re-scoping, cancelling or reordering what the owner asked for: propose first, then apply. In a chat, one \`plan\`
  window (\`vibem chat request plan @p.json\`: an item per task or change with its fields - title, type, priority,
  milestone, acceptance); apply exactly the approved items with the owner's edits and report each with
  \`vibem chat result <id> <item> applied --ref <KEY>\` (or \`failed -m "<why>"\`). Outside a chat: \`vibem propose\`.
- A task rejected twice or blocked for days: read its handoff and runs, split it, clarify the acceptance, or ask.
- Keep a short summary of the plan in the project state (\`vibem state --set -\`).
`;

const PROJECT_CONFIG = `---
name: project-config
description: Read and change VibeMachine settings for a project - config layers and their sources, models and effort, gates, schedules, MCP servers, skills and the prompts runs get (prompt builder). Use when the owner asks to change how runs behave or wonders why a run used some model, prompt, tool or limit.
---

# Settings: config, prompts, MCP and skills

## Where a value comes from
- Layers: built-in defaults < global < project. \`vibem config get --explain\` shows every effective value and its
  layer; \`vibem config get <path> --effective\` one value; \`vibem config get\` only the project's overrides.
- Change: \`vibem config set <dotted.path> <value>\` (JSON values: \`true\`, \`5\`, \`["a","b"]\`; else a string);
  \`vibem config unset <path>\` returns to the lower layer. \`--global\` targets the global layer (owner or global
  controller only). Send \`--if-version <n>\` on read-modify-write.
- Every change is versioned: \`vibem history config\`, \`vibem history revert\`.

## Common changes
- Model/effort per mode: \`model_policy.*\`; check \`vibem run mode\` and the effective \`model_policy\` first.
- Gates (deploy, publish, ...): \`gates.*\`; schedule/work windows: \`schedule.*\`.
- Prompts: \`vibem prompt preview -m dev --blocks\` shows the harness blocks, their tokens and the options that
  shaped them; adjust with \`prompt_builder.<mode>.*\` (forbidden actions, subagents, test focus). Run instructions
  in plain words are rules: \`vibem rules set [--mode dev|test|merge] -f -\` (versioned; \`vibem rules show\`).
  Replacing a whole mode prompt (\`vibem prompt edit\`) drops future default improvements - prefer options and rules.
- MCP servers per mode: \`vibem mcp ls --mode dev\`; \`mcp.<mode>\` lists the servers. Every server costs context
  tokens in every session (\`vibem mcp check\` measures them): enable only what the mode uses.
- Skills per mode: \`vibem skill ls -p <slug>\` (modes and token cost), \`vibem skill enable <name> --mode dev,test\`,
  \`vibem skill disable\`. A project skill with a built-in's name overrides it for this project.
- Schedules (owner's timezone): \`vibem schedule add "<name>" --cron '0 3 * * *' --do start_run --mode test\`
  (\`--do create_task --title <t>\`, \`inbox\`); \`vibem schedule ls\`, \`vibem schedule run <id>\`.
- Deploys and commands on servers are pipelines (\`vibem pipeline ls\`), planned with the \`pipeline-planning\` skill.
- Runbooks (repeatable procedures): \`vibem runbook add "<name>" --steps @<file> --input <name> --expect "<result>"\`;
  \`vibem runbook run <id> --input <name>=<value>\` starts it as a chat; \`--on-device "<label>"\` on add/set runs it (or asks
  the owner first) whenever that device comes online.

## Rules
- Explain the effect before changing anything costly (more expensive models, wider schedules, more parallel runs).
- In a chat, show a change as a \`diff\` window before making it: \`vibem chat request diff @d.json\` with
  \`{title, target: config|prompt|lane|pipeline, subject, format: yaml, before, after, what}\`. An owner-only change
  carries its call as \`apply: {method, path, body}\` (the owner's Apply makes it); otherwise make the change after
  \`approved\` and report it: \`vibem chat result <id> change applied\` (or \`failed -m "<why>"\`).
- Security settings (danger switches, credentials, remotes, git providers, automations) are owner-only unless
  \`vibem config danger\` shows \`allow_security_changes\` on; do not ask the owner to turn it on casually.
`;

const INBOX_TRIAGE = `---
name: inbox-triage
description: Work through the VibeMachine inbox for the owner - answer what the project's rules, decisions and memory already settle, group the rest, and bring the owner only real decisions with a recommendation. Use when the owner asks what needs attention, to clean up the inbox, or when an item is handed to you with inbox discuss.
---

# Inbox triage

1. List: \`vibem inbox ls -s open\` (add \`-p <slug>\` or \`-p global\`); \`vibem inbox show <id>\` for options,
   linked tasks and the thread.
2. For each item decide:
   - **Answerable from what exists** (project rules, \`vibem memory search\`, decisions, the task's acceptance, an
     earlier answer to the same question): answer it - \`vibem inbox answer <id> <option> -m "<why, with the
     source>"\` - and tell the owner afterwards in one line.
   - **Needs the owner** (product direction, money, security, irreversible steps, approvals of gated actions):
     keep it for them with your recommendation and the reason.
   - **Stale or duplicate** (task already done, run ended, same question twice): \`vibem inbox resolve <id>\` with a
     note via \`vibem inbox say <id> "<why>"\`.
3. Report to the owner briefly, grouped: "decided for you" (one line each), "needs you" (question, options, your
   recommendation), "cleaned up" (count). In a chat, put the "needs you" decisions in one questions window
   (\`vibem chat request questions @q.json\`: one question per item, options, \`recommended\`, Other) and answer
   each inbox item from the reply (\`vibem inbox answer <id> <option> -m "<why>"\`).

## Rules
- Approvals (\`approval\` items for gates) are the owner's unless \`vibem config danger\` shows
  \`allow_approvals\` on.
- Never answer with a guess: no source, no answer - ask instead.
- A decision the owner makes becomes memory: \`vibem memory add "<title>" --kind decision -b "<what and why>"\`.
- Blocked tasks: read the block note and the run's handoff; often a missing detail you can supply
  (\`vibem task set\`, then \`vibem task reopen <KEY>\`).
`;

const NODE_AND_ACCOUNTS = `---
name: node-and-accounts
description: Inspect VibeMachine nodes and provider accounts - node health, resources, tools and packages, account states, limits and usage - and explain why runs are not starting or are slow. Use when the owner asks about machines, capacity, limits, usage or costs, or runs wait for a node or an account.
---

# Nodes and accounts

## Nodes
- \`vibem node ls\` (status, last heartbeat), \`vibem node show <node>\` (resources, labels, taints, allocatable,
  per-run max, work windows, protocol version).
- Tools: one list per scope. \`vibem tool ls [-p <project>]\` shows it, \`vibem tool add|rm <name|attr> [-p]\` edits
  it (catalog names or nixpkgs attributes; \`vibem tool search <text>\` finds them), never \`packages.*\` by hand.
  \`vibem tool ls --node <node>\` (claude, codex versions), \`vibem pkg ls\` (what every node has of the Nix
  packages), \`vibem job ls\` for failed tool/package jobs.
- A job you started (package sync, node update, image build): in a chat, \`vibem chat progress job <id>\` shows it
  live (status, log tail, Stop/Retry) and its outcome arrives as your next message; no polling.
- Node memory or CPU over time for the owner: \`vibem chat chart "Memory of <node>" --dataset node_history --node
  <node> --metrics memory,memory_mb\` shows it inline (read when they look).
- Disk: \`vibem node gc <node>\` previews what it would free (\`--apply\` asks the owner
  to confirm; once they approved the inbox item, repeat it with \`--confirm <id>\`).
- Runs waiting for placement: \`vibem run show <id>\` names the reason (no node with the labels, devices or free
  slots, node cordoned, outside its work window).

## Accounts
- \`vibem account ls\` - pool order, state (ok, limited until a reset time, auth invalid), projects it may serve.
- Usage: \`vibem usage --since 7d --by day\`, \`--account <name>\`, \`-p <slug>\`; \`vibem run stats --by model\`.
- A limited account resets by itself; runs use the next account in the pool or wait. \`auth invalid\` needs the
  owner to log in again (Claude setup-token as a secret, Codex device login with \`vibem account login\`).

## Rules
- Read freely; changing nodes (tokens, settings, wipe, gc) or accounts (add, edit, log in, delete) is the owner's:
  tell them the exact command and why.
- Never print or store credentials; account secrets live in the vault and node data dirs only.
`;

const TROUBLESHOOT_RUNS = `---
name: troubleshoot-runs
description: Diagnose VibeMachine runs that failed, stalled, looped, hit usage limits or produced nothing, from their transcript, stamps and task history, and propose a fix. Use when the owner asks why a run failed or a task does not move, or when several runs of a project fail in a row.
---

# Troubleshooting runs

## Gather
- \`vibem run ls -p <slug> -n 20\` - pattern over recent runs (same task, same node, same model, same time?).
- \`vibem run show <id>\` - status, reason, task, node, account, model, stamps (CLI version, prompt hash, skills).
- \`vibem run log <id>\` - the transcript; read the end first, then search back for the first error. \`--raw\` shows
  provider output lines when the normalised log is unclear.
- \`vibem task show <KEY>\` - attempts, handoffs and rejections; \`vibem history task <KEY>\` for state changes.
- Live runs: \`vibem run top <id>\` (processes, ports, child containers).
- System log steps (placement, container, push, merge): \`vibem run log <id> --system\`; wait for one with
  \`vibem run wait <id> --step merge\`.
- CI failures: \`vibem ci jobs <run>\` (each job's state and failed step), \`vibem ci logs <run>\` (highlights and
  tails), \`vibem ci artifacts <run>\` (screenshots, reports), \`vibem ci checks <ref>\` (checks of a branch or commit); code at a ref: \`vibem repo cat <repo> <ref>:<path>\`.
  No curl to the provider's API.

## Typical causes
- **Usage limit** - reason names the limit and reset time; the scheduler waits or falls back. Nothing to fix.
- **Auth invalid** - the account needs a new login (owner).
- **Stall / time limit** - the transcript ends in a long wait: a background loop without timeout, a server in the
  foreground, an interactive prompt. Fix the task's instructions or the project rules.
- **Same task fails repeatedly** - unclear acceptance, too big, missing dependency or tool: split, clarify, add the
  tool (\`vibem tool add\`) or block with a question.
- **Test rejects** - read the rejection notes; a dev/test disagreement on acceptance needs a clearer criterion.
- **Merge conflicts** - a merge run handles them; repeated ones point at two tasks editing the same files at once.
- **Placement** - no node fits (labels, devices, memory): see node-and-accounts.

## Then
- Tell the owner the cause in one or two lines with evidence (run id, transcript line) and the fix you propose.
- Apply small fixes in scope (task text, acceptance, priority, a new task); config or prompt changes after a
  short confirmation. Record recurring lessons in memory (\`--kind fact\`).
`;

const UI_TESTING = `---
name: ui-testing
description: Test a web UI in a real browser with Playwright MCP - every page and state at desktop and phone width, screenshots you actually look at, console and network errors, bugs with evidence. Use whenever you verify, explore or change a web interface; checking the API or unit tests is not testing the UI.
---

# Testing a web UI

## Setup
- Start the app the way the project documents (a dev server or a built preview) on a free port, in the
  foreground of a background job you will stop at the end; note the URL.
- Use the Playwright MCP tools (or the session's browser, if one is attached) - not curl.

## For every page and relevant state
- States: empty, loading, filled, long and non-Latin text (Cyrillic, emoji), error (server down, 4xx/5xx),
  dialogs and menus open, logged out where it applies.
- Widths: 1280 px and 390 px (\`browser_resize\`). Take a screenshot of each state at each width.
- Look at every screenshot like a demanding user: overlapping or cut-off text, broken or misaligned layout,
  unreadable contrast, wrong or missing icons, raw keys, \`undefined\`, \`NaN\`, placeholders, inconsistent
  styles, horizontal scrolling on the phone, controls too small to tap.
- Use the controls: click every button and link of the flow, submit forms with valid and invalid input, use the
  keyboard (Tab, Enter, Escape).
- Read the browser console and failed network requests after each flow.

## Report
- Keep screenshots out of git; attach the ones that show a problem or prove acceptance:
  \`vibem artifact add <file> --task <KEY>\`.
- Every problem becomes a task: \`vibem task add "<what is wrong, where>" --type bug --priority <n> -d "<steps,
  expected, actual, width, screenshot artifact>"\` (high: broken main flow or data loss; low: cosmetics).
- Close the browser and stop the servers you started.
`;

const MERGE_RESOLUTION = `---
name: merge-resolution
description: Resolve a merge conflict between a run branch and its target branch in VibeMachine while keeping the intent of both sides, verify it with tests and hand it back. Use in merge runs or whenever git reports conflicts you must resolve.
---

# Resolving a merge

1. Read the merge task: repo, source branch, target branch, conflicting files (\`vibem task show <KEY>\`).
2. \`git fetch\` and merge the target into your branch (\`git merge origin/<target>\`); list conflicts with
   \`git status\` / \`git diff --name-only --diff-filter=U\`.
3. Understand both sides before editing: \`git log --oneline -n 10 origin/<target> -- <file>\` and the same for
   your branch; the commit messages name the tasks - \`vibem task show <KEY>\` gives their intent.
4. Resolve:
   - Both sides add different things: keep both, in a sensible order.
   - Both change the same logic: combine so that both tasks' acceptance still holds; prefer the target's
     structure and re-apply the branch's intent on top.
   - Generated files and lock files: regenerate them (install, codegen), do not hand-merge.
   - Deleted on one side, changed on the other: follow the deletion if the change moved elsewhere; otherwise ask.
5. No conflict markers left (\`git grep -n '^<<<<<<<\\|^>>>>>>>'\`); build, run the tests of the touched code and the
   quality gate.
6. Commit the merge naming the merge task; write the handoff (what conflicted, how you resolved it, what to watch);
   \`vibem task review <KEY>\`.

A conflict that needs a product decision: \`vibem ask\` with the options and a default, then
\`vibem task block <KEY> -m "<why>"\`. Never resolve by dropping one side's work silently.
`;

const TEST_SESSION = `---
name: test-session
description: Run a VibeMachine test session well - full suites, black-box verification of every task in review against its acceptance criteria, real-browser UI checks, evidence, verify or reject with notes, and bugs with priorities. Use in test runs and whenever you are asked to verify someone else's work.
---

# Test session

## Order
1. Full suites and the quality gate first (unit, integration, the gate's default e2e selection); note failures with
   their output. A failing suite is a bug task unless a task in review explains it.
2. Tasks in review, oldest first: \`vibem task ls --status review\`, then \`vibem task show <KEY>\` (acceptance,
   handoff, linked runs).
3. Milestone acceptance when all its tasks are done: \`vibem milestone check <M> --passed -m "<evidence>"\`
   (or \`--failed\`).

## Verifying one task
- Check each acceptance criterion yourself from outside: run the command, call the endpoint, use the page (see
  the ui-testing skill), try edge cases, wrong input, empty and large data, restarts. Reading the diff or the
  tests is not enough; a passing unit test proves only what it asserts.
- Passed: \`vibem task verify <KEY> -m "<what you checked, how>"\`.
- Failed: \`vibem task reject <KEY> -m "<criterion, steps to reproduce, expected vs actual, evidence>"\`.
- Attach evidence that is hard to describe: \`vibem artifact add <file> --task <KEY>\`.

## UI tasks need a browser check
- A UI task (label ui/web/frontend/e2e, or a dev commit \`feat(web): … (<KEY>)\`) is checked in a real browser
  before you verify it (ui-testing skill), with at least one screenshot linked to it:
  \`vibem artifact add <file> --kind screenshot --task <KEY>\`. Without one, \`verify\` answers 409
  \`browser_check_missing\`.
- Do the browser pass of the UI tasks before you declare the run done. When the time limit is close, leave the task in
  review for the next test run rather than verifying it without a browser check.
- Only when a browser check is impossible (no browser on the node, the page needs hardware) verify with
  \`vibem task verify <KEY> --no-browser -m "<why>"\`. The reason goes into the task history and the run summary's
  "UI checks" line, where the owner sees it.

## Bugs found on the way
- One task per problem: \`vibem task add "<symptom, where>" --type bug --priority <n> -d "<steps, expected,
  actual, environment, evidence>"\`. Priority 0-1: data loss, security, crash, broken main flow; 2: wrong
  behaviour with a workaround; 3: cosmetics.
- Search first (\`vibem task ls -q <words>\`) - add to an existing bug instead of filing a duplicate.

## Rules
- You may add or fix tests; product code changes go to dev runs as tasks.
- Every container you start has a memory limit; tear test stacks down; stop servers and browsers you started.
- Finish with \`vibem summary\`: suites (pass/fail counts), tasks verified/rejected, UI tasks checked in a browser
  vs skipped (with reasons), bugs filed. VibeMachine appends a "UI checks" line too.
`;

/**
 * Task VM-992 (SPEC §17.45): the controller designs a pipeline with the owner - asks only what is missing, drafts the
 * §17.45.1 YAML with command steps, dry-runs it as a disabled draft, shows the plan, enables it after the owner's OK
 * and offers a manual first run.
 */
const PIPELINE_PLANNING = `---
name: pipeline-planning
description: Design a pipeline with the owner - ask only what is missing (target, secrets, trigger), draft the YAML with command steps, dry-run it, show the plan (steps, targets, trigger, approval), create it after the owner's OK and offer a first manual run. Use when the owner wants to deploy, run commands on a server or automate a step after a merge, a task or a milestone.
---

# Planning a pipeline

A pipeline runs commands on targets when a trigger fires; deploys are pipelines (there are no environments or deploy
commands). Scripts first: command steps (\`run:\`) by default; an agent step only for a check no script can do, with a
token cap.

## 1. Read what exists
- \`vibem pipeline ls -p <slug>\` (extend one instead of a near-copy), \`vibem repo ls -p <slug>\`,
  \`vibem integration ls\`, \`vibem secret ls\` (names only), \`vibem node ls\` and \`vibem node show <node>\` (its deploy
  targets), \`vibem memory search deploy\`.
- Note what the description already answers: where, what command, when.

## 2. Ask only what is missing - one window
\`vibem chat request questions @q.json\`, one item per gap, with your recommendation:
- **Target**: \`node\` (a container with a checkout of the repos; \`docker_target\` = a deploy target the owner declared on
  the node), \`ssh\` (host, user, key), \`docker\`, \`portainer\` or \`kubernetes\` (an integration), \`http\` (a URL).
- **Trigger**: \`manual\`, \`merge {repo}\`, \`task {to: done}\` (\`verified\` only for tasks with owner review: the others
  go straight to done), \`milestone_done\`, \`tag {pattern}\`, \`schedule {cron}\`, \`webhook\`.
- **Commands** when the repo has no script for it.
- **Credentials** only through the secret window, never as a question or pasted text:
  \`vibem chat request secret '{"name":"<NAME>","type":"ssh_private_key","description":"<what for>","public_key_hint":"<where>"}'\`
  (type \`token\`, \`user_password\` or \`text\` for others). The owner pastes, picks an existing secret or generates
  an SSH key pair; you get only the name (and the public key: tell the owner where to install it). The YAML names the
  secret (\`secrets\`, \`key_secret\`), never a value.
- Never ask about approval: off by default, a per-pipeline toggle you name in the plan.

## 3. Draft the YAML
\`\`\`yaml
name: deploy-web
description: Build and deploy web after each merge
enabled: false                     # a draft until the owner's OK
triggers: [{type: merge, repo: web}]
rules: {concurrency: queue}
vars: {APP_URL: https://app.example.com}
secrets: [{env: DEPLOY_KEY, secret: WEB_DEPLOY_KEY}]
steps:
  - {name: build, target: {node: {repos: [web]}}, run: "scripts/build.sh", timeout_minutes: 20}
  - {name: deploy, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: WEB_DEPLOY_KEY}}, run: "./update.sh", on_failure: rollback}
  - {name: check, target: {http: {method: GET, url: "https://app.example.com/health", expect_status: [200]}}, retries: 3}
rollback_steps:
  - {name: restore, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: WEB_DEPLOY_KEY}}, run: "./rollback.sh"}
\`\`\`
- Values reach commands as env: \`vars\`, \`secrets\` (names only, never literals), \`$VIBEM_TRIGGER_REF\`/\`_SHA\`,
  earlier outputs (\`key=value\` lines into \`$VIBEM_OUTPUT\` become \`$VIBEM_STEP_<STEP>_<KEY>\`). Never paste trigger
  text into a command.
- To deploy a build that exists already, take it as input: \`builds: [{name: app, package: <package>, channel: stable}]\`
  (\`vibem build ls -p <slug>\`). The run takes the recommended build; steps get \`$VIBEM_BUILD_APP_VERSION\`,
  \`_COMMIT\`, \`_IMAGE\` and, on \`node\` and \`docker\` targets, \`_FILE\` (the path of the file).
- Keep the record: \`record_build: {package: web, image: "{{steps.build.outputs.image}}"}\` on the step that pushed an
  image (the reference with its digest), \`record_build: {package: app, file: "dist/app-*.apk"}\` on the \`node\` or
  \`docker\` step that built a file (a path in the checkout, one match), \`record_installs: [{build: app, kind: server, target: web-1}]\` on the step after which the deploy counts
  (the health check).
- Add a health \`check\` step after a deploy and \`rollback_steps\` when it can be undone.
- An unknown SSH host key: leave \`host_key\` out; the dry-run pins it - show the owner the fingerprint to compare.

## 4. Dry-run
- \`vibem pipeline add -f p.yaml -p <slug>\` (disabled: nothing fires), then \`vibem pipeline test <name> -p <slug>\`
  (\`--var k=v\`, \`--event <seq>\` for a real trigger event). Nothing runs, nothing is sent.
- A \`FAIL\` line: fix the YAML, \`vibem pipeline set <name> -f p.yaml -p <slug>\`, test again. A save refused with 400
  names the field. Missing secret or target: ask for it (step 2).

## 5. Show the plan, then create
- A \`diff\` window (\`vibem chat request diff @d.json\`, target \`pipeline\`, before empty, after the YAML) whose
  \`what\` is the plan in a few lines: each step with its target and command, the trigger, approval (off - turn on with
  \`vibem pipeline set <name> --approval\`), the dry-run's warnings.
- Approved: \`vibem pipeline set <name> --enable -p <slug>\` (with \`--approval\` if asked), then
  \`vibem chat result <id> change applied\`. Rejected: change the draft and show it again, or \`vibem pipeline rm <name>\`.

## 6. Offer a first manual run
- Ask; on yes \`vibem pipeline run <name> -p <slug>\` (\`--json\` gives its \`job_id\`:
  \`vibem chat progress job <job_id>\` shows it live), then \`vibem pipeline logs <run>\`.
- Failed: read the step log, fix the draft, then \`vibem pipeline rerun <run> --from-step <step>\`.
- Record the owner's choices (target, trigger, why) as memory: \`vibem memory add "<title>" --kind decision\`.
`;

/** Task VM-1414: hand files to the owner in the chat instead of pasting them. */
const CHAT_FILES = `---
name: chat-files
description: Hand files to the owner in the chat (vibem chat file) instead of pasting them - anything over ~30 lines, a file the owner must import or upload elsewhere (GitHub rulesets, configs, scripts), exports and reports, binaries and images. Use whenever the owner needs a file rather than an answer.
---

# Files for the owner

The owner reads the chat on a phone as often as on a desktop: long pasted blocks are hard to copy and easy to cut.
Hand over a file when:
- it is longer than about 30 lines (configs, scripts, JSON, CSV exports, reports);
- the owner must import or upload it somewhere else (a GitHub ruleset, a Grafana dashboard, a Compose file);
- it is binary (an image, an archive, a PDF) or must keep its exact bytes and name.
Short snippets (a command, a few lines of config) stay inline in a fenced code block.

## How
- Write the file in your workspace (e.g. \`out/ruleset-main.json\`), check it (valid JSON, the script runs), then
  \`vibem chat file out/ruleset-main.json out/ruleset-tags.json -t "GitHub rulesets" -m "Import under Settings → Rules → Import"\`.
  All files go on one card: name, size, type, Download, a preview of text, JSON and images.
- Without a shell: the MCP tool \`send_chat_files\` with \`attachments: [{path}]\`.
- Say in \`-m\` what the files are and exactly what the owner does with them (where to import, in which order).
- Nothing comes back to you: ask in the chat (or with \`vibem chat request\`) if you need the owner to confirm.

## Never
- No secrets in a file: a text file with a token, key or password is refused and nothing is posted. Refer to vault
  secrets by name (\`vibem secret ls\`) and let the owner fill them in, or use a secret request
  (\`vibem chat request secret …\`).
- Do not paste the same content again in your message: the card is the copy.
- Limits are the project's \`attachments\` config (count, size, types); split or compress what does not fit.
`;

/** Skills a global controller session gets on top of `skills.controller` (SPEC §13.2: global-only skills). */
export { GLOBAL_CONTROLLER_SKILLS } from '@vibem/shared';

export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
  { name: 'vibem-protocol', content: VIBEM_PROTOCOL },
  { name: 'project-setup', content: PROJECT_SETUP },
  { name: 'roadmap-planning', content: ROADMAP_PLANNING },
  { name: 'project-config', content: PROJECT_CONFIG },
  { name: 'inbox-triage', content: INBOX_TRIAGE },
  { name: 'node-and-accounts', content: NODE_AND_ACCOUNTS },
  { name: 'troubleshoot-runs', content: TROUBLESHOOT_RUNS },
  { name: 'pipeline-planning', content: PIPELINE_PLANNING },
  { name: 'ui-testing', content: UI_TESTING },
  { name: 'merge-resolution', content: MERGE_RESOLUTION },
  { name: 'test-session', content: TEST_SESSION },
  { name: 'node-provision', content: NODE_PROVISION },
  { name: 'owner-checks', content: OWNER_CHECKS },
  { name: 'chat-files', content: CHAT_FILES },
];
