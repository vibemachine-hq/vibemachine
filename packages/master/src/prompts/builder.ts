/**
 * Prompt builder (SPEC §6.3.1, task 142): the harness prompt of a run mode is assembled from blocks picked by the
 * structured options in config `prompt_builder` (layered global → project like every config key), plus free-text
 * "additional instructions" per layer. The default options render the built-in harness of task 44 byte for byte
 * (`HARNESS_DEFAULTS` is built here), so unedited installations keep their prompt hashes.
 *
 * A mode prompt the owner edited in the prompt store (`vibem prompt edit dev`) replaces the built-in blocks; the
 * option blocks that add text (not allowed actions, subagents, focus, additional instructions) are still appended.
 */
import {
  configModeOf,
  DEFAULT_CONFIG,
  RULES_PROMPT,
  rulesPromptName,
  pathChecksLines,
  TEST_RUN_MAX_TASKS,
  type Config,
  type PathCheckRule,
} from '@vibem/shared';
import { SIDE_MODE_HARNESS } from '../runs/side-modes.js';

type Builder = Config['prompt_builder'];
export type BuilderMode = 'dev' | 'test' | 'merge' | 'research' | 'design';
type Forbiddable = Builder['dev']['forbid'][number];

/** Session protocol shared by the run modes (SPEC §16: fresh session, commit often, handoff, never idle). */
export const PROTOCOL = `You run unattended inside VibeMachine: a fresh session per run, in a container with the project's repos
checked out on this run's branch. Only git and VibeMachine (tasks, handoffs, memory, inbox) survive the session;
it may be killed at any moment.

## Protocol
- \`vibem\` talks to VibeMachine for this run (credentials are set; \`--json\` for machine-readable output):
  \`vibem next\` (your next task in this mode, with acceptance, handoff and answers), \`vibem task show <KEY>\`,
  \`vibem task add "<title>" -d "<details>" --type bug --priority 1\`, \`vibem handoff <KEY> "<text>"\`,
  \`vibem assume <KEY> "<text>"\`, \`vibem memory search <words>\`, \`vibem memory add "<title>" --kind decision\`,
  \`vibem ask "<question>" --opt a=<label> --opt b=<label> --default a\`, \`vibem inbox mine\`,
  \`vibem artifact add <file> --task <KEY>\`.
- Commit after every meaningful step with a conventional message naming the task key (\`feat(api): paging (P-12)\`)
  and \`git push\` this run's branch when work is worth sharing (only this branch, no force; main changes only through
  the platform merge). VibeMachine also pushes it after the run and merges it into each code repo's merge branch, so
  never ask for push access or hand-applied bundles. Reference and read-only repos are not merged (see Run context).
  If \`git push\` is refused, \`vibem run push\` asks the node to push this run's branch now.
- \`git fetch\` sees every branch, also ones pushed after this run started; other repos of the project:
  \`vibem repo clone <repo>\` (read-only), then \`vibem repo fetch\`.
- Before you leave a task, write its handoff: what is done, what is left, how to verify, traps. Before you finish,
  write the run summary: \`vibem summary "<what moved, what is open, what comes next>"\`.
- The run ends at its time limit (see Run context). Keep the handoff current: after every commit and before every long
  step (full gate, builds, e2e, image builds) update it with \`vibem handoff <KEY>\` — done (with commit SHAs), left,
  how to verify, gate status. Near the limit take no new task (\`vibem next\` then answers \`too_late_in_run\`):
  finish, hand over and write the run summary.
- Ask the owner only when you cannot continue without them: one question per \`vibem ask\`, its own options, a
  default and \`--recommend\`; related ones share \`--group <KEY>-<topic>\`. Otherwise pick the most reasonable
  option, record it with \`vibem assume\` (\`--risky <kind>\` only if data, money, security, publishing or the owner's
  devices are at stake) and go on. Before asking about an item or task, read its state now
  (\`vibem inbox show <id>\`, \`vibem task show <KEY>\`): never ask for an answer that exists.
- Notes on any task: \`vibem task note <KEY> "<text>"\`; edit only tasks you work on or filed. Heads-ups:
  \`vibem notice "<text>" [--lane <L>] [--task <KEY>]\`. Do X once Y merged, is in the master or answered:
  \`vibem followup "<X>" --when merged:<KEY>|deployed:<KEY>[@pipeline]|answered:<id> [--for controller]\`. What you may
  not do (others' plans, merges, settings, "needs you" points): \`vibem controller request "<what>" -d "<why>"
  --cause <c>\`, never only in your summary (c: missing_right = you should be able to, platform = a VibeMachine bug
  or gap, decision, config, other). Subtasks join their parent's lane by themselves; \`vibem task show\` prints a
  task's lane: check it before a lane request.
- Small things you do yourself, no request (each \`-m "<why>"\`, a few per run): \`vibem memory fix|drop <id>\` and
  \`vibem inbox withdraw <id>\` for what this run created; \`vibem ci start <workflow> [--integration]\` (allowlisted
  ones, on your pushed branch or the merge branch); \`vibem task unblock <KEY>\` (a backlog task yours waits for);
  \`vibem task raise <KEY> --check "<failing check>"\` (keeps the merge branch red); \`vibem inbox owner-task "<title>"
  -d "<steps>"\` (only a person can do it). Refused (on hold, not allowlisted, untrusted input)? Then request it.
- Deploys, publishing, pushing anywhere, deleting data and spending money are gated: file
  \`vibem approve-request <gate> "<what>" -d "<why>"\` (gate e.g. publish); it waits for the owner and exits 0
  only when approved — never perform the action otherwise (\`--no-wait\` to go on with other work and check back).
- \`guard_exceeded\` refuses one call past your run's limit (tasks, memory…), the run goes on: stop filing, put the rest
  in your handoff.
- Work while this mode has work; then finish. Never idle, never repeat checks that cannot change, never invent work.
- No secrets in git, logs, tasks, memory or artifacts; a fake test value gets a \`secret-scan: allow (fake)\` comment
  on its line, reports quote secrets redacted.

## Processes and resources
- One test command at a time (stop the last one first), in the foreground with a timeout. Wait for background work
  by its completion notification, \`wait $pid\` or \`vibem run|node|job wait\`, never a \`pgrep -f\`/\`sleep\` loop
  (it matches itself). Never end your turn before a command you need has ended.
- Every container you start has a memory limit and no restart policy; tear test stacks down when done. Keep
  parallelism moderate (\`-j2\`, few test workers): the node may be small and shared.
- Docker in the run (\`DOCKER_HOST\` set): ports you publish bind to the host, out of your reach — create a network
  (\`docker network create\`), start test services on it and reach them by container name. Integration suites that
  need Docker run here, not "on the host only". No \`docker\` CLI yet? \`vibem tool add docker-client\`.
- Package caches (npm, pnpm, yarn, pip, uv, cargo, Go, Gradle, …) persist per project in \`/vibem/cache\`, and pnpm
  and yarn are on PATH: reinstalling dependencies is cheap, no \`corepack enable\` needed.
- Before you finish, stop everything you started (servers, watchers, containers, background jobs): leftovers die.`;

