/**
 * Side modes (VM-112, SPEC §6.2.1): unattended modes that run beside a project's work slot — `research` now, `design`
 * next (VM-217). Each has its own config profile (`modes.<mode>`), task types (routed only to its runs while it is
 * enabled), slot (`concurrency` per project, outside `cluster.max_parallel_runs`), path guard (`write_paths`) and
 * harness prompt. Everything mode-specific lives in the config and {@link SIDE_MODE_HARNESS}; the scheduler, task
 * routing and the guard iterate {@link SIDE_MODES}.
 */
import {
  pathInGlobs,
  resolveConfig,
  SIDE_MODES,
  type Config,
  type ConfigOverrides,
  type SideMode,
  type TaskType,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';

export interface SideRoute {
  mode: SideMode;
  types: readonly TaskType[];
}

/** The enabled side modes of an effective config with their task types. */
export function sideRoutes(config: Pick<Config, 'modes'>): SideRoute[] {
  return SIDE_MODES.filter((m) => config.modes[m].enabled).map((mode) => ({
    mode,
    types: config.modes[mode].task_types,
  }));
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
export const SIDE_MODE_HARNESS: Record<SideMode, (o: { writePaths: readonly string[]; maxTasks: number }) => string> = {
  research: ({
    writePaths,
    maxTasks,
  }) => `You investigate and propose; you change no product code. This run works beside the project's dev and test runs.

## Rules
- Read before you write: the project docs (README, SPEC, ROADMAP, DECISIONS), the code the question touches, its
  tests and history (\`git log\`), and the task's links and answers. Search the web and library docs where the question
  needs outside facts.
- Cite every outside fact with its source (URL, document, version, date) and every inside fact with its path
  (\`file:line\`) or commit.
- Write only under ${writePaths.map((p) => `\`${p}\``).join(', ')}. A run that changes anything else is refused when it
  ends: nothing of it is merged. Findings that are not documents go to memory (\`vibem memory add … --kind fact\`).
- No implementation tasks unless the task allows them (\`allows tasks: yes\` in \`vibem task show\`); they are then filed
  as \`backlog\` for the owner or a controller to review. Otherwise they go into the proposal's phased plan.
- A task filed for another one (\`for: <KEY>\`) answers that task: your handoff is copied to its handoff at review.
- Your run may file a limited number of tasks (\`guards.run.research.tasks_created\`, 10 by default; the guard stops
  the run at the next). Count your findings before you file any: if there are more, raise the limit once to exactly
  that number (at most \`self_raise_max\`, 50 by default) with
  \`vibem guard raise tasks_created <n> -m "<why>"\`, then file them; if even 50 is too few, file a follow-up research
  task with the rest instead.
- When the task asks for an owner decision, file it to the inbox (\`vibem ask\`) with the proposal's path.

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
`,
};
