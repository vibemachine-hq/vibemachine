/**
 * Which run takes a task type (VM-1596/VM-1617, SPEC §6.2.1): merge tasks a merge run, every other type a dev run —
 * research and design tasks too since VM-1839, by the rules of an enabled `research`/`design` entry whose `task_types`
 * list it (its `write_paths`). Pure and zod-free (the CLI's light entry uses it): clients pass the effective `modes`
 * config (`GET /projects/:id/config?effective=1`) and print or show {@link taskRouteText} next to a task's type, plus
 * {@link codeChangeHint} for research/design tasks whose text asks for code.
 */

/** The parts of a side mode's config that route task types. */
export interface SideModeRouting {
  enabled: boolean;
  task_types: readonly string[];
  write_paths: readonly string[];
}

export interface TaskRoute {
  /** The run mode: `merge` or `dev`. */
  mode: string;
  /** The rules of research or design work (VM-1839); null for other dev work and merge tasks. */
  kind: string | null;
  /** The kind's `write_paths`: all such a run may change; null for other work. */
  write_paths: readonly string[] | null;
}

/** The side modes in routing order (as `SIDE_MODES`, kept here so this file stays zod-free). */
const ROUTED_SIDE_MODES = ['research', 'design'] as const;

/** The mode that takes tasks of `type` under `modes` (a project's effective `modes` config, or a part of it). */
export function taskRoute(
  type: string,
  modes: Partial<Record<string, Partial<SideModeRouting>>> | undefined,
): TaskRoute {
  for (const mode of ROUTED_SIDE_MODES) {
    const m = modes?.[mode];
    if (m?.enabled && m.task_types?.includes(type))
      return { mode: 'dev', kind: mode, write_paths: m.write_paths ?? [] };
  }
  return { mode: type === 'merge' ? 'merge' : 'dev', kind: null, write_paths: null };
}

/** `research → dev run (research rules): writes only docs/proposals/**, docs/research/**` / `chore → dev run`. */
export function taskRouteText(type: string, route: TaskRoute): string {
  const paths = route.write_paths?.length ? `: writes only ${route.write_paths.join(', ')}` : '';
  return `${type} → ${route.mode} run${route.kind ? ` (${route.kind} rules)` : ''}${paths}`;
}

/**
 * Wording that asks for changes outside the docs a side run may write: code, removals, migrations, renames, fixes.
 * A heuristic for a hint, never a block.
 */
const CODE_CHANGE =
  /\b(remov(e|es|ed|al|ing)|delet(e|es|ed|ion|ing)|drop(s|ped|ping)?|migrat(e|es|ed|ion|ions|ing)|refactor(s|ed|ing)?|renam(e|es|ed|ing)|implement(s|ed|ing|ation)?|fix(es|ed|ing)?|code changes?|change the code|in the code)\b/i;

/**
 * The hint for a task a side run would take although its text asks for code changes (VM-1596): such a run writes only
 * its paths, so it analyses, files the implementation as dev tasks and hands over. Null when the type goes to a dev
 * or merge run or the text has no such wording.
 */
export function codeChangeHint(type: string, text: string, route: TaskRoute): string | null {
  if (!route.write_paths || !CODE_CHANGE.test(text)) return null;
  return (
    `hint: a ${type} task goes to a ${route.mode} run${route.kind ? ` of ${route.kind} work` : ''}, which writes only ` +
    `${route.write_paths.join(', ')}; the ` +
    'text asks for code changes, removals or migrations — that run files them as dev tasks; for the change itself ' +
    'use the type feature, bug or chore.'
  );
}