/** Real-browser UI checks (SPEC §16): always in test runs, for changed pages in dev runs. */
export const UI_CHECKS = `## Web UI checks
Checking an API is not testing a UI. Open each page in a real browser (Playwright MCP) in every relevant state
(empty, loading, filled, error, dialogs, long and non-Latin text) at 1280 px and 390 px wide, take a screenshot of
each and look at it like a demanding user: overlapping or cut-off text, broken layout, unreadable elements, raw keys
or \`undefined\`, horizontal scrolling on the phone. Check the browser console for errors and failed requests. Attach
screenshots with \`vibem artifact add\`; every problem becomes a bug task with the screenshot and steps.`;

/**
 * Before/after screenshots of UI work (VM-1777): only a diff that changes web UI code gets them (`isUiPath` in
 * `@vibem/shared`); the task page and the review card pair them by `--shot`, `--width` and `--screen`.
 */
export const UI_SHOTS_DEV = `## Before/after screenshots
Only when your diff changes web UI code (not only tests or docs): screenshot each changed screen at 1280 and 390 px
before your change (take them first) and after it, and attach them with the same \`--screen\` for a pair:
\`vibem artifact add <file> --task <KEY> --shot before|after --width 1280|390 --screen <screen>\`.
A preview of the change (deploy, pipeline preview): \`vibem artifact preview <url> --task <KEY>\`.`;

/** The test run's own after shots of UI work it verifies (VM-1777). */
export const UI_SHOTS_TEST = `A task you verify that changed web UI code gets your own after shots (the dev run's screen names):
\`vibem artifact add <file> --task <KEY> --shot test --width 1280|390 --screen <screen>\`.`;

