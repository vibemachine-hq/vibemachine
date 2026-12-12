/**
 * The flaky-test registry (task VM-1669, part of VM-1663, proposal VM-1597 §3.9). Test runs and the gate report a test
 * that failed and passed on the rerun (`POST /projects/:id/flaky-tests`, `vibem test flaky <file> <name>`); the master
 * keeps one record per test (project, file, name) with its occurrences, runs and last error.
 *
 * One task per test: the first occurrence is only recorded (it may have been a real failure, fixed since); the second
 * files a bug task (label `flaky`), later ones note it. A record already linked to an open task notes that task. A
 * linked task that was closed (done, verified, cancelled) while the test keeps flaking gets a fresh task. Before
 * filing, an open flaky-labelled task that names the test (file and name) is linked instead, so a task filed by hand
 * is not duplicated.
 *
 * Existing open flaky-labelled tasks whose title names a test file are linked once at start as file-level records
 * (name `*`): a report for a test of that file that has no record yet joins that task.
 *
 * Quarantine is the owner's (route scope `owner`): the gate still runs and reports a quarantined test but does not
 * fail on it (VM-1670).
 */
import {
  FLAKY_RUNS_KEPT,
  FLAKY_SEEN_KEPT,
  FLAKY_TASK_AT,
  type FlakyTest,
  type FlakyTestPatch,
  type FlakyTestReport,
  type FlakyTestReportResult,
  type Task,
  type TaskStatus,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { FlakyTestRow } from '../db/repositories/flaky-tests.js';
import { HttpError } from '../errors.js';
import type { TaskActor, TaskService } from './service.js';

/** The file-level record of a flaky task linked at start (the test's name was never recorded). */
export const WHOLE_FILE = '*';
export const FLAKY_LABEL = 'flaky';
const OPEN: readonly TaskStatus[] = ['backlog', 'ready', 'in_progress', 'review', 'blocked', 'waiting'];
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
const ERROR_MAX = 2_000;
/** A test file named in a task title (`e2e/screens-chat.spec.ts`, `packages/x/src/y.test.ts`). */
const TEST_FILE = /(?:[\w.@-]+\/)*[\w.@-]+\.(?:spec|test|e2e\.test|it\.test)\.[cm]?[jt]sx?\b/;

export interface FlakyTestDeps {
  repos: Pick<Repositories, 'flakyTests' | 'tasks' | 'projects'>;
  tasks: Pick<TaskService, 'create' | 'addNote'>;
}

/** `./e2e/x.spec.ts` → `e2e/x.spec.ts`; backslashes as slashes. */
export function normalizeFile(file: string): string {
  return file
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '');
}

/** The test file a task title names, if any. */
export function testFileOf(title: string): string | null {
  return TEST_FILE.exec(title)?.[0] ?? null;
}

const basename = (file: string) => file.slice(file.lastIndexOf('/') + 1);
const isOpen = (t: Task | undefined): t is Task => Boolean(t && OPEN.includes(t.status));

export function flakyTaskTitle(file: string, name: string): string {
  return `Flaky test: ${name} (${basename(file)})`.slice(0, 200);
}

export class FlakyTestService {
  constructor(private readonly deps: FlakyTestDeps) {}

  /** The API shape of a record (with its task's key). */
  view(row: FlakyTestRow): FlakyTest {
    const task = row.task_id ? this.deps.repos.tasks.get(row.task_id) : undefined;
    return {
      id: row.id,
      project_id: row.project_id,
      file: row.file,
      name: row.name,
      occurrences: row.occurrences,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      runs: row.runs ?? [],
      seen: row.seen ?? [],
      last_error: row.last_error,
      task_id: task ? task.id : null,
      task_key: task ? task.key : null,
      quarantined: row.quarantined,
      quarantined_by: row.quarantined_by,
      quarantined_at: row.quarantined_at,
      quarantine_reason: row.quarantine_reason,
    };
  }

  list(projectId: string, opts: { quarantined?: boolean | undefined } = {}): FlakyTest[] {
    const q = opts.quarantined === undefined ? {} : { quarantined: opts.quarantined };
    return this.deps.repos.flakyTests.list(projectId, q).map((r) => this.view(r));
  }

