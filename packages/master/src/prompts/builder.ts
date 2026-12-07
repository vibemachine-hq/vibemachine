/**
 * Prompt builder (SPEC §6.3.1, task 142): the harness prompt of a run mode is assembled from blocks picked by the
 * structured options in config `prompt_builder` (layered global → project like every config key), plus free-text
 * "additional instructions" per layer. The default options render the built-in harness of task 44 byte for byte
 * (`HARNESS_DEFAULTS` is built here), so unedited installations keep their prompt hashes.
 *
 * A mode prompt the owner edited in the prompt store (`vibem prompt edit dev`) replaces the built-in blocks; the
 * option blocks that add text (not allowed actions, subagents, focus, additional instructions) are still appended.
 */
import { DEFAULT_CONFIG, type Config } from '@vibem/shared';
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
  \`vibem task add "<title>" -d "<details>" --type bug --priority high\`, \`vibem handoff <KEY> "<text>"\`,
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
  option, record it with \`vibem assume\` and go on.
- Notes on any task: \`vibem task note <KEY> "<text>"\`; edit only tasks you work on or filed. Heads-ups:
  \`vibem notice "<text>" [--lane <L>] [--task <KEY>]\`. Do X once Y merged, deployed or was answered:
  \`vibem followup "<X>" --when merged:<KEY>|deployed:<KEY>[@env]|answered:<id> [--for controller]\`. What you may
  not do (others' plans, merges, settings, "needs you" points): \`vibem controller request "<what>" -d "<why>"
  --cause <c>\`, never only in your summary (c: missing_right = you should be able to, platform = a VibeMachine bug
  or gap, decision, config, other). Subtasks join their parent's lane by themselves; \`vibem task show\` prints a
  task's lane: check it before a lane request.
- Deploys, publishing, pushing anywhere, deleting data and spending money are gated: file
  \`vibem approve-request <gate> "<what>" -d "<why>"\` (gate e.g. deploy, publish); it waits for the owner and exits 0
  only when approved — never perform the action otherwise (\`--no-wait\` to go on with other work and check back).
- Work while this mode has work; then finish. Never idle, never repeat checks that cannot change, never invent work.
- No secrets in git, logs, tasks, memory or artifacts.

## Processes and resources
- One test command at a time (stop the last one first), in the foreground with a timeout. Wait for background work
  by its completion notification, \`wait $pid\` or \`vibem run|node|job wait\`, never a \`pgrep -f\`/\`sleep\` loop
  (it matches itself).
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
}

export interface HarnessInput {
  /** Effective `prompt_builder` config. */
  options: Builder;
  /** Additional instructions per layer (from the config explain; null = none). */
  extra?: { global?: string | null; project?: string | null };
  /** An owner-edited mode prompt replacing the built-in blocks (null = built-in). */
  custom?: string | null;
  /** A side run's `modes.<mode>.write_paths` (VM-112, VM-521; default: the built-in paths). */
  writePaths?: readonly string[];
  /** A side run's `modes.<mode>.max_tasks` (VM-112, VM-521; default: the built-in value). */
  maxTasks?: number;
  /** The project has full machine access (decision 67, task VM-36): every action allowed, a block says so. */
  fullAccess?: boolean;
  /** Test sessions run beside dev runs (`parallel.concurrent_test`, task VM-183): a test run's block says so. */
  concurrentTest?: boolean;
  /** Parallel test sessions (`parallel.max_test_sessions` > 1, task VM-333): a test run's block says so. */
  parallelTests?: boolean;
  /**
   * The test run's role in its pass of parallel test sessions (task VM-657): `gate` keeps the full suites and gate,
   * `tasks` gets targeted checks instead. Unset (previews, single sessions): the full gate step as before.
   */
  testRole?: 'gate' | 'tasks' | null;
  /** The pass's gate session, named to a `tasks` session (task VM-657). */
  gateRunId?: string | null;
  /** The review-queue gate (`alternation.review_gate`, VM-305; default on): off = no "end the run" line for dev runs. */
  reviewGate?: boolean;
  /** The project's environments runs may deploy (`runs_may_deploy`, VM-260): dev and test runs get a block on them. */
  deployEnvironments?: readonly { name: string; url: string | null; gated: boolean }[];
}

/** The block on environments a run may deploy itself (VM-260). */
export function deployBlock(envs: readonly { name: string; url: string | null; gated: boolean }[]): string {
  const lines = envs.map(
    (e) =>
      `- \`${e.name}\`${e.url ? ` (${e.url})` : ''}: ${e.gated ? 'gated — the owner approves each deploy; the command waits for it' : 'automatic, no approval'}`,
  );
  return `## Deploying from this run
This run may deploy these environments of the project itself:
${lines.join('\n')}
\`vibem deploy <env> --wait\` deploys the merge branch heads (\`--branch <this run's branch>\` your work: \`vibem run push\`
first) and prints the status, the URL and every health check; it exits 0 only when the deployment succeeded. Then
check the deployed app yourself (curl the URL, a browser check) and put the deployment id and what you saw in the
handoff. Deploy only what your task needs to verify; never deploy an environment that is not listed here.`;
}