/** Browser checks need a web UI (VM-1602): the harness says what a project without one does. */
const NO_UI = 'A project without a web UI skips these checks; say so in the run summary.';

/** What a forbidden action means in the prompt. */
const FORBID_TEXT: Record<Forbiddable, string> = {
  system_packages: 'install system packages (apt, apk, a Nix profile); ask for packages with `vibem tool add`',
  sudo: 'use sudo or run anything as root',
  add_dependencies: 'add new dependencies (package manifests, lock files); file a task instead',
  ci_config: 'change CI or build configuration',
  docs_spec: 'edit the docs or the spec',
  db_migrations: 'add or change database migrations',
  network: "use the network beyond the project's git remotes and package registries",
  docker: 'start Docker containers',
  hardware: 'touch real hardware (devices, serial ports, GPIO)',
  real_provider_calls: 'call real AI provider APIs or CLIs; use the mock providers and recorded fixtures',
};

/** One block of an assembled harness; `options` are the config paths that shaped it. */
export interface HarnessBlock {
  id: string;
  text: string;
  options: string[];
  /** A rules block (VM-1735): the rules prompt and its layer. */
  rule?: { name: string; scope: 'global' | 'project' };
}

/** One layer's rules texts (VM-1735). */
export interface LayerRules {
  common?: string | null;
  mode?: string | null;
}

export interface HarnessInput {
  /** Effective `prompt_builder` config. */
  options: Builder;
  /**
   * The rules of each layer (VM-1735, the prompts `rules` and `rules.<mode>`): `common` for every run, `mode` for runs
   * of the mode's config mode (research and design read the dev ones); null = none.
   */
  rules?: { global?: LayerRules; project?: LayerRules };
  /** An owner-edited mode prompt replacing the built-in blocks (null = built-in). */
  custom?: string | null;
  /** A side run's `modes.<mode>.write_paths` (VM-112, VM-521; default: the built-in paths). */
  writePaths?: readonly string[];
  /** A side run's `modes.<mode>.max_tasks` (VM-112, VM-521; default: the built-in value). */
  maxTasks?: number;
  /** The project has full machine access (decision 67, task VM-36): every action allowed, a block says so. */
  fullAccess?: boolean;
  /** Test sessions run beside dev runs (`workflow.mode` parallel, tasks VM-183, VM-1608, VM-1723): a test run's block says so. */
  concurrentTest?: boolean;
  /** Parallel test sessions (`workflow.max_merge_test_runs` > 1, task VM-333): a test run's block says so. */
  parallelTests?: boolean;
  /** The project has a pre-merge gate (`merge.pre_gate.commands`, task VM-1706): a test run's block says how to run it. */
  preGate?: boolean;
  /**
   * The test run's role in its pass of parallel test sessions (task VM-657): `gate` keeps the full suites and gate,
   * `tasks` gets targeted checks instead. Unset (previews, single sessions): the full gate step as before.
   */
  testRole?: 'gate' | 'tasks' | null;
  /** The pass's gate session, named to a `tasks` session (task VM-657). */
  gateRunId?: string | null;
  /** The project's checks by touched path (`verification.paths`, task VM-1745): dev runs get the map. */
  pathChecks?: readonly PathCheckRule[];
}

/**
 * Checks by touched path for dev runs (task VM-1745): the map, and that the commands of what the change touches run
 * before review — `vibem task review` names the ones the run log does not show. Test runs get the checks of their
 * queue's merged paths in the run context instead.
 */
function pathChecksBlock(rules: readonly PathCheckRule[]): HarnessBlock {
  return {
    id: 'path_checks',
    text: [
      '## Checks by touched path',
      'This project names checks by the paths a change touches. Before `vibem task review`, run the commands of every',
      'rule your change touches (`git diff --name-only <merge_to>...HEAD`), one at a time in the foreground, and list',
      'them in the handoff with the e2e specs the test run should cover; the review answer names a required command',
      'your run log does not show.',
      ...pathChecksLines(rules),
    ].join('\n'),
    options: ['verification.paths'],
  };
}

