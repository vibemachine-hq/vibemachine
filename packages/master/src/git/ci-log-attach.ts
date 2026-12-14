/**
 * CI-failure tasks carry the failing job's log (task VM-1382) and its check run's annotations (VM-1469): on
 * `git.ci_failed` (a filed or noted CI task, from the webhook or the provider sync) whose check links a GitHub Actions
 * job, the job's annotations (the `::error`s of its steps, e.g. one per failed e2e test; Checks: Read) and log
 * (Actions: Read) are read through the project's git provider; the log's last lines go to the task as an attachment
 * (`ci-log-<job>.txt`), the annotations and the log's highlights (failed tests, summaries, errors) into the task's
 * handoff, all redacted. Once per job: the handoff names the job it carries.
 *
 * Same tests, new run (VM-1897): when the task was filed for this job's run and an older open task already names
 * every failing test this job reports (annotations, Playwright's failed list, vitest `FAIL` lines), the new task is
 * folded into the older one: the older one gets the section as a note and the new one is cancelled as its duplicate.
 * A run folds only when the older task names the failing tests of every job the run's task carries (VM-1963); a job of
 * a folded run with tests the older task does not name reopens the run's task, whatever order the jobs arrive in.
 */
import type { EventEnvelope, Repo, Task } from '@vibem/shared';
import type { ArtifactService } from '../artifacts/service.js';
import type { Repositories } from '../db/index.js';
import type { TaskService } from '../tasks/service.js';
import { namesRun, noteTask } from './ci-failures.js';
import { actionsJobOf, CI_TAIL_DEFAULT, logHighlights, logTail } from './ci-logs.js';
import type { CheckAnnotation } from './provider.js';
import { remoteName } from './provider-sync.js';
import type { ProjectGit } from './providers.js';

/** Highlight lines a handoff section carries at most (the attachment has the tail). */
const HANDOFF_HIGHLIGHTS = 60;
/** Annotations a handoff section lists at most. */
const ANNOTATIONS_MAX = 30;

/** `error e2e/screens-chat.spec.ts:24 — e2e failed: [desktop] …: Test timeout of 810000ms exceeded.` */
export function annotationLine(a: CheckAnnotation): string {
  const where = a.path && a.path !== '.github' ? ` ${a.path}${a.line ? `:${a.line}` : ''}` : '';
  const text = [a.title, a.message].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim();
  return `${a.level}${where} — ${text.slice(0, 400)}`;
}

export interface CiLogAttachDeps {
  repos: Pick<Repositories, 'repos' | 'tasks'>;
  gitFor: Pick<ProjectGit, 'forProject'>;
  tasks: Pick<TaskService, 'handoff' | 'act'>;
  artifacts?: Pick<ArtifactService, 'attachToTask'> | undefined;
  /** The master's redactor (vault values and secret shapes). */
  redact?: (text: string) => string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export type CiLogAttachResult =
  'attached' | 'folded' | 'not_actions' | 'no_task' | 'seen' | 'no_repo' | 'unsupported' | 'no_log' | 'failed';

/** The handoff heading that marks a job's log as carried (and keeps it from being read twice). */
export const ciLogHeading = (job: string) => `## CI log of job ${job}`;

export class CiLogAttacher {
  /** Jobs read or being read by this process (a webhook and a poll may report the same failure at once). */
  private readonly jobs = new Set<string>();

  constructor(private readonly deps: CiLogAttachDeps) {}

  /** Event bus listener: `git.ci_failed` (an activity row) starts a read in the background. */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    // Activity rows without a WS type travel as `activity` with the row as data.
    if (event.type !== 'activity') return;
    const row = event.data as { type?: string; project_id?: string | null; data?: unknown } | null;
    if (row?.type !== 'git.ci_failed' || !row.project_id) return;
    void this.attach({ project_id: row.project_id, data: row.data }).catch((err: unknown) =>
      this.deps.log?.('CI log attachment failed', { err: err instanceof Error ? err.message : String(err) }),
    );
  }

