// VM-1993 (bug hunt 2026-12-15, git): a dev run fixes tasks A and B in one commit. `vibem task review A` merges HEAD
// into merge_to (VM-1603). `vibem task review B` then finds nothing new (merge_to contains HEAD), reviews WITHOUT
// integrate, and B gets no `merged` record: test runs skip it until the run ends (VM-529) and a failed run sends it back
// to ready "work is not in the merge branch" although it is (redone work, VM-1789's symptom). Expected (SPEC §6.5): "a
// recorded or already contained sha answers up_to_date, so a repeated review is safe"; tasks merged on review are test
// work at once and a failed run "loses at most its current task".
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileAttempts, reviewInRun, type GitRun } from '../../../../packages/cli/src/review-sync.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { BuiltinGitProvider } from '../../../../packages/master/src/git/builtin.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { reopenUnmergedReview } from '../../../../packages/master/src/tasks/release.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { unmergedReview } from '../../../../packages/master/src/tasks/test-scope.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git: GitRun = (dir, args) =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', dir, ...args],
      { env: gitEnv },
      (err, stdout, stderr) =>
        resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    );
  });
const must = async (dir: string, ...args: string[]) => {
  const r = await git(dir, args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

let tmp: string;
let mdb: MasterDatabase;
let project: Project;
let provider: BuiltinGitProvider;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-review-nothing-'));
  mdb = memoryDb();
  provider = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://master:3100/' });
  await provider.createRepo({ name: 'p-workspace' });
  await provider.seedFiles({ repo: 'p-workspace', files: [{ path: 'README.md', content: '# P\n' }], message: 'seed' });
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://master:3100/git/p-workspace.git',
    merge_to: 'main',
  } as never);
});
afterEach(async () => {
  mdb.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('review of a task whose commit an earlier review of the same run merged', () => {
  it('records the task as merged, so test runs take it and a failed run keeps it', async () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const merges = new MergeService({
      repos: mdb.repos,
      git: provider,
      tasks: new TaskService({ db: mdb, events }),
      events,
    });
    const mk = (title: string) =>
      mdb.repos.tasks.update(mdb.repos.tasks.create({ project_id: project.id, title } as never).id, {
        status: 'in_progress',
      }) as Task;
    const a = mk('Task A');
    const b = mk('Task B (fixed by the same change)');
    const created = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [a.id, b.id],
    } as never);
    const branch = `vibem/run-${created.id}`;
    const run = mdb.repos.runs.update(created.id, { status: 'running', branches: { workspace: branch } } as never) as Run;

    // The run's session clone; one commit fixes both tasks.
    const ws = join(tmp, 'ws');
    await must(tmp, 'clone', '-q', provider.repoDir('p-workspace'), ws);
    await must(ws, 'checkout', '-q', '-b', branch);
    await writeFile(join(ws, 'fix.txt'), 'fixes A and B\n');
    await must(ws, 'add', 'fix.txt');
    await must(ws, 'commit', '-q', '-m', 'fix A and B');

    // `vibem task review <key>` as the CLI runs it; the master side is the real per-task merge, then `review`.
    const review = (task: Task) =>
      reviewInRun({
        git,
        repos: [{ name: 'workspace', role: 'workspace', dir: ws, track: 'main' }],
        branch,
        key: task.key,
        attempts: fileAttempts(join(ws, '.git', 'vibem-review-attempts.json')),
        out: () => undefined,
        err: () => undefined,
        review: async (integrate) => {
          const integration = integrate ? await merges.integrateTask(run, task, integrate) : [];
          mdb.repos.tasks.update(task.id, { status: 'review' });
          return { conflict: null, integration };
        },
      });
    expect(await review(a)).toBe(0);
    const head = await must(ws, 'rev-parse', 'HEAD');
    expect(await must(provider.repoDir('p-workspace'), 'rev-parse', 'main')).toBe(head);
    expect(await review(b)).toBe(0);

    // B's work is on main (the same commit). Correct: test runs are offered it now (A is) ...
    const waiting = unmergedReview(mdb.repos, project.id, Date.parse(run.created_at) + 60_000);
    expect(waiting.get(a.id) ?? null).toBeNull();
    const waitingB = waiting.get(b.id) ?? null;
    // ... and a failed run does not send it back to ready (its work is in merge_to).
    const failed = mdb.repos.runs.update(run.id, {
      status: 'failed',
      commits: [{ repo: 'workspace', sha: head, message: 'fix A and B' }],
    } as never) as Run;
    reopenUnmergedReview({ repos: mdb.repos, events }, failed, 'exit 1');
    expect({
      b_merged_record: mdb.repos.tasks.get(b.id)?.merged?.workspace?.sha ?? null,
      b_skipped_by_test_runs: waitingB,
      a_after_failed_run: mdb.repos.tasks.get(a.id)?.status,
      b_after_failed_run: mdb.repos.tasks.get(b.id)?.status,
    }).toEqual({ b_merged_record: head, b_skipped_by_test_runs: null, a_after_failed_run: 'review', b_after_failed_run: 'review' });
  });
});