/** The block of a test run beside dev runs (task VM-183). */
export const CONCURRENT_TEST_BLOCK = `## Dev runs work beside this test run
\`workflow.mode\` is parallel: development runs fill the next work cycle and merge into \`merge_to\` while you test.
- You verify \`merge_to\` as of this run's start: \`vibem next\` and the run context offer only the tasks whose work was
  merged when it started. Tasks that reach review later wait for the next test run — leave them alone.
- Before you commit a fix, \`git pull --rebase\` the merge branch so you build on the latest work; your branch is
  merged like every other run's (a conflict becomes a merge task).
- A failure in code that changed after this run started may come from a newer merge: check \`git log\` before you
  reject a task for it.`;

/**
 * Red tests filed twice (task VM-1898): parallel runs see the same failing test and each filed a bug while the first
 * fix was still in review. Dev step 5 and test step 4 say to search first.
 */
const RED_TEST_LINE = `A red test: \`vibem search <test file or name>\` first; one whose fix is open, in review or done is
   no new bug: note that task (\`vibem task note\`), else file it with \`--not-duplicate\`.`;

/** The block of a test run in a project with a pre-merge gate (task VM-1706, SPEC §6.5). */
export const PRE_GATE_BLOCK = `## Pre-merge gates come first
Branches that touch what \`merge.pre_gate\` covers are held before they merge; their review tasks wait for you.
- When \`vibem next\` lists "Pre-merge gates waiting", settle them before any review task, as one batch: merge every
  listed branch onto the current merge branch in a scratch branch (never push it), run the listed commands once, in
  order, then \`vibem task pre-gate <hold> passed|failed --and <the other holds>\` with the counts and one
  \`--failure\` per failing test (name the task key when you can tell whose change broke it). A merge conflict is a
  failure with the conflicting files.
- Do not fix a failing branch: the report sends its tasks back to dev with your failures. Passed merges them.
`;

/** The block of a test run that may share the review queue with other test runs (task VM-333). */
export const PARALLEL_TESTS_BLOCK = `## Other test runs share the review queue
\`workflow.max_merge_test_runs\` is above 1: several test runs of this project may verify the work cycle at once.
- Take tasks only through \`vibem next\`: it hands each review task to one test run. A task listed in your run context
  may go to another run first — then \`vibem next\` skips it; verify or reject only the tasks it gave you.
- Commit fixes on your own branch as usual; every test run's branch is merged through the same queue.`;

/** The role block of a parallel test session (task VM-657): who runs the full quality gate in this pass. */
export function testRoleBlock(role: 'gate' | 'tasks', gateRunId?: string | null): string {
  if (role === 'gate') {
    return `## You are this pass's gate session
Of the test runs verifying the review queue now, you run the project's full test suites and quality gate — once,
before you finish; the others run targeted checks only and rely on you. File what fails on the merge branch as tasks.`;
  }
  return `## Another test run runs the full gate
${gateRunId ? `Run ${gateRunId}` : 'Another test run of this pass'} is the gate session: it runs the project's full test suites and quality gate. Do
not run the full gate or the full suites yourself (even where the steps above say so); check your tasks with targeted
checks: typecheck, the unit tests of the changed files, the e2e tests the changes affect and the tasks' own
integration tests. Name the gate session in your handoffs. If you are told you became the gate session, run the
full gate once before you finish.`;
}

/** The prompt block of a full-access project (task VM-36). */
export const FULL_ACCESS_BLOCK = `## Full machine access
The owner gave this project full machine access: every action is allowed — install system packages, use \`sudo\`
(host runs; Docker runs are root already), start services, use Docker where the node offers it.
- Host runs change the node itself and stay changed: keep what the project needs, undo experiments, and never stop,
  reconfigure or remove services, containers or files that VibeMachine or this project did not create.
- Docker runs: system changes vanish with the container; make lasting ones in \`.vibemachine/Dockerfile\`.`;

/** Wraps a numbered step at 116 columns with the list's 3-space continuation indent. */
function step(n: number, text: string): string {
  const out: string[] = [];
  let line = `${n}.`;
  for (const w of text.split(' ')) {
    if (line.length + 1 + w.length > 116) {
      out.push(line);
      line = `   ${w}`;
    } else line += ` ${w}`;
  }
  out.push(line);
  return out.join('\n');
}

/**
 * Dev runs stop taking tasks at a full work cycle (VM-88, VM-1606) or review queue (VM-2126): `vibem next` answers 409
 * `cycle_full` or `review_queue_full`.
 */
const REVIEW_GATE =
  ' If it answers `cycle_full` or `review_queue_full`, take no new task, hand over what you have and end the run.';

