// VM-1993 (bug hunt 2026-12-15, git): a dev run's work merged on review (per-task merge, VM-1603) never fires a
// pipeline `merge` trigger on a built-in repo: the per-task merge publishes only `task.merged`, the run-end merge then
// answers `up_to_date` (its `run.merged` is dropped by PipelineTriggers.realMerge) and the server-side update-ref
// publishes no `repo.pushed`. So "deploy after merge" pipelines stop deploying under workflow v2. Expected: SPEC §17.45.3
// `merge` fires when "a repo's merge branch moved" by VibeMachine's own merges; SPEC §6.5 "run.integrated counts the
// per-task merges, so 'deploy after merges' still fires once per run"; §17.11 "a deploy after a merge is a pipeline
// with a merged trigger".
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { BuiltinGitProvider } from '../../../../packages/master/src/git/builtin.js';
import { publishRefUpdates } from '../../../../packages/master/src/git/ref-events.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService } from '../../../../packages/master/src/pipelines/service.js';
import { PipelineTriggers } from '../../../../packages/master/src/pipelines/triggers.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv }).trim();

/** A commit on `branch` (created from `from`) adding `path`, written straight into the bare repo. */
function commitOn(dir: string, from: string, branch: string, path: string, content: string): string {
  const blob = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
    input: content,
    encoding: 'utf8',
    env: gitEnv,
  }).trim();
  const idx = join(dir, `idx-${branch.replace(/\W/g, '_')}`);
  const env = { ...gitEnv, GIT_INDEX_FILE: idx };
  execFileSync('git', ['-C', dir, 'read-tree', g(dir, 'rev-parse', `${from}^{tree}`)], { env });
  execFileSync('git', ['-C', dir, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
  const tree = execFileSync('git', ['-C', dir, 'write-tree'], { env, encoding: 'utf8' }).trim();
  const sha = g(dir, 'commit-tree', tree, '-p', g(dir, 'rev-parse', from), '-m', `add ${path}`);
  g(dir, 'update-ref', `refs/heads/${branch}`, sha);
  return sha;
}

let tmp: string;
let mdb: MasterDatabase;
let project: Project;
let provider: BuiltinGitProvider;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-merge-trigger-'));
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

describe('pipeline merge trigger and the per-task merge on review', () => {
  it('fires once for a dev run whose work merged on review', async () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const pipelines = new PipelineService({ repos: mdb.repos });
    const jobs = new JobService({ db: mdb, kinds: { only: ['pipeline_run'] } });
    const runs = new PipelineRunService({ repos: mdb.repos, pipelines, jobs, targets: {} });
    const triggers = new PipelineTriggers({ repos: mdb.repos, runs });
    const deploy = pipelines.create(
      {
        project: 'p',
        yaml: `
name: deploy-after-merge
triggers: [{type: merge, repo: workspace}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
      },
      { actor: 'owner', project: null, kind: 'owner' },
    );
    const merges = new MergeService({
      repos: mdb.repos,
      git: provider,
      tasks: new TaskService({ db: mdb, events }),
      events,
    });
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
    const task = mdb.repos.tasks.update(t.id, { status: 'in_progress' }) as Task;
    const created = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    const branch = `vibem/run-${created.id}`;
    const dir = provider.repoDir('p-workspace');
    const sha = commitOn(dir, 'main', branch, 'feature.txt', 'feature\n');
    const run = mdb.repos.runs.update(created.id, { status: 'running', branches: { workspace: branch } } as never) as Run;

    // `vibem task review` merges the task's commit into main (VM-1603) ...
    const res = await merges.integrateTask(run, task, [{ repo: 'workspace', sha }]);
    expect(res[0]?.status).toBe('fast_forward');
    expect(g(dir, 'rev-parse', 'main')).toBe(sha);
    // ... and the run ends: its run-end merge carries the leftovers (none here).
    const ended = mdb.repos.runs.update(run.id, {
      status: 'succeeded',
      commits: [{ repo: 'workspace', sha, message: 'add feature.txt' }],
    } as never) as Run;
    await merges.afterRun(ended);

    // Every event of the run goes through the pipelines' outbox consumer.
    for (const row of mdb.repos.events.list({ project_id: project.id, order: 'asc', limit: 500 } as never)) {
      triggers.onEvent(row);
    }
    const types = mdb.repos.events
      .list({ project_id: project.id, order: 'asc', limit: 500 } as never)
      .map((e) => e.type)
      .filter((x) => /merged|integrated|pushed/.test(x));
    // main moved by the run's merge: "deploy after merge" runs once (SPEC §6.5 / §17.45.3).
    expect({ events: types, deploys: mdb.repos.pipelineRuns.list(deploy.id).length }).toEqual({ events: types, deploys: 1 });
  });

  it("a webhook or poll of merge_to after a per-task merge is not reported as an outside push (repo.pushed)", async () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const merges = new MergeService({
      repos: mdb.repos,
      git: provider,
      tasks: new TaskService({ db: mdb, events }),
      events,
    });
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
    const task = mdb.repos.tasks.update(t.id, { status: 'in_progress' }) as Task;
    const created = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    const branch = `vibem/run-${created.id}`;
    const dir = provider.repoDir('p-workspace');
    const before = g(dir, 'rev-parse', 'main');
    const sha = commitOn(dir, 'main', branch, 'feature.txt', 'feature\n');
    const run = mdb.repos.runs.update(created.id, { status: 'running', branches: { workspace: branch } } as never) as Run;
    await merges.integrateTask(run, task, [{ repo: 'workspace', sha }]);
    const repo = mdb.repos.repos.list(project.id)[0]!;
    // What the push webhook (webhooks/git.ts pushed) and the poller (git-poll / git/poll.ts) do with main's move.
    const published = publishRefUpdates({ repos: mdb.repos, events }, repo, [
      { ref: 'refs/heads/main', before, after: sha },
    ], 'on the remote');
    // SPEC §17.13: "skipped when after is one of VibeMachine's own recent commits — a merge of that repo".
    expect(published).toBe(0);
  });
});
