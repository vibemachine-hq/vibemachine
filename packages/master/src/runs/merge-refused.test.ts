// A run-end merge the remote refuses (task VM-2183, research VM-2178 case R3: branch protection on merge_to). The
// run's task stays in review with a "merge blocked" note and waits for a blocked merge task, so no test run verifies
// it; one inbox item names the repo, merge_to, the remote's message and the fixes; the run-log hint names only a merge
// task that exists.
import { GitProviderError, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FakeGitProvider } from '../git/fake.js';
import { TaskService } from '../tasks/service.js';
import { MergeService, mergeRefusedByRemote } from './merge.js';
import { RunLogService } from './run-log.js';

const PROTECTED = 'Gitea: Not allowed to push to protected branch main';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let tasks: TaskService;
let runLog: RunLogService;
let merges: MergeService;
let projectId: string;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  await git.createRepo({ name: 'p-workspace' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.fake/vibem/p-workspace.git',
  } as never);
  tasks = new TaskService({ db: mdb, events });
  runLog = new RunLogService({ repos: mdb.repos, events });
  merges = new MergeService({ repos: mdb.repos, git, tasks, events, runLog });
});
afterEach(() => mdb.close());

function reviewedRun(): { run: Run; taskId: string } {
  const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Add a README' } as never);
  mdb.repos.tasks.update(task.id, { status: 'review', handoff: 'done: README' } as never);
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [task.id],
  } as never);
  const run = mdb.repos.runs.update(r.id, {
    status: 'succeeded',
    ended_at: new Date().toISOString(),
    branches: { workspace: `vibem/run-${r.id}` },
    commits: [{ repo: 'workspace', sha: 'c1', message: 'docs: README' }],
  } as never) as Run;
  return { run, taskId: task.id };
}

describe('mergeRefusedByRemote (VM-2183)', () => {
  it('tells a refusal by the remote from other merge errors', () => {
    for (const m of [
      PROTECTED,
      'GitHub refused the merge (409): Repository rule violations found',
      'git push failed: remote: error: GH006: Protected branch update failed for refs/heads/main.',
      'git push failed: ! [remote rejected] main -> main (pre-receive hook declined)',
      'GitLab: You are not allowed to push into this branch (403)',
      'git push failed: remote: Permission to acme/app.git denied to vibem-bot.',
    ]) {
      expect(mergeRefusedByRemote(m), m).toBe(true);
    }
    for (const m of [
      'Gitea unreachable',
      'node offline',
      'git push failed: ! [rejected] main -> main (fetch first)',
      'git push failed: ! [rejected] main -> main (non-fast-forward)',
      'connect ETIMEDOUT: connection timed out',
    ]) {
      expect(mergeRefusedByRemote(m), m).toBe(false);
    }
  });
});

describe('a merge the remote refuses (VM-2183)', () => {
  it('leaves a task alone that a later run reworked and merged (VM-2303)', async () => {
    const { run, taskId } = reviewedRun();
    const later = reviewedRun().run;
    mdb.repos.tasks.update(taskId, {
      merged: { workspace: { sha: 'c2', at: new Date().toISOString(), run_id: later.id, base: 'main', paths: [] } },
    } as never);
    git.failWith = new GitProviderError('unauthorized', PROTECTED, 403);
    await merges.afterRun(run);
    expect(mdb.repos.tasks.get(taskId)).toMatchObject({ status: 'review', depends_on: [], handoff: 'done: README' });
  });

  it('keeps the task in review behind a blocked merge task, notes it and opens one inbox item', async () => {
    const { run, taskId } = reviewedRun();
    git.failWith = new GitProviderError('unauthorized', PROTECTED, 403);
    const [m] = await merges.afterRun(run);
    expect(m!.result).toEqual({ status: 'error', message: PROTECTED });

    // A merge task that exists, in backlog (no run starts it before the fix), names the cause and the fixes.
    const merge = mdb.repos.tasks.list(projectId).find((t) => t.type === 'merge')!;
    expect(m!.task).toBe(merge.key);
    expect(merge).toMatchObject({
      status: 'backlog',
      title: `Merge vibem/run-${run.id} into main (workspace)`,
      labels: expect.arrayContaining(['merge-blocked']),
    });
    expect(merge.description).toContain(PROTECTED);

    // The task stays in review with the note, waiting for the merge task: no test run gets it.
    const task = mdb.repos.tasks.get(taskId)!;
    expect(task.status).toBe('review');
    expect(task.depends_on).toEqual([merge.id]);
    expect(task.handoff).toMatch(/^merge blocked: workspace — the remote refused the merge of `vibem\/run-/);
    expect(task.handoff).toContain(`merge task ${merge.key}`);
    expect(task.handoff).toMatch(/done: README$/);
    expect(tasks.testableCount(projectId)).toBe(0);
    expect(tasks.next(projectId, 'test').task).toBeNull();

    // One inbox item: repo, merge_to, the remote's message and the three fixes.
    const items = mdb.repos.inbox.list({ project_id: projectId });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'health',
      status: 'open',
      title: 'P: the remote refuses merges into main of workspace',
      task_ids: [merge.id, taskId],
    });
    expect(items[0]!.context).toContain(PROTECTED);
    expect(items[0]!.context).toContain('allow the VibeMachine user');
    expect(items[0]!.context).toContain('pull-request mode');
    expect(items[0]!.context).toContain('another merge_to');
    expect(items[0]!.context).toContain('vibem repo set workspace --project p --merge-to <branch>');

    // The run log's hint names the merge task that exists.
    const entry = mdb.repos.runLog.list(run.id).find((e) => e.step === 'merge')!;
    expect(entry.state).toBe('failed');
    expect(entry.hint).toBe(`Look at merge task ${merge.key}: it says why and what to fix first.`);

    // The next refused run of the project adds to the same item, not a second one.
    const second = reviewedRun();
    await merges.afterRun(second.run);
    expect(mdb.repos.inbox.list({ project_id: projectId })).toHaveLength(1);
    expect(mdb.repos.tasks.get(second.taskId)!.status).toBe('review');
    expect(mdb.repos.tasks.get(second.taskId)!.depends_on).toHaveLength(1);
  });

  it('another merge error creates no merge task, and the hint names none', async () => {
    const { run, taskId } = reviewedRun();
    git.failWith = new GitProviderError('unavailable', 'Gitea unreachable');
    await merges.afterRun(run);
    expect(mdb.repos.tasks.list(projectId).filter((t) => t.type === 'merge')).toEqual([]);
    expect(mdb.repos.inbox.list({ project_id: projectId })).toEqual([]);
    expect(mdb.repos.tasks.get(taskId)!.depends_on).toEqual([]);
    const entry = mdb.repos.runLog.list(run.id).find((e) => e.step === 'merge')!;
    expect(entry.hint).toBe(
      `Merge the run branch vibem/run-${run.id} into main by hand, or fix the cause and start a merge run.`,
    );
  });
});