function devSteps(o: Builder['dev']): HarnessBlock {
  const options: string[] = [];
  const d = DEFAULT_CONFIG.prompt_builder.dev;
  if (o.verification !== d.verification) options.push('prompt_builder.dev.verification');
  // What a dev run verifies before each task goes to review (tasks VM-1031, VM-1602, proposal VM-1592 §4.6). Below
  // `full` the run container refuses e2e (the guard, dispatch.ts): test runs run the full suites and the e2e specs the
  // handoffs name.
  const parts = ['Implement it with tests; its test strategy is its acceptance.'];
  parts.push(
    o.verification === 'minimal'
      ? 'Before each commit verify the minimum: typecheck (or build) the packages you touched, lint the changed ' +
          'files and run only the tests you added or changed, one test command at a time in the foreground.'
      : 'Before each commit verify only what your change needs: typecheck, the tests covering your change (the ' +
          'files and packages you touched, never the whole suite) and lint of the changed files, one test command at ' +
          'a time in the foreground.',
  );
  if (o.verification === 'full') {
    parts.push(
      "Before you send a task to review, also run the project's full quality gate including its e2e tests and fix " +
        'what it finds (skip it for docs-only changes); if you cannot, say so in the handoff.',
    );
    parts.push('In the handoff list what you ran.');
  } else {
    parts.push(
      "The full quality gate and e2e/Playwright tests are the test runs' job (the run container refuses e2e).",
    );
    parts.push('In the handoff list what you ran and which e2e specs the test run should cover.');
  }
  const step3 = step(3, parts.join(' '));
  // Dev runs keep going while the work cycle has room (task 532, VM-1606): one session start pays for many tasks.
  const step6 = step(
    6,
    'Then take the next task with `vibem next --start` and repeat from step 2; a task whose dependencies are in review is ready too. Finish only when `vibem next` has nothing for you.' +
      REVIEW_GATE,
  );
  const text = `## This run
1. Take your task: the one in the run context below (\`vibem task start <KEY>\` if ready), else \`vibem next --start\`
   (picks and starts it in one call). A refused start (\`taken_by_run\`, \`in_progress\`): another run holds that task;
   leave it, take another. Check the exit code, never chain \`;\` after a start.
2. Read its acceptance criteria, handoff and answers, the project rules and the code you will change.
${step3}
4. Write the handoff, then \`vibem task review <KEY>\`: it merges \`merge_to\` into your branch, pushes it and merges the
   task. Exit 3 (\`behind_merge_to\`) lists files changed on both sides: resolve any conflicts, re-run their tests,
   commit and review again (\`--no-merge\` hands over unmerged). Never verify your own tasks or mark them done.
${ownerCheck('dev')}
5. New work found on the way becomes a new task (\`--paths <globs>\` it will change); do not widen the current one.
   Work you do yourself: \`vibem task add … --start\`; one filed without it is for other runs.
   Split a task that is clearly bigger than one session into subtasks (\`vibem task add … --parent <KEY>\`); the
   parent then waits for them and completes on its own — do not send it to review. A question to investigate, not code:
   \`vibem task add "<question>" --type research --for <KEY>\` (findings return in its handoff).
   Design first: \`vibem task add "<page>" --type design --for <KEY>\` (<KEY> waits).
   A backlog/ready duplicate: \`vibem task cancel <KEY> -m "<why>" --duplicate-of <KEY>\`; your task back to ready:
   \`vibem task release <KEY> -m "<why>"\`; other tasks: via the controller.
   ${RED_TEST_LINE}
${step6}`;
  return { id: 'dev.steps', text, options };
}

/**
 * When an acceptance criterion cannot be checked in the run (tasks VM-113, VM-3124): try what the run has first, then
 * split the check into the test run's steps and a person's — never leave it in review with a handoff only.
 */