/** The block of a test run beside dev runs (task VM-183). */
export const CONCURRENT_TEST_BLOCK = `## Dev runs work beside this test run
\`parallel.concurrent_test\` is on: development runs keep working and merging into \`merge_to\` while you test.
- You verify \`merge_to\` as of this run's start: \`vibem next\` and the run context offer only the tasks whose work was
  merged when it started. Tasks that reach review later wait for the next test run — leave them alone.
- Before you commit a fix, \`git pull --rebase\` the merge branch so you build on the latest work; your branch is
  merged like every other run's (a conflict becomes a merge task).
- A failure in code that changed after this run started may come from a newer merge: check \`git log\` before you
  reject a task for it.`;

/** The block of a test run that may share the review queue with other test runs (task VM-333). */
export const PARALLEL_TESTS_BLOCK = `## Other test runs share the review queue
\`parallel.max_test_sessions\` is above 1: several test runs of this project may verify the review queue at once.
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

/** Dev runs stop taking tasks at a full review queue (task VM-88): `vibem next` answers 409 `review_queue_full`. */
const REVIEW_GATE =
  ' If it answers that the review queue is full, take no new task and end the run: a test run verifies the queue first.';

function devSteps(o: Builder['dev'], reviewGate = true): HarnessBlock {
  const options: string[] = [];
  const d = DEFAULT_CONFIG.prompt_builder.dev;
  const keys = ['targeted_tests', 'verification', 'allow_e2e', 'full_gate'] as const;
  if (keys.some((k) => o[k] !== d[k])) options.push(...keys.map((k) => `prompt_builder.dev.${k}`));
  // What a dev run verifies (task VM-1031, owner 2026-12-06): what its change needs, never e2e; test runs run the
  // full suites and the e2e specs the handoffs name.
  const parts = ['Implement it with tests; its test strategy is its acceptance.'];
  parts.push(
    o.targeted_tests
      ? 'Before each commit verify only what your change needs: typecheck, the tests covering your change (the ' +
          'files and packages you touched, never the whole suite) and lint of the changed files, one test command at ' +
          'a time in the foreground.'
      : 'Before each commit typecheck and lint the changed files.',
  );
  if (o.verification === 'full') parts.push('Run the full unit suite once before you finish.');
  if (o.full_gate === 'always') {
    parts.push("Run the project's full quality gate once before you finish and fix what it finds;");
    parts.push('if you cannot, say so in the handoff.');
  } else if (o.full_gate === 'if_code_changed') {
    parts.push("If you changed code, run the project's full quality gate once before you finish and fix what it");
    parts.push('finds; if you cannot, say so in the handoff.');
  }
  if (!o.allow_e2e) {
    parts.push(
      o.full_gate === 'never'
        ? "The full quality gate and e2e/Playwright tests are the test runs' job (the run container refuses e2e)."
        : "e2e/Playwright tests are the test runs' job (the run container refuses them).",
    );
    parts.push('In the handoff list what you ran and which e2e specs the test run should cover.');
  } else {
    if (o.full_gate === 'never') parts.push('Do not run the full quality gate; test runs do.');
    parts.push('In the handoff list what you ran.');
  }
  const step3 = step(3, parts.join(' '));
  const gate = reviewGate ? REVIEW_GATE : '';
  if (!reviewGate) options.push('alternation.review_gate');
  // Dev runs keep going through the backlog (task 532): one session start pays for many tasks.
  let step6 = step(
    6,
    'Then take the next task with `vibem next` and repeat from step 2; a task whose dependencies are in review is ready too. Finish only when `vibem next` has nothing for you.' +
      gate,
  );
  if (o.max_tasks !== null) {
    if (o.max_tasks !== DEFAULT_CONFIG.prompt_builder.dev.max_tasks) options.push('prompt_builder.dev.max_tasks');
    step6 = step(
      6,
      `Then take the next task with \`vibem next\` and repeat from step 2; a task whose dependencies are in review is ready too. Finish when \`vibem next\` has nothing for you or after ${o.max_tasks} task${o.max_tasks === 1 ? '' : 's'} in this run — not earlier.` +
        gate,
    );
  }
  const text = `## This run
1. Take your task: the one in the run context below, else \`vibem next\`; \`vibem task start <KEY>\` if it is ready.
2. Read its acceptance criteria, handoff and answers, the project rules and the code you will change.
${step3}
4. Write the handoff, then \`vibem task review <KEY>\`. Never verify your own tasks or mark them done.
${OWNER_CHECK}
5. New work found on the way becomes a new task; do not widen the current one. Split a task that is clearly bigger
   than one session into subtasks (\`vibem task add … --parent <KEY>\`); the parent then waits for them and completes
   on its own — do not send it to review. A question to investigate, not code:
   \`vibem task add "<question>" --type research --for <KEY>\` (findings return in its handoff).
   Design first: \`vibem task add "<page>" --type design --for <KEY>\` (<KEY> waits).
   A backlog/ready duplicate: \`vibem task cancel <KEY> -m "<why>" --duplicate-of <KEY>\`; your task back to ready:
   \`vibem task release <KEY> -m "<why>"\`; other tasks: via the controller.
${step6}`;
  return { id: 'dev.steps', text, options };
}

