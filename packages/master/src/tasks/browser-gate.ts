/**
 * Browser-check gate for test runs (task VM-161). A test run that verifies a UI task must leave proof that it looked at
 * the UI in a real browser: at least one `screenshot` artifact from that run, linked to the task. Without one, `verify`
 * answers 409 `browser_check_missing`. The other way through is an explicit `no_browser` with a reason. That reason is
 * written to the task history as the verify note, so the owner sees it.
 *
 * The gate is on only when the project's effective `prompt_builder.test.browser_checks` is `always` (the default).
 * Projects without a UI set it to `never`. A task counts as a UI task when one of its labels is in `UI_MARKERS`, or a
 * commit of one of the project's dev runs names the task key with a conventional-commit scope in `UI_MARKERS`
 * (`feat(web): … (VM-12)`). The master keeps no file lists of run commits, so a conventional-commit scope is the
 * signal it has.
 */
import { resolveConfig, type ConfigOverrides, type Project, type Run, type Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';

/** Task labels and commit scopes that mark a UI change. */
export const UI_MARKERS: readonly string[] = ['ui', 'web', 'frontend', 'e2e'];

/** The note prefix of a verify without a browser check (task history, run summary). */
export const NO_BROWSER_PREFIX = 'no browser check: ';

const SCOPE = /^[a-z]+(?:\(([^)]+)\))?!?:/i;

/** The conventional-commit scopes of a commit message (`feat(web,master): …` → web, master). */
export function commitScopes(message: string | undefined): string[] {
  const m = SCOPE.exec(message?.trim() ?? '');
  return m?.[1]
    ? m[1]
        .split(/[,/ ]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [];
}

/** True when the message names `key` as a whole word (`VM-16` must not match `VM-161`). */
function namesKey(message: string | undefined, key: string): boolean {
  if (!message) return false;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9-])${escaped}(?![0-9])`).test(message);
}

/** Why `task` is a UI task (a label or a commit), or null when it is not. */
export function uiReason(task: Pick<Task, 'key' | 'labels'>, devRuns: readonly Pick<Run, 'commits'>[]): string | null {
  const label = task.labels.find((l) => UI_MARKERS.includes(l.trim().toLowerCase()));
  if (label) return `label ${label}`;
  for (const run of devRuns) {
    for (const c of run.commits) {
      if (!namesKey(c.message, task.key)) continue;
      const scope = commitScopes(c.message).find((s) => UI_MARKERS.includes(s));
      if (scope) return `commit ${c.sha.slice(0, 8)} (${scope})`;
    }
  }
  return null;
}

function browserChecks(repos: Partial<Pick<Repositories, 'config'>>, project: Project): 'always' | 'never' {
  try {
    return resolveConfig({
      global: (repos.config?.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config.prompt_builder.test.browser_checks;
  } catch {
    return 'never'; // an invalid config never blocks work
  }
}

/**
 * Throws 409 `browser_check_missing` when a test run verifies a UI task without a screenshot from the run linked to
 * it. With `noBrowser` it requires a reason (400 `bad_request` otherwise) and lets the verify through. Owners, controllers and other
 * run modes are never gated.
 */
export function checkBrowserEvidence(
  repos: Pick<Repositories, 'runs'> & Partial<Pick<Repositories, 'config' | 'artifacts'>>,
  project: Project,
  run: Pick<Run, 'id' | 'mode'> | undefined,
  task: Pick<Task, 'id' | 'key' | 'labels' | 'created_at'>,
  opts: { noBrowser?: boolean | undefined; note?: string | undefined },
): void {
  if (!run || run.mode !== 'test') return;
  if (opts.noBrowser) {
    if (!opts.note?.trim()) {
      throw new HttpError(400, 'bad_request', 'no_browser needs a reason in note (-m "<why no browser check>")');
    }
    return;
  }
  if (!repos.artifacts || browserChecks(repos, project) !== 'always') return;
  const devRuns = repos.runs.list({ project_id: project.id, mode: 'dev', since: task.created_at });
  const why = uiReason(task, devRuns);
  if (!why) return;
  const shot = repos.artifacts
    .list({ run_id: run.id })
    .some((a) => a.kind === 'screenshot' && a.task_ids.includes(task.id));
  if (shot) return;
  throw new HttpError(
    409,
    'browser_check_missing',
    `${task.key} is a UI task (${why}): check it in a real browser first (skill ui-testing) and attach a screenshot ` +
      `with \`vibem artifact add <file> --kind screenshot --task ${task.key}\`. If a browser check is impossible, ` +
      `verify with --no-browser -m "<why>" (the reason is shown to the owner), or leave the task in review`,
    { task: task.key, ui: why },
  );
}