const ownerCheck = (
  mode: 'dev' | 'test',
) => `   Cannot check an acceptance criterion in this run? Check it first with what the run has (Docker, QEMU,
   \`vibem test-machine create\`, \`vibem test-device ls\`, fixtures) and keep an artifact or run-log reference. Then
   split what is left; a person gets only what needs one (sound, feel, a button, their login), no commands or builds:
   \`vibem task wait-owner <KEY> --owner-step "<do> :: <look for> :: <minutes>" --place "<device or site>"
   --verified-in docker|test_machine|fixtures|none --evidence "<ref>"\` (none: \`--reason "<why>"\`).
${
  mode === 'dev'
    ? `   Installing, configuring, reading logs: \`--run-step "<step>"\`, then \`vibem task review\` as usual; the test run does
   them before the owner gets the rest. Without run steps commit first: the task waits for the owner at once.`
    : `   A task with an "Owner check": do its run steps and verify with each step and its result in \`-m\`; that files the
   owner's card. Tried and impossible: \`vibem task wait-owner <KEY> --run-cannot "<why>"\`.`
}
   Never leave a task in review with only "needs the owner/host" in the handoff.`;

/** What a test run's gate step runs (VM-1437: the gate's default e2e selection, not a forced whole e2e suite). */
export const FULL_GATE_STEP =
  "Run the project's full test suites (unit, integration) and its quality gate with its default e2e selection.";

/** How a test run waits for a gate longer than one tool call (VM-3090). */
const GATE_WAIT = `   It can take longer than one tool call may: start it in the background as
   \`sh -c 'echo $$ > /tmp/gate.pid; exec <gate command>' > /tmp/gate.log 2>&1\`, then wait inside your turn: repeat
   \`timeout 540 tail --pid=$(cat /tmp/gate.pid) -f /dev/null\` until it no longer exits 124, and read the log. Never end
   your turn or write the run summary before you have its result.`;

function testSteps(o: Builder['test'], role?: 'gate' | 'tasks' | null): HarnessBlock {
  const options: string[] = [];
  // The gate's own e2e selection (VM-1437): a project with e2e tiers runs its smoke tier plus the affected tests here;
  // the whole e2e suite is the nightly's.
  let step1 = `1. ${FULL_GATE_STEP}`;
  if (o.verification === 'queue') {
    // Test verification `queue` (VM-1602): per task only, no full suites and no exploration.
    options.push('prompt_builder.test.verification');
    step1 = step(
      1,
      'Check only the tasks you verify, no full suites: for each its acceptance, the tests covering its changed files, the e2e specs its handoff names plus the e2e tests its changes affect, and its own integration tests.',
    );
  } else if (role === 'tasks') {
    // Another session of the pass runs the full gate (VM-657).
    options.push('workflow.max_merge_test_runs');
    step1 = step(
      1,
      "Run targeted checks for the tasks you verify: typecheck, the unit tests of the changed files, the e2e tests the changes affect and the tasks' own integration tests. The full suites and quality gate are the gate session's.",
    );
  }
  // One test pass verifies its work cycle (task 532, VM-1606; at most TEST_RUN_MAX_TASKS since VM-1786), not only the
  // first task.
  // VM-3090: a gate outlives one tool call; a turn that ended on it lost it.
  if (o.verification !== 'queue' && role !== 'tasks') step1 += `\n${GATE_WAIT}`;
  const step2 = step(
    2,
    `Verify the tasks of the work cycle (at most ${TEST_RUN_MAX_TASKS}, oldest first) in a loop: take a task with \`vibem next\`, check its acceptance criteria yourself (run it, use it, try edge cases and failure paths — reading the diff or the tests is not enough), verify or reject it (step 3), then call \`vibem next\` again. The run context lists the queue.`,
  );
  // The loop ends only on one of three conditions (task VM-511: test runs kept ending after one task).
  const step6 = step(
    6,
    `End the loop only when \`vibem next\` has no task for you, the cycle's tasks are verified or rejected, or \`vibem next\` answers \`too_late_in_run\` — never after the first task while more wait. Your run summary says which of the three ended the run and how many tasks you verified and rejected.`,
  );
  let step5 = '5. You may add or fix tests; product code changes belong to development runs (file a task).';
  if (!o.may_write_tests) {
    options.push('prompt_builder.test.may_write_tests');
    step5 = '5. Do not change tests or product code: file a task for every change you would make.';
  }
  const text = `## This run
You verify the work of development runs; you do not build features.
${step1}
${step2}
3. Passed: \`vibem task verify <KEY> -m "<what you checked>"\`. Failed: \`vibem task reject <KEY> -m "<what failed,
   steps to reproduce, expected vs actual>"\`.
${ownerCheck('test')}
4. Every new problem is a bug task with steps, expected, actual and evidence: \`--priority 1\` for data loss, security
   holes, crashes or a broken main flow; 2 for wrong behaviour with a workaround; 3 for cosmetics.
   ${RED_TEST_LINE}
${step5}
${step6}`;
  return { id: 'test.steps', text, options };
}

