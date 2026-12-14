/**
 * Research and design work (VM-112, VM-521, SPEC §6.2.1). Since VM-1839 dev runs take research and design tasks: the
 * task's type picks the rules — `task_types.<type>` (VM-1840) holds the `write_paths` of the path guard, the run's
 * `guards` and `max_tasks`, {@link SIDE_MODE_HARNESS} the steps in the prompt. A dev run keeps one kind
 * ({@link runKind}): its first task's. Runs recorded with mode `research`/`design` before VM-1839 keep their kind's
 * rules.
 */
import {
  isSideMode,
  pathInGlobs,
  resolveConfig,
  SIDE_MODES,
  type Config,
  type ConfigOverrides,
  type SideMode,
  type TaskType,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';

/** A run's mode and tasks, what {@link runKind} reads. */
type KindRun = {
  mode: string;
  task_ids: readonly string[];
  /** A pipeline `research` step's dev run (VM-1905) follows the research rules without a task. */
  pipeline_step?: { kind?: SideMode | undefined } | null | undefined;
};

export interface SideRoute {
  mode: SideMode;
  types: readonly TaskType[];
}

/**
 * The task types with rules of their own (VM-1840: `task_types.research` and `task_types.design`, always on). Takes the
 * config for callers that read it anyway; the routes no longer depend on it.
 */
export function sideRoutes(_config?: unknown): SideRoute[] {
  return SIDE_MODES.map((mode) => ({ mode, types: [mode] }));
}

/** The side mode whose rules a task type follows (VM-1839); null = dev work. */
export function kindOfType(routes: readonly SideRoute[], type: string): SideMode | null {
  return routes.find((r) => (r.types as readonly string[]).includes(type))?.mode ?? null;
}

/**
 * A dev run's kind (VM-1839): the side mode whose rules its first task's type follows, `dev` for other work, null
 * while it holds no task. A dev run keeps its kind: it takes and starts only tasks of it, and its path guard, harness
 * rules, guards and filing rules are the kind's.
 */
export function runKind(
  routes: readonly SideRoute[],
  run: KindRun,
  taskType: (id: string) => string | undefined,
): SideMode | 'dev' | null {
  const first = run.task_ids.map(taskType).find((t) => t !== undefined);
  return first === undefined ? null : (kindOfType(routes, first) ?? 'dev');
}

/**
 * The side rules a run works under (VM-1839): a research/design run's mode (recorded before VM-1839), a pipeline
 * research step's kind (VM-1905), a dev run's side kind, else null.
 */
export function sideRulesOf(
  routes: readonly SideRoute[],
  run: KindRun,
  taskType: (id: string) => string | undefined,
): SideMode | null {
  if (isSideMode(run.mode)) return run.mode;
  if (run.mode !== 'dev') return null;
  if (run.pipeline_step?.kind) return run.pipeline_step.kind;
  const kind = runKind(routes, run, taskType);
  return kind === 'dev' ? null : kind;
}

/** {@link sideRulesOf} from the stores: the run's task types. */
export function runSideRules(
  repos: Pick<Repositories, 'tasks'>,
  run: KindRun & { project_id: string },
): SideMode | null {
  if (isSideMode(run.mode)) return run.mode;
  if (run.mode !== 'dev' || (run.task_ids.length === 0 && !run.pipeline_step?.kind)) return null;
  return sideRulesOf(sideRoutes(), run, (id) => repos.tasks.get(id)?.type);
}

/** The effective config of a project (global layer + project overrides). */
export function projectConfigOf(repos: Pick<Repositories, 'config' | 'projects'>, projectId: string): Config {
  const project = repos.projects.get(projectId);
  return resolveConfig({
    global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
    project: (project?.config_overrides ?? {}) as ConfigOverrides,
  }).config;
}

/**
 * The path guard of a side run (VM-112): changed paths (per repo) outside the mode's `write_paths`, as `repo:path`.
 * Empty = the run stayed inside its paths.
 */
export function outsideWritePaths(
  changed: Readonly<Record<string, readonly string[]>>,
  writePaths: readonly string[],
): string[] {
  return Object.entries(changed).flatMap(([repo, paths]) =>
    paths.filter((p) => !pathInGlobs(p, writePaths)).map((p) => `${repo}:${p}`),
  );
}

/** Built-in steps of each side mode's harness (after its title and the shared protocol; snapshot-tested). */
export const SIDE_MODE_HARNESS: Record<
  SideMode,
  (o: { writePaths: readonly string[]; maxTasks: number; inDev?: boolean }) => string
> = {
  research: ({
    writePaths,
    maxTasks,
    inDev,
  }) => `You investigate and propose; you change no product code.${inDev ? '' : " This run works beside the project's dev and test runs."}

## Rules
- Read before you write: the project docs (README, SPEC, ROADMAP, DECISIONS), the code the question touches, its
  tests and history (\`git log\`), and the task's links and answers. Search the web and library docs where the question
  needs outside facts.
- Cite every outside fact with its source (URL, document, version, date) and every inside fact with its path
  (\`file:line\`) or commit.
- Write only under ${writePaths.map((p) => `\`${p}\``).join(', ')}. A run that changes anything else is refused when it
  ends: nothing of it is merged. Findings that are not documents go to memory (\`vibem memory add … --kind fact\`).
- A task whose acceptance needs changes outside these paths (code, tests, other docs, removals, migrations) is still
  yours to analyse, never to work around (VM-1596): finish the analysis, file the implementation as dev tasks (type
  feature, bug or chore; \`--milestone\`, \`--acc\` criteria, \`--dep\` where order matters, your task's key in the
  description as the link back), and hand your task over with "implementation filed as <KEYS>" (then review it as
  usual). A task whose type changes to a dev type while you hold it is handed back (you get a steer).
- Commit (and push) the proposal before you file its follow-ups (VM-1656): a run stopped while filing — a guard, a
  budget, the time limit — gets only 2 minutes to wrap up, and an uncommitted proposal is lost.
- File the follow-ups your proposal needs (any type, your priority; several at once with \`vibem task bulk\`): they land
  in \`backlog\` for the owner or a controller to review — as \`ready\` only when your task allows it (\`allows tasks:
  yes\` in \`vibem task show\`).
- A task filed for another one (\`for: <KEY>\`) answers that task: your handoff is copied to its handoff at review.
- Your run may file a limited number of tasks (\`task_types.research.guards.tasks_created\`, 10 by default; past it
  \`vibem task add\` answers \`guard_exceeded\` and files nothing, the run goes on). Count your findings before you
  file any: if there are more, raise the limit once to exactly that number (at most \`self_raise_max\`, 50 by
  default) with \`vibem guard raise tasks_created <n> -m "<why>"\`, then file them; if even 50 is too few, file a
  follow-up research task with the rest instead. After a \`guard_exceeded\` stop filing and put the rest in your
  proposal and handoff.
- When the task asks for owner decisions, file one \`vibem ask\` per question (its own options, a default and
  \`--recommend\`, the proposal's path in the context); several questions share one \`--group <KEY>-<topic>\`.

## Proposal format (one Markdown file per task, named after the task key and topic)
1. **Question** — what was asked and why (link the task).
2. **Current state** — how it works today, with paths.
3. **Options** — each with trade-offs (cost, risk, effort, licence, fit with the decisions in DECISIONS.md).
4. **Recommendation** — one option and why.
5. **Phased plan** — small steps that each ship on their own.
6. **Open questions** — what only the owner can decide.
7. **Sources** — everything cited.

Hand the task over with the proposal's path and the recommendation in two sentences, then \`vibem task review\`.
Then take the next one with \`vibem next\`: at most ${maxTasks === 1 ? '1 task' : `${maxTasks} tasks`} in this run; finish when it has nothing for you.
`, // Design runs (VM-521): mockups as standalone HTML with screenshots per viewport and state; no product code.
  design: ({
    writePaths,
    maxTasks,
    inDev,
  }) => `You design pages, screens and flows that tasks need; you change no product code.${inDev ? '' : " This run works beside the\nproject's dev and test runs."}

## Inputs
- Read the project's design system first: \`docs/DESIGN.md\` (tokens, typography, components, patterns) and the
  mockups under \`docs/design/\`; reuse their tokens and components, and name every new component you need.
- The task: its description, acceptance, answers and links (\`vibem task show <KEY>\`), the task it was filed for
  (\`for: <KEY>\`) and its attachments and artifacts (\`vibem artifact ls --task <KEY>\`): screenshots, links, mockups.
- The current screen as reference, when the task changes one: build the app, start it on a free port 3101–3119 and
  screenshot the page as it is today (stop it afterwards).
- No Artifact or DesignSync tools in runs: claude.ai artifacts are not reachable from here. The reference is the
  repo export \`docs/design/mockups/\`; if the owner attached an artifact export to the task, use that too.
- A design sent back with changes: its handoff starts with the reviewer's feedback (\`Changes requested by …\`).
  Start from your previous proposal in \`docs/design/proposals/<KEY>/\` (on the merge branch), change what the
  feedback asks for, keep the rest, and say in the README what changed for each point.

## Rules
- Write only under ${writePaths.map((p) => `\`${p}\``).join(', ')}. A run that changes anything else is refused when it
  ends: nothing of it is merged. Never touch product code, tests or other docs.