/**
 * When an acceptance criterion cannot be checked in the run (task VM-113): try what the run has first, then hand the
 * check to the owner through an inbox item the task waits on — never leave it in review with a handoff only.
 */
const OWNER_CHECK = `   Cannot check an acceptance criterion in this run (host, hardware, the owner's eyes)? First try what the run has
   (Docker in the run, reachable instances, fixtures) and record each command with its error. If it still needs the
   owner: commit, then \`vibem task wait-owner <KEY> -m "<steps on this build, not main>" --verified "<what you
   checked>"\` — the item gets your pushed branch and how to test it; the answer verifies or rejects. Never leave a
   task in review with only "needs the owner/host" in the handoff.`;

function testSteps(o: Builder['test'], role?: 'gate' | 'tasks' | null): HarnessBlock {
  const options: string[] = [];
  let step1 = "1. Run the project's full test suites (unit, integration, e2e) and its quality gate.";
  if (role === 'tasks') {
    // Another session of the pass runs the full gate (VM-657).
    options.push('parallel.max_test_sessions');
    step1 = step(
      1,
      "Run targeted checks for the tasks you verify: typecheck, the unit tests of the changed files, the e2e tests the changes affect and the tasks' own integration tests. The full suites and quality gate are the gate session's.",
    );
  } else if (o.full_suite === 'when_review') {
    options.push('prompt_builder.test.full_suite');
    step1 = step(
      1,
      "When tasks wait in review, run the project's full test suites (unit, integration, e2e) and its quality gate; otherwise run the fast suites only.",
    );
  }
  // One test run verifies the whole review queue (task 532), not only the first task.
  if (o.max_tasks !== DEFAULT_CONFIG.prompt_builder.test.max_tasks) options.push('prompt_builder.test.max_tasks');
  const step2 = step(
    2,
    `Verify every task in review, up to ${o.max_tasks} in this run, in a loop: take a task with \`vibem next\`, check its acceptance criteria yourself (run it, use it, try edge cases and failure paths — reading the diff or the tests is not enough), verify or reject it (step 3), then call \`vibem next\` again. The run context lists the queue.`,
  );
  // The loop ends only on one of three conditions (task VM-511: test runs kept ending after one task).
  const step6 = step(
    6,
    `End the loop only when \`vibem next\` has no task for you, ${o.max_tasks} tasks are verified or rejected in this run, or \`vibem next\` answers \`too_late_in_run\` — never after the first task while more wait. Your run summary says which of the three ended the run and how many tasks you verified and rejected.`,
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
${OWNER_CHECK}
4. Every new problem is a bug task with steps, expected, actual and evidence: priority high for data loss, security
   holes, crashes or a broken main flow; medium for wrong behaviour with a workaround; low for cosmetics.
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
  const forbid = input.fullAccess ? [] : o[mode].forbid;
  if (input.fullAccess) out.push({ id: 'full_access', text: FULL_ACCESS_BLOCK, options: ['full_access'] });
  if (mode === 'test' && input.concurrentTest) {
    out.push({ id: 'concurrent_test', text: CONCURRENT_TEST_BLOCK, options: ['parallel.concurrent_test'] });
  }
  if (mode === 'test' && input.parallelTests) {
    out.push({ id: 'parallel_tests', text: PARALLEL_TESTS_BLOCK, options: ['parallel.max_test_sessions'] });
    if (input.testRole) {
      out.push({
        id: 'test_role',
        text: testRoleBlock(input.testRole, input.gateRunId),
        options: ['parallel.max_test_sessions'],
      });
    }
  }
  if ((mode === 'dev' || mode === 'test') && input.deployEnvironments?.length) {
    out.push({ id: 'deploy', text: deployBlock(input.deployEnvironments), options: [] });
  }
  if (forbid.length > 0) {
    out.push({
      id: 'forbid',
      text: `## Not allowed in this run\nDo not:\n${forbid.map((f) => `- ${FORBID_TEXT[f]}`).join('\n')}\nIf the task needs one of them, write the handoff and ask with \`vibem ask\`.`,
      options: [`prompt_builder.${mode}.forbid`],
    });
  }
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
  if (mode === 'test' && o.test.focus.length > 0) {
    out.push({
      id: 'focus',
      text: `## Focus\nExplore especially:\n${o.test.focus.map((f) => `- ${f}`).join('\n')}`,
      options: ['prompt_builder.test.focus'],
    });
  }
  const extras: [string, string | null | undefined, string][] = [
    ['extra.global', input.extra?.global, 'global'],
    ['extra.project', input.extra?.project, 'project'],
    [`extra.${mode}`, o[mode].extra, `${mode} runs`],
  ];
  for (const [id, text, label] of extras) {
    if (text?.trim()) {
      out.push({
        id,
        text: `## Additional instructions (${label})\n${text.trim()}`,
        options: [id === `extra.${mode}` ? `prompt_builder.${mode}.extra` : 'prompt_builder.extra'],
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
      blocks.push(devSteps(o.dev, input.reviewGate ?? true));
      if (o.dev.ui_checks === 'changed_pages') {
        blocks.push({
          id: 'ui_checks',
          text: `If you changed a web UI, check the changed pages:\n\n${UI_CHECKS}`,
          options: [],
        });
      }
    } else if (mode === 'test') {
      blocks.push(testSteps(o.test, input.parallelTests ? input.testRole : null));
      if (o.test.browser_checks === 'always') blocks.push({ id: 'ui_checks', text: UI_CHECKS, options: [] });
    } else if (mode === 'research' || mode === 'design') {
      // Side modes (VM-112, VM-521): their steps come from the side mode's harness with its paths and task limit.
      const paths = input.writePaths ?? DEFAULT_CONFIG.modes[mode].write_paths;
      blocks.push({
        id: 'steps',
        text: SIDE_MODE_HARNESS[mode]({
          writePaths: paths,
          maxTasks: input.maxTasks ?? DEFAULT_CONFIG.modes[mode].max_tasks,
        }).trimEnd(),
        options: [`modes.${mode}.write_paths`, `modes.${mode}.max_tasks`],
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
