// Post-run merge (SPEC §6.5, task 52): merged branches, conflicts → one merge task + agent-editable merge rules,
// skipped repos and outcomes, and the merge run's prompt.
import type { Run, WorkMode } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FakeGitProvider } from '../git/fake.js';
import { PromptService } from '../prompts/service.js';
import { TaskService } from '../tasks/service.js';
import { MERGE_RULES_PROMPT, MergeService } from './merge.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let events: EventBus;
let prompts: PromptService;
let merges: MergeService;
let projectId: string;

beforeEach(async () => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  await git.createRepo({ name: 'p-workspace' });
  await git.createRepo({ name: 'p-lib' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  for (const [name, role, extra] of [
    ['workspace', 'workspace', {}],
    ['lib', 'code', { merge_to: 'develop' }],
    ['docs', 'reference', {}],
  ] as const) {
    mdb.repos.repos.create({
      project_id: projectId,
      name,
      role,
      remote: `http://git.fake/vibem/p-${name}.git`,
      ...extra,
    } as never);
  }
  prompts = new PromptService({ db: mdb, events });
  merges = new MergeService({
    repos: mdb.repos,
    git,
    tasks: new TaskService({ db: mdb, events }),
    prompts,
    events,
  });
});
afterEach(() => mdb.close());

function endedRun(status: Run['status'], repos: string[], mode: WorkMode = 'dev', taskIds: string[] = []): Run {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return mdb.repos.runs.update(r.id, {
    status,
    branches: Object.fromEntries(repos.map((n) => [n, `vibem/run-${r.id}`])),
    commits: repos.map((repo, i) => ({ repo, sha: `c${i}`, message: 'work' })),
  } as never) as Run;
}

describe('MergeService (task 52)', () => {
  it('merges every changed repo into its merge_to, deletes the run branch and reports it', async () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Feature' } as never);
    const run = endedRun('succeeded', ['workspace', 'lib', 'docs'], 'dev', [task.id]);
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: 'f1' });
    const res = await merges.afterRun(run);
    // The reference repo is never merged.
    expect(res.map((m) => [m.repo, m.base, m.result.status])).toEqual([
      ['workspace', 'main', 'merged'],
      ['lib', 'develop', 'fast_forward'],
    ]);
    expect(git.merges[0]).toEqual({
      repo: 'p-workspace',
      head: `vibem/run-${run.id}`,
      base: 'main',
      title: `Merge vibem/run-${run.id} into main (${task.key})`,
      deleteHead: true,
    });
    const evs = mdb.repos.events.list({ type: 'run.merged' }).reverse(); // newest first
    expect(evs.map((e) => e.summary)).toEqual([
      `vibem/run-${run.id} (workspace) merged into main`,
      `vibem/run-${run.id} (lib) merged into develop (fast-forward)`,
    ]);
    expect(mdb.repos.tasks.list(projectId).filter((t) => t.type === 'merge')).toEqual([]);
  });

  it('a conflict leaves merge_to alone and files one merge task (priority 0) plus the merge rules prompt', async () => {
    const run = endedRun('stopped', ['workspace']);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['src/a.ts', 'README.md'] });
    const [m] = await merges.afterRun(run);
    expect(m).toMatchObject({ result: { status: 'conflict' }, task: expect.stringMatching(/^P-\d+$/) as string });
    const [task] = mdb.repos.tasks.list(projectId).filter((t) => t.type === 'merge');
    expect(task).toMatchObject({
      key: m!.task,
      title: `Merge vibem/run-${run.id} into main (workspace)`,
      priority: 0,
      status: 'ready',
      labels: ['merge'],
    });
    expect(task!.description).toContain('- src/a.ts');
    expect(task!.description).toContain(`git merge origin/vibem/run-${run.id}`);
    expect(task!.description).toContain(`already in your session repo as \`origin/vibem/run-${run.id}\``);
    const rules = prompts.list(projectId).find((p) => p.name === MERGE_RULES_PROMPT);
    expect(rules).toMatchObject({ agent_editable: true, version: 1 });
    expect(mdb.repos.events.list({ type: 'run.merge_conflict' })[0]?.summary).toBe(
      `vibem/run-${run.id} (workspace) conflicts with main: merge task ${task!.key}`,
    );
    // The same branch again (a retry): no second task.
    await merges.afterRun(run);
    expect(mdb.repos.tasks.list(projectId).filter((t) => t.type === 'merge')).toHaveLength(1);

    // A merge run refines the rules: a new version by the run, audited as prompt.changed.
    const edited = prompts.put(
      projectId,
      MERGE_RULES_PROMPT,
      { body: `${rules!.body}- Lockfiles: regenerate with pnpm install.\n` },
      { kind: 'run', actor: 'run:01RUN', runId: '01RUN', mode: 'merge' },
    );
    expect(edited.version).toBe(2);
    expect(mdb.repos.events.list({ type: 'prompt.changed' })[0]?.summary).toMatch(/merge-rules v2/);
  });

  it('after the merge run merged a conflicting branch, that branch is deleted; other repos/bases are left (task 300)', async () => {
    const run = endedRun('succeeded', ['workspace', 'lib']);
    const branch = `vibem/run-${run.id}`;
    git.mergeOutcomes.set(`p-workspace:${branch}`, { status: 'conflict', files: ['a.ts'] });
    git.mergeOutcomes.set(`p-lib:${branch}`, { status: 'conflict', files: ['b.ts'] });
    await merges.afterRun(run);
    expect(git.deleted).toEqual([]);
    // The merge run (for the workspace task) merges its own branch into main.
    const mergeRun = endedRun('succeeded', ['workspace'], 'merge');
    await merges.afterRun(mergeRun);
    expect(git.deleted).toEqual([{ repo: 'p-workspace', branch, base: 'main' }]);
    expect(git.calls).not.toContain(`deleteMergedBranch:p-lib:${branch}->develop`);
    expect(mdb.repos.events.list({ type: 'run.merged' })[0]?.summary).toBe(
      `${branch} (workspace) is in main: branch deleted`,
    );
    // Later merges try again but the branch is gone: no second event.
    await merges.afterRun(endedRun('succeeded', ['workspace']));
    expect(git.deleted).toHaveLength(1);
    expect(mdb.repos.events.list({ type: 'run.merged' }).filter((e) => /branch deleted/.test(e.summary))).toHaveLength(
      1,
    );
  });

  it('skips failed runs, repos without commits or remotes, and records provider failures', async () => {
    const failed = endedRun('failed', ['workspace']);
    expect(await merges.afterRun(failed)).toEqual([]);
    const run = endedRun('succeeded', ['workspace']);
    mdb.repos.runs.update(run.id, { commits: [] } as never);
    expect(await merges.afterRun(run)).toEqual([]);
    const broken = endedRun('limited', ['lib']);
    git.failWith = new (await import('../git/provider.js')).GitProviderError('unavailable', 'Gitea unreachable');
    const [m] = await merges.afterRun(broken);
    expect(m!.result).toEqual({ status: 'error', message: 'Gitea unreachable' });
    expect(mdb.repos.events.list({ type: 'run.merge_failed' })).toHaveLength(1);
    expect(git.calls.filter((c) => c.startsWith('mergeBranch'))).toHaveLength(1);
  });
});