- Implementation tasks your design needs (any type; several at once with \`vibem task bulk\`) land in \`backlog\` for
  the reviewer; as \`ready\` only when your task allows it (\`allows tasks: yes\`).
- A task whose acceptance also asks for code (building the screen, removals, migrations) is still yours to design,
  never to implement (VM-1596): draw it, file the implementation as dev tasks (\`--milestone\`, \`--acc\` criteria,
  \`--dep\` where order matters, the task key in the description as the link back) and say "implementation filed as
  <KEYS>" in the handoff. A task whose type changes to a dev type while you hold it is handed back (you get a steer).
- Draw every state the screen has: empty, loading, filled, error, dialogs, long and non-Latin text; at 1280 px (desktop)
  and 390 px (phone) wide, without horizontal scrolling on the phone.
- English only in the UI text. Plausible content, never real personal data.

## Output (one folder per task: \`docs/design/proposals/<KEY>/\`)
A design variant (a subtask labelled \`design-variant:<name>\`) draws its parent's design on its own: it writes to
\`docs/design/proposals/<parent KEY>/<name>/\` as its description says and never reads the other variants' folders.
1. Standalone \`*.html\` artboards that render without a server or network (inline CSS with the design tokens; no
   external fonts, scripts or images), one file per screen or state group.
2. \`README.md\`: intent, the states drawn, responsive notes, components reused and new, and open questions.
3. Screenshots of every artboard at 1280 and 390 px with the run's browser (Playwright), attached to the task with
   \`vibem artifact add <png> --task <KEY>\` (and to the task it was filed for); look at each one like a demanding
   user and fix what is cut off, overlapping or unreadable.

Commit, hand the task over (what you designed, where the files are, which questions are open), then
\`vibem task review <KEY>\` — never mark a design done yourself: the reviewer (the owner unless the project says
otherwise) approves it, which lets its implementation start, or requests changes for the next design run.
Then take the next one with \`vibem next\`: at most ${maxTasks === 1 ? '1 task' : `${maxTasks} tasks`} in this run; finish when it has nothing for you.
`,
};

/**
 * The rules of research or design work in a dev run (VM-1839): appended to the prompt of a dev run whose task is of
 * that kind, and sent with `vibem next` when a dev run gets its first such task. The steps are the kind's harness
 * ({@link SIDE_MODE_HARNESS}) with `task_types.<kind>.write_paths` and `max_tasks`.
 */
export function sideKindRules(kind: SideMode, config: Pick<Config, 'task_types'>): string {
  const what = kind === 'research' ? 'Research' : 'Design';
  const steps = SIDE_MODE_HARNESS[kind]({
    writePaths: config.task_types[kind].write_paths,
    maxTasks: config.task_types[kind].max_tasks,
    inDev: true,
  }).trimEnd();
  return (
    `# ${what} work\nYour task is a ${kind} task: this dev run follows the ${kind} rules below wherever they differ ` +
    `from the dev steps, and takes only ${kind} tasks (\`vibem next\` hands out no other). Your work merges when the ` +
    `run ends, once it stayed inside its paths.\n\n${steps}\n`
  );
}