  async attach(event: { project_id: string; data: unknown }): Promise<CiLogAttachResult> {
    const d = (event.data ?? {}) as {
      repo?: string;
      branch?: string;
      sha?: string;
      context?: string;
      url?: string | null;
      task_ids?: string[];
    };
    const job = actionsJobOf(d.url);
    if (!job) return 'not_actions';
    const task = d.task_ids?.[0] ? this.deps.repos.tasks.get(d.task_ids[0]) : undefined;
    if (!task) return 'no_task';
    if (this.jobs.has(job.job) || carries(task, job.job)) return 'seen';
    const repo = this.deps.repos.repos.list(event.project_id).find((r: Repo) => r.name === d.repo);
    const remote = repo ? remoteName(repo) : null;
    if (!repo || !remote) return 'no_repo';
    const git = this.deps.gitFor.forProject(event.project_id);
    if (!git.ciJobLog && !git.checkAnnotations) return 'unsupported';
    this.jobs.add(job.job);
    const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
    // Annotations first (VM-1469): they need only Checks: Read, which the CI polling has anyway.
    let annotations: CheckAnnotation[] = [];
    if (git.checkAnnotations) {
      annotations = await git.checkAnnotations(remote, job.job).catch((err: unknown) => {
        this.deps.log?.('CI annotations read failed', { job: job.job, err: why(err) });
        return [];
      });
    }
    let text: string | null = null;
    let logError: string | null = null;
    if (git.ciJobLog) {
      try {
        text = await git.ciJobLog(remote, job.job);
      } catch (err) {
        logError = why(err);
        this.deps.log?.('CI log read failed', { job: job.job, err: logError });
      }
    }
    if (text === null && annotations.length === 0) {
      this.jobs.delete(job.job); // a later failure report may try again (e.g. after the App got Actions: Read)
      return logError ? 'failed' : 'no_log';
    }
    const redact = this.deps.redact ?? ((s: string) => s);
    const name = `ci-log-${job.job}.txt`;
    const logLines: string[] = [];
    if (text !== null) {
      const { lines, tail } = logTail(text, CI_TAIL_DEFAULT);
      const shown = Math.min(lines, CI_TAIL_DEFAULT);
      const highlights = logHighlights(text).slice(0, HANDOFF_HIGHLIGHTS);
      let attached = false;
      if (this.deps.artifacts) {
        const head =
          `# CI check ${d.context ?? '?'} on ${d.branch ?? '?'}${d.sha ? ` at ${d.sha.slice(0, 12)}` : ''}\n` +
          `# ${d.url}\n# the last ${shown} of ${lines} lines (timestamps and colours removed)\n\n`;
        try {
          await this.deps.artifacts.attachToTask({
            task,
            files: [{ name, mime: 'text/plain', kind: 'file', bytes: Buffer.from(redact(`${head}${tail}\n`)) }],
            actor: 'system',
          });
          attached = true;
        } catch (err) {
          this.deps.log?.('CI log attachment failed', { job: job.job, err: why(err) });
        }
      }
      logLines.push(
        ...(highlights.length ? ['Highlights:', '```', ...highlights.map(redact), '```'] : ['No highlights found.']),
        attached
          ? `The last ${shown} lines are attached as \`${name}\` (runs on the task find it in their workspace; ` +
              `vibem artifact ls --task ${task.key}).`
          : `Last lines:\n\`\`\`\n${redact(tail.split('\n').slice(-40).join('\n'))}\n\`\`\``,
      );
    } else {
      logLines.push(
        logError ? `Log not readable: ${redact(logError).slice(0, 300)}` : 'No log yet (still running or expired).',
      );
    }
    // The task as it is now (the handoff may have changed while the log was read).
    const fresh = this.deps.repos.tasks.get(task.id) ?? task;
    let section = [
      ciLogHeading(job.job),
      ...(annotations.length
        ? [
            `Annotations (${annotations.length}):`,
            ...annotations.slice(0, ANNOTATIONS_MAX).map((a) => redact(`- ${annotationLine(a)}`)),
            ...(annotations.length > ANNOTATIONS_MAX ? [`- … ${annotations.length - ANNOTATIONS_MAX} more`] : []),
          ]
        : []),
      ...logLines,
    ].join('\n');
    const tests = failingTests(annotations, text === null ? [] : logHighlights(text));
    if (tests.length) section += `\n${FAILING_TESTS}${tests.map((t) => `\`${t}\``).join(', ')}`;
    return this.place(fresh, job.job, job.run, tests, section);
  }

  /**
   * Where a job's section goes (VM-1897, VM-1963). The run's own CI task is folded into an older open task only when
   * that task names every failing test of every job the run's task carries; a job of a run that was already folded
   * whose tests the older task does not name reopens the run's task. Jobs without failing tests found (a build error,
   * the summary job that only reports its sibling jobs) neither fold nor reopen a run.
   */
  private place(fresh: Task, job: string, run: string, tests: string[], section: string): CiLogAttachResult {
    const system = { kind: 'controller', actor: 'system' } as const;
    const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
    const foldNote = (older: Task, key: string) =>
      noteTask(
        this.deps,
        older,
        `${foldHeading(run, key)}\nFailing: ${tests.map((t) => `\`${t}\``).join(', ')}\n\n${section}`,
      );
    // A run that was folded into an older task: the run's cancelled task and that older task.
    const own = isRunTask(fresh, run) ? fresh : this.foldedRunTask(fresh, run);
    // Reopened since (a sibling job had other failures): the run's jobs go to its own task again.
    if (own && own.id !== fresh.id && isOpen(own)) return this.place(own, job, run, tests, section);
    const older = !own ? undefined : own.id === fresh.id ? this.foldTarget(own, run) : fresh;
    if (!own || !older || own.status !== 'cancelled') {
      // The run's own task (or a task that only names the run): fold it when an older task covers all of its tests.
      const carried = carriedTests(fresh.handoff ?? '');
      const into = tests.length ? this.sameTestsTask(fresh, run, [...new Set([...tests, ...carried])]) : undefined;
      if (into) {
        foldNote(into, fresh.key);
        try {
          this.deps.tasks.act(
            fresh,
            'cancel',
            system,
            `The same tests already fail in ${into.key}; the failure of run ${run} is noted there.`,
          );
          return 'folded';
        } catch (err) {
          this.deps.log?.('CI duplicate could not be cancelled', { task: fresh.key, err: why(err) });
        }
      }
      noteTask(this.deps, fresh, section);
      return 'attached';
    }
    // `fresh` is the older task, or the cancelled run task (a job whose log was read while the run was folded).
    if (!tests.length) {
      noteTask(this.deps, older, section);
      return 'attached';
    }
    if (covers(older, tests)) {
      foldNote(older, own.key);
      return 'folded';
    }
    // Failures the older task does not name: the run gets its task back.
    let reopened = own;
    try {
      reopened = this.deps.tasks.act(
        own,
        'reopen',
        system,
        `Job ${job} of run ${run} failed in tests ${older.key} does not name.`,
      );
    } catch (err) {
      this.deps.log?.('CI run task could not be reopened', { task: own.key, err: why(err) });
    }
    noteTask(
      this.deps,
      older,
      `## Run ${run} has other failures too\nJob ${job} failed in tests this task does not name; ` +
        `${own.key} was reopened for them.`,
    );
    noteTask(
      this.deps,
      reopened,
      `## Reopened: job ${job} of run ${run} has failures ${older.key} does not name\n` +
        `The run's other jobs were noted in ${older.key} (the same tests already fail there).\n\n${section}`,
    );
    return 'attached';
  }

  /** The CI task of `run` that was folded into `older` (cancelled, or reopened since), if any (VM-1963). */
  private foldedRunTask(older: Task, run: string): Task | undefined {
    if (!isOpen(older) || !(older.handoff ?? '').includes(`run ${run} (`)) return undefined;
    return this.deps.repos.tasks
      .list(older.project_id, { status: ['cancelled', ...OPEN] })
      .find((t) => isRunTask(t, run) && (older.handoff ?? '').includes(foldHeading(run, t.key)));
  }

  /** The open task the CI task of `run` was folded into, if any (VM-1963). */
  private foldTarget(own: Task, run: string): Task | undefined {
    return this.deps.repos.tasks
      .list(own.project_id, { status: [...OPEN] })
      .find((t) => t.id !== own.id && (t.handoff ?? '').includes(foldHeading(run, own.key)));
  }

  /**
   * An older open task that names every failing test, when `task` is an untouched CI task filed for this run (VM-1897).
   */
  private sameTestsTask(task: Task, run: string, tests: readonly string[]): Task | undefined {
    const untouched = task.labels.includes('ci') && (task.status === 'backlog' || task.status === 'ready');
    if (!untouched || !namesRun(task.description, run)) return undefined;
    return this.deps.repos.tasks
      .list(task.project_id, { status: [...OPEN] })
      .filter((t) => t.id !== task.id && t.created_at <= task.created_at)
      .find((t) => covers(t, tests));
  }
}