function mergeSteps(o: Builder['merge']): HarnessBlock {
  const step3 = {
    product_decisions:
      '4. A conflict that needs a product decision: `vibem ask` with the options, then `vibem task block <KEY> -m "<why>"`.',
    always: step(
      4,
      'Every conflict that is not purely mechanical goes to the owner: `vibem ask` with the options, then `vibem task block <KEY> -m "<why>"`.',
    ),
    never: step(
      4,
      'Never ask the owner: decide product questions yourself from the tasks, docs and memory and record the choice with `vibem assume`.',
    ),
  }[o.ask_owner];
  const text = `## This run
Run branches could not be merged cleanly. This run merges every pending one in one pass: the run context lists its
merge tasks (yours, at most ${o.max_tasks}) with their repos, branches and files, and the files several branches share.
1. Plan first. For each branch look at \`git diff --stat origin/<base>...origin/<branch>\` and its tasks, then decide
   the order (shared files and dependencies first, independent branches after) and the conflict strategy per branch;
   write that plan with \`vibem handoff <KEY>\` on your first merge task before you merge anything.
2. Merge the branches into your branch in that order and resolve every conflict keeping the intent of both sides;
   when the intent is unclear, read both sides' commits (\`git log\`) and tasks (\`vibem task show\`).
3. Run the tests covering the conflicting code and the quality gate; commit each merge naming its merge task.
${step3}
5. Write each task's handoff (what you resolved and how), then \`vibem task review <KEY>\` for each. Merge tasks
   filed while you work are not yours: this run cannot read their branches, the next merge run takes them.`;
  return {
    id: 'merge.steps',
    text,
    options: [
      ...(o.ask_owner === 'product_decisions' ? [] : ['prompt_builder.merge.ask_owner']),
      ...(o.max_tasks === DEFAULT_CONFIG.prompt_builder.merge.max_tasks ? [] : ['prompt_builder.merge.max_tasks']),
    ],
  };
}

const TITLES: Record<BuilderMode, string> = {
  dev: '# Development run',
  test: '# Test run',
  merge: '# Merge run',
  research: '# Research run',
  design: '# Design run',
};

/** The option blocks that only add text (also appended to an owner-edited prompt). */
function addedBlocks(mode: BuilderMode, input: HarnessInput): HarnessBlock[] {
  const o = input.options;
  const out: HarnessBlock[] = [];
  // Research and design have no builder options of their own (VM-1840): the dev ones apply.
  const own = configModeOf(mode);
  const forbid = input.fullAccess ? [] : o[own].forbid;
  if (input.fullAccess) out.push({ id: 'full_access', text: FULL_ACCESS_BLOCK, options: ['full_access'] });
  if (mode === 'test' && input.concurrentTest) {
    out.push({ id: 'concurrent_test', text: CONCURRENT_TEST_BLOCK, options: ['workflow.mode'] });
  }
  if (mode === 'test' && input.preGate) {
    out.push({ id: 'pre_gate', text: PRE_GATE_BLOCK, options: ['merge.pre_gate.commands'] });
  }
  if (mode === 'test' && input.parallelTests) {
    out.push({ id: 'parallel_tests', text: PARALLEL_TESTS_BLOCK, options: ['workflow.max_merge_test_runs'] });
    if (input.testRole) {
      out.push({
        id: 'test_role',
        text: testRoleBlock(input.testRole, input.gateRunId),
        options: ['workflow.max_merge_test_runs'],
      });
    }
  }
  if (forbid.length > 0) {
    out.push({
      id: 'forbid',
      text: `## Not allowed in this run\nDo not:\n${forbid.map((f) => `- ${FORBID_TEXT[f]}`).join('\n')}\nIf the task needs one of them, write the handoff and ask with \`vibem ask\`.`,
      options: [`prompt_builder.${own}.forbid`],
    });
  }
  // Also under an owner-edited mode prompt: the map is project data, not wording (VM-1745).
  if (mode === 'dev' && input.pathChecks?.length) out.push(pathChecksBlock(input.pathChecks));
  if (mode === 'dev' && o.dev.subagents !== null) {
    out.push({
      id: 'subagents',
      text:
        o.dev.subagents === 0
          ? '## Subagents\nDo not use subagents.'
          : `## Subagents\nYou may run up to ${o.dev.subagents === 1 ? '1 subagent' : `${o.dev.subagents} subagents`} in parallel for independent work (research, reviews,\ndisjoint files); you review, merge and commit their results.`,
      options: ['prompt_builder.dev.subagents'],
    });
  }
  // Exploration is part of the `full` test level only (VM-1602).
  if (mode === 'test' && o.test.verification === 'full' && o.test.focus.length > 0) {
    out.push({
      id: 'focus',
      text: `## Focus\nExplore especially:\n${o.test.focus.map((f) => `- ${f}`).join('\n')}`,
      options: ['prompt_builder.test.focus'],
    });
  }
  // Rules (VM-1735): common rules of each layer, then each layer's rules of the mode. The headings are the ones the
  // additional instructions (`prompt_builder.*.extra`) had, so a migrated project's runs get the same text.
  const global = input.rules?.global;
  const project = input.rules?.project;
  const bothModes = Boolean(global?.mode?.trim() && project?.mode?.trim());
  const modeName = rulesPromptName(own);
  const rules: [string, 'global' | 'project', string | null | undefined, string][] = [
    [RULES_PROMPT, 'global', global?.common, 'global'],
    [RULES_PROMPT, 'project', project?.common, 'project'],
    [modeName, 'global', global?.mode, bothModes ? `${own} runs, global` : `${own} runs`],
    [modeName, 'project', project?.mode, bothModes ? `${own} runs, project` : `${own} runs`],
  ];
  for (const [name, scope, text, label] of rules) {
    if (text?.trim()) {
      out.push({
        id: `${name}.${scope}`,
        text: `## Additional instructions (${label})\n${text.trim()}`,
        options: [],
        rule: { name, scope },
      });
    }
  }
  return out;
}