  /** One flaky occurrence: records it and opens, notes or files anew the test's one task. */
  report(projectId: string, input: FlakyTestReport, runId: string | null): FlakyTestReportResult {
    const { flakyTests, tasks } = this.deps.repos;
    const file = normalizeFile(input.file);
    const name = input.name.trim();
    if (!file) throw new HttpError(400, 'validation_failed', 'file is empty');
    if (name === WHOLE_FILE) throw new HttpError(400, 'validation_failed', 'name "*" is reserved');
    const error = input.error?.trim() ? input.error.trim().slice(0, ERROR_MAX) : null;
    const at = flakyTests.now();
    let row = flakyTests.find(projectId, file, name);
    if (!row) {
      // A file-level record linked at start: its open task is this test's task too.
      const whole = flakyTests.find(projectId, file, WHOLE_FILE);
      const wholeTask = whole?.task_id ? tasks.get(whole.task_id) : undefined;
      row = flakyTests.insert({
        project_id: projectId,
        file,
        name,
        occurrences: 0,
        runs: [],
        last_error: null,
        task_id: isOpen(wholeTask) ? wholeTask.id : null,
        quarantined: false,
        quarantined_by: null,
        quarantined_at: null,
        quarantine_reason: null,
        at,
      });
    }
    const runs = runId && !(row.runs ?? []).includes(runId) ? [...(row.runs ?? []), runId] : (row.runs ?? []);
    row = flakyTests.update(row.id, {
      occurrences: row.occurrences + 1,
      last_seen_at: at,
      runs: runs.slice(-FLAKY_RUNS_KEPT),
      seen: [...(row.seen ?? []), at].slice(-FLAKY_SEEN_KEPT),
      last_error: error ?? row.last_error,
    })!;
    const linked = row.task_id ? tasks.get(row.task_id) : undefined;
    const line = this.occurrenceLine(row, runId, error);
    if (isOpen(linked)) {
      this.deps.tasks.addNote(linked, line, SYSTEM);
      return { test: this.view(row), action: 'task_noted' };
    }
    if (row.occurrences < FLAKY_TASK_AT) return { test: this.view(row), action: 'recorded' };
    // A task filed by hand that names this test is linked instead of filing another (no duplicates).
    const named = linked ? undefined : this.openTaskNaming(projectId, file, name);
    if (named) {
      row = flakyTests.update(row.id, { task_id: named.id })!;
      this.deps.tasks.addNote(named, line, SYSTEM);
      return { test: this.view(row), action: 'task_noted' };
    }
    const task = this.deps.tasks.create(
      projectId,
      {
        title: flakyTaskTitle(file, name),
        type: 'bug',
        priority: 2,
        labels: [FLAKY_LABEL],
        source: 'test',
        description: this.description(row, linked),
        acceptance: [
          'the cause of the flake is found and fixed (or the owner quarantined the test)',
          'the test passes 5 times in a row (Playwright --repeat-each 5, vitest run 5 times)',
        ],
      },
      SYSTEM,
    );
    row = flakyTests.update(row.id, { task_id: task.id })!;
    return { test: this.view(row), action: linked ? 'task_reopened' : 'task_created' };
  }

  /** The owner's quarantine on or off; the linked open task gets a note. */
  quarantine(projectId: string, id: string, patch: FlakyTestPatch, actor: string): FlakyTest {
    const { flakyTests, tasks } = this.deps.repos;
    const row = flakyTests.get(id);
    if (!row || row.project_id !== projectId) throw HttpError.notFound('flaky test not found');
    const on = patch.quarantined;
    const next = flakyTests.update(id, {
      quarantined: on,
      quarantined_by: on ? actor : null,
      quarantined_at: on ? flakyTests.now() : null,
      quarantine_reason: on ? (patch.reason ?? null) : null,
    })!;
    const task = next.task_id ? tasks.get(next.task_id) : undefined;
    if (isOpen(task) && on !== row.quarantined) {
      const what = on
        ? `Quarantined by ${actor}${patch.reason ? `: ${patch.reason}` : ''}. The gate reports it without failing on it.`
        : `Quarantine lifted by ${actor}: the gate fails on it again.`;
      this.deps.tasks.addNote(task, `${what} (${next.file} › ${next.name})`, SYSTEM);
    }
    return this.view(next);
  }

  /**
   * Links open flaky-labelled tasks whose title names a test file as file-level records (once per task; idempotent).
   * Returns how many it linked.
   */
  linkExisting(): number {
    const { flakyTests, tasks, projects } = this.deps.repos;
    let linked = 0;
    for (const project of projects.list()) {
      for (const task of tasks.list(project.id, { status: [...OPEN] })) {
        if (!task.labels.includes(FLAKY_LABEL)) continue;
        const file = testFileOf(task.title);
        if (!file || flakyTests.byTask(task.id).length) continue;
        if (flakyTests.find(project.id, file, WHOLE_FILE)) continue;
        flakyTests.insert({
          project_id: project.id,
          file,
          name: WHOLE_FILE,
          occurrences: 1,
          runs: [],
          last_error: null,
          task_id: task.id,
          quarantined: false,
          quarantined_by: null,
          quarantined_at: null,
          quarantine_reason: null,
          at: task.created_at,
        });
        linked++;
      }
    }
    return linked;
  }

  private openTaskNaming(projectId: string, file: string, name: string): Task | undefined {
    const base = basename(file);
    return this.deps.repos.tasks
      .list(projectId, { status: [...OPEN] })
      .filter((t) => t.labels.includes(FLAKY_LABEL))
      .find((t) => {
        const text = `${t.title}\n${t.description}`;
        return text.includes(base) && text.includes(name);
      });
  }

  private occurrenceLine(row: FlakyTestRow, runId: string | null, error: string | null): string {
    const first = error ? `\n\nFirst attempt: ${error.split('\n').slice(0, 6).join('\n')}` : '';
    return (
      `Flaky again (occurrence ${row.occurrences}${runId ? `, run ${runId}` : ''}): ${row.file} › ${row.name}` +
      `${row.quarantined ? ' (quarantined)' : ''}.${first}`
    );
  }

  private description(row: FlakyTestRow, closed: Task | undefined): string {
    return [
      `\`${row.file}\` › ${row.name} failed and passed on the rerun ${row.occurrences} times ` +
        `(first ${row.first_seen_at}, last ${row.last_seen_at}).`,
      row.runs?.length ? `Runs: ${row.runs.join(', ')}.` : '',
      closed ? `It came back after ${closed.key} was ${closed.status}.` : '',
      row.last_error ? `Last first-attempt error:\n\n\`\`\`\n${row.last_error}\n\`\`\`` : '',
      'Find the cause and fix it; a test that cannot be fixed soon can be quarantined by the owner ' +
        '(`vibem test quarantine`): the gate then reports it without failing on it. Filed by the flaky-test registry ' +
        '(VM-1669).',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
}