const OPEN = ['backlog', 'ready', 'in_progress', 'review', 'blocked', 'waiting'] as const;
const isOpen = (t: Task) => (OPEN as readonly string[]).includes(t.status);
/** A CI task filed for this run (its description names the run). */
const isRunTask = (t: Task, run: string) => t.labels.includes('ci') && namesRun(t.description, run);
/** The heading of a folded job's note on the older task; it names the run's cancelled task. */
const foldHeading = (run: string, key: string) =>
  `## The same tests failed again in run ${run} (${key} closed as a duplicate of this task)`;
/** The line of a job's section that lists its failing tests (VM-1963). */
const FAILING_TESTS = 'Failing tests: ';

/**
 * Does the task name every test (by file name and line: a bug filed by hand may leave out the directory)? Whole
 * identities only (VM-1967): `x.spec.ts:24` is not named by `x.spec.ts:240` nor by `my-x.spec.ts:24`.
 */
export function covers(t: Pick<Task, 'title' | 'description' | 'handoff'>, tests: readonly string[]): boolean {
  const text = `${t.title}\n${t.description}\n${t.handoff ?? ''}`;
  return tests.every((id) => namesTest(text, id));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does the text name the test `file[:line]` by its file name, with the same line when it has one? */
function namesTest(text: string, id: string): boolean {
  const name = id.slice(id.lastIndexOf('/') + 1);
  // After a line no more digits; after a file name no longer name (a mention with any line names the file).
  const end = name.includes(':') ? '(?!\\d)' : '(?![\\w@-]|\\.\\w)';
  return new RegExp(`(?<![\\w.@-])${escape(name)}${end}`).test(text);
}

/** The failing tests of the job sections a handoff carries (their `Failing tests:` lines). */
export function carriedTests(handoff: string): string[] {
  const out = new Set<string>();
  for (const line of handoff.split('\n')) {
    if (!line.startsWith(FAILING_TESTS)) continue;
    for (const m of line.matchAll(/`([^`]+)`/g)) out.add(m[1]!);
  }
  return [...out];
}

const TEST_FILE = /((?:[\w.@-]+\/)*[\w.@-]+\.(?:spec|test|e2e|it)\.[cm]?[jt]sx?)(?::(\d+))?/;

/**
 * The failing tests a job reports (VM-1897), as `file[:line]`: failure annotations on a test file, the tests in
 * Playwright's `N failed` list and vitest's `FAIL` lines. Flaky and skipped tests do not count.
 */
export function failingTests(annotations: readonly CheckAnnotation[], highlights: readonly string[]): string[] {
  const out = new Set<string>();
  const add = (m: RegExpExecArray | null) => {
    if (m) out.add(m[2] ? `${m[1]}:${m[2]}` : m[1]!);
  };
  for (const a of annotations) {
    if (a.level !== 'failure' && a.level !== 'error') continue;
    // A test file's annotation is at the failing test; others may name it in the message (Playwright's reporter).
    add(TEST_FILE.exec(TEST_FILE.test(a.path) ? `${a.path}${a.line ? `:${a.line}` : ''}` : `${a.title} ${a.message}`));
  }
  let section: string | null = null;
  for (const l of highlights) {
    const head = /^\s+\d+ (failed|flaky|interrupted|did not run|skipped)$/.exec(l);
    if (head) {
      section = head[1]!;
      continue;
    }
    if (/^\s+\d+ passed\b/.test(l) || !/^\s/.test(l)) section = null;
    if (section === 'failed' || /^\s*(FAIL|✘|×)\s/.test(l)) add(TEST_FILE.exec(l));
  }
  return [...out].sort();
}

/** Does the task already carry this job's log? */
function carries(task: Task, job: string): boolean {
  return `${task.description}\n${task.handoff ?? ''}`.includes(ciLogHeading(job));
}