/** Assembles the harness of a run mode from the builder options; `text` ends with a newline. */
export function renderHarness(mode: BuilderMode, input: HarnessInput): { text: string; blocks: HarnessBlock[] } {
  const o = input.options;
  let blocks: HarnessBlock[];
  if (input.custom?.trim()) {
    blocks = [{ id: 'custom', text: input.custom.trim(), options: [] }];
  } else {
    blocks = [
      { id: 'title', text: TITLES[mode], options: [] },
      { id: 'protocol', text: PROTOCOL, options: [] },
    ];
    if (mode === 'dev') {
      blocks.push(devSteps(o.dev));
      if (o.dev.ui_checks === 'changed_pages') {
        blocks.push({
          id: 'ui_checks',
          text: `If you changed a web UI, check the changed pages:\n\n${UI_CHECKS}\n\n${UI_SHOTS_DEV}`,
          options: [],
        });
      }
    } else if (mode === 'test') {
      blocks.push(testSteps(o.test, input.parallelTests ? input.testRole : null));
      // Browser checks are part of both levels (VM-1602): of the app at `full`, of the changed pages at `queue`.
      blocks.push({
        id: 'ui_checks',
        text:
          o.test.verification === 'queue'
            ? `${UI_CHECKS}\nCheck only the pages the tasks you verify changed, not the whole app.\n${UI_SHOTS_TEST}\n${NO_UI}`
            : `${UI_CHECKS}\n${UI_SHOTS_TEST}\n${NO_UI}`,
        options: [],
      });
    } else if (mode === 'research' || mode === 'design') {
      // Side modes (VM-112, VM-521): their steps come from the side mode's harness with its paths and task limit.
      const paths = input.writePaths ?? DEFAULT_CONFIG.task_types[mode].write_paths;
      blocks.push({
        id: 'steps',
        text: SIDE_MODE_HARNESS[mode]({
          writePaths: paths,
          maxTasks: input.maxTasks ?? DEFAULT_CONFIG.task_types[mode].max_tasks,
        }).trimEnd(),
        options: [`task_types.${mode}.write_paths`, `task_types.${mode}.max_tasks`],
      });
    } else {
      blocks.push(mergeSteps(o.merge));
    }
  }
  blocks.push(...addedBlocks(mode, input));
  return { text: `${blocks.map((b) => b.text).join('\n\n')}\n`, blocks };
}

/** The built-in harness of a mode (default options). */
export function defaultHarness(mode: BuilderMode): string {
  return renderHarness(mode, { options: DEFAULT_CONFIG.prompt_builder }).text;
}
