// Per-task merge on review (task VM-1603, workflow v2, proposal VM-1592 §4.1): a dev run's review names the commit of
// each repo; the master merges it into merge_to through the project's merge queue (fast-forward, else a merge commit,
// the run branch kept), records `merged` on the task and publishes `task.merged`. Conflicts answer 409 and leave the
// task in progress; untrusted runs and pull_request repos keep the run-end path; test runs see merged tasks at once.
import type { Project, Run, Task, TaskIntegration } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/bus.js';
import { publishRefUpdates, ownMergeShas } from '../src/git/ref-events.js';
import { JobService } from '../src/jobs/index.js';
import { PipelineRunService } from '../src/pipelines/executor.js';
import { PipelineService } from '../src/pipelines/service.js';
import { PipelineTriggers } from '../src/pipelines/triggers.js';
import { FakeGitProvider } from '../src/git/index.js';
import type { ProxyPushAudit } from '../src/git/read-proxy.js';
import { gateHoldTaskTitle, MergeService } from '../src/runs/merge.js';
import { recordProxyPush, type PushedRuns } from '../src/runs/git-status.js';
import { TaskService } from '../src/tasks/service.js';
import { reopenUnmergedReview } from '../src/tasks/release.js';
import { unmergedReview } from '../src/tasks/test-scope.js';
import { memoryDb } from './db.js';

const SHA = 'a1b2c3d4e5f6';
const SHA2 = 'b2c3d4e5f6a1';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let project: Project;

async function setup(): Promise<void> {
  mdb = memoryDb();
  git = new FakeGitProvider();
  await git.createRepo({ name: 'p-workspace' });
  await git.createRepo({ name: 'p-lib' });
  await git.createRepo({ name: 'p-site' });
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  for (const [name, role, extra] of [
    ['workspace', 'workspace', {}],
    ['lib', 'code', { merge_to: 'develop' }],
    ['site', 'code', { integration: 'pull_request' }],
  ] as const) {
    mdb.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name,
      role,
      remote: `http://git.fake/vibem/p-${name}.git`,
      ...extra,
    } as never);
  }
}

function devRun(taskIds: string[] = []): Run {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return mdb.repos.runs.update(r.id, {
    status: 'running',
    branches: { workspace: `vibem/run-${r.id}`, lib: `vibem/run-${r.id}`, site: `vibem/run-${r.id}` },
    commits: [{ repo: 'workspace', sha: SHA, message: 'work' }],
  } as never) as Run;
}

/** A dev run before its end: the node sent no `branches` yet (only the run end and older nodes do, VM-1715). */
function liveDevRun(taskIds: string[] = []): Run {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return mdb.repos.runs.update(r.id, { status: 'running' } as never) as Run;
}

/** What the master's git proxy does after the agent's plain `git push` of its run branch went upstream (app.ts onPush). */
function proxyPush(run: Run, repo: string, sha: string): void {
  const audit: ProxyPushAudit = {
    run_id: run.id,
    project: project.slug,
    repo,
    updates: [{ ref: `refs/heads/vibem/run-${run.id}`, old: '0'.repeat(40), new: sha }],
    bytes: 100,
    result: 'ok',
  };
  recordProxyPush(mdb.repos.runs as unknown as PushedRuns, audit, '2026-12-12T07:59:00.000Z');
}

function startedTask(title = 'Feature'): Task {
  const t = mdb.repos.tasks.create({ project_id: project.id, title } as never);
  return mdb.repos.tasks.update(t.id, { status: 'in_progress' })!;
}

describe('MergeService.integrateTask (VM-1603)', () => {
  let events: EventBus;
  let merges: MergeService;
  let scans: string[];
  let block: boolean;
  beforeEach(async () => {
    await setup();
    events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    scans = [];
    block = false;
    merges = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      events,
      now: () => Date.parse('2026-12-12T08:00:00Z'),
      changedPaths: async (repo, _branch, sha) => [`${repo.name}/${sha.slice(0, 4)}.ts`],
      secretScan: async (_run, repo) => {
        scans.push(repo.name);
        return block ? { merge: false, message: 'a secret was found', findings: 1 } : { merge: true };
      },
    });
  });
  afterEach(() => mdb.close());

  it.each(['ssh', 'credential'])(
    'forwards the reviewed SHA to a %s merge and records it only on success (VM-1995)',
    async (kind) => {
      const repo = mdb.repos.repos.list(project.id).find((r) => r.name === 'workspace')!;
      mdb.repos.repos.update(
        repo.id,
        kind === 'ssh' ? { remote: 'ssh://git@git.example.com/p.git' } : { credential: 'GIT_REMOTE' },
      );
      const task = startedTask();
      const run = devRun([task.id]);
      git.capabilities.mergeCommit = false;
      const generic = new MergeService({
        repos: mdb.repos,
        git,
        tasks: new TaskService({ db: mdb, events }),
        events,
        nodeMerge: async (_run, _repo, input) => {
          expect(input).toMatchObject({ head: run.branches?.workspace, deleteHead: false, sha: expect.any(String) });
          return input.sha === SHA
            ? { status: 'fast_forward', sha: SHA }
            : { status: 'missing', message: 'not on the run branch' };
        },
      });
      const integrate = (sha: string) => generic.integrateTask(run, task, [{ repo: 'workspace', sha }]);
      expect(await integrate(SHA2)).toMatchObject([{ status: 'error' }]);
      expect(mdb.repos.tasks.get(task.id)?.merged?.workspace).toBeUndefined();
      expect(await integrate(SHA)).toMatchObject([{ status: 'fast_forward', sha: SHA }]);
      expect(mdb.repos.tasks.get(task.id)?.merged?.workspace?.sha).toBe(SHA);
      expect(git.merges).toEqual([]);
    },
  );

  it('leaves branch-only hosts to run end even if the head still matches at check time (VM-1995)', async () => {
    git.capabilities.mergeCommit = false;
    const task = startedTask();
    const run = devRun([task.id]);
    const ref = `p-workspace:vibem/run-${run.id}`;
    for (const tip of [SHA2, SHA]) {
      git.heads.set(ref, tip);
      git.history.set(ref, [tip, SHA]);
      expect(await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }])).toMatchObject([
        { status: 'skipped' },
      ]);
      expect(git.merges).toEqual([]);
      expect(mdb.repos.tasks.get(task.id)?.merged?.workspace).toBeUndefined();
    }
  });

  it('merges the named commit into merge_to (fast-forward or merge commit), keeps the branch, records and publishes', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: SHA2 });
    const res = await merges.integrateTask(run, task, [
      { repo: 'workspace', sha: SHA },
      { repo: 'lib', sha: SHA2 },
    ]);
    expect(res).toEqual([
      { repo: 'workspace', status: 'merged', sha: expect.any(String) },
      { repo: 'lib', status: 'fast_forward', sha: SHA2 },
    ]);
    // The commit itself, never deleting the run branch while the run goes on; the secret scan ran first.
    expect(git.merges.map((m) => [m.repo, m.head, m.base, m.sha, m.deleteHead])).toEqual([
      ['p-workspace', `vibem/run-${run.id}`, 'main', SHA, false],
      ['p-lib', `vibem/run-${run.id}`, 'develop', SHA2, false],
    ]);
    expect(git.merges[0]!.title).toBe(`Merge ${task.key} (vibem/run-${run.id}) into main`);
    expect(git.deleted).toEqual([]);
    expect(scans).toEqual(['workspace', 'lib']);
    expect(mdb.repos.tasks.get(task.id)!.merged).toEqual({
      workspace: {
        sha: SHA,
        at: '2026-12-12T08:00:00.000Z',
        run_id: run.id,
        base: 'main',
        paths: ['workspace/a1b2.ts'],
      },
      lib: { sha: SHA2, at: '2026-12-12T08:00:00.000Z', run_id: run.id, base: 'develop', paths: ['lib/b2c3.ts'] },
    });
    const [ev] = mdb.repos.events.list({ type: 'task.merged' });
    expect(ev).toMatchObject({
      task_id: task.id,
      run_id: run.id,
      summary: `${task.key} merged: workspace → main, lib → develop`,
    });
    expect((ev!.data as { repos: unknown[] }).repos).toHaveLength(2);
  });

  it('a plain git push through the proxy is enough: the run branch merges without run.branches (VM-1715)', async () => {
    const task = startedTask();
    const run = liveDevRun([task.id]);
    // No push seen yet: the error names the command that pushes and records the branch.
    const none = await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    expect(none).toEqual([{ repo: 'workspace', status: 'error', message: expect.stringContaining('vibem run push') }]);
    expect(git.merges).toEqual([]);
    proxyPush(run, 'workspace', SHA);
    const res = await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    expect(res).toEqual([{ repo: 'workspace', status: 'merged', sha: expect.any(String) }]);
    expect(git.merges.map((m) => [m.repo, m.head, m.base, m.sha])).toEqual([
      ['p-workspace', `vibem/run-${run.id}`, 'main', SHA],
    ]);
    expect(mdb.repos.tasks.get(task.id)!.merged?.workspace).toMatchObject({ sha: SHA, run_id: run.id });
  });

  it('a conflict records nothing and files no merge task; a retry merges; a recorded sha is up_to_date', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'conflict', files: ['src/a.ts'] });
    const first = await merges.integrateTask(run, task, [
      { repo: 'workspace', sha: SHA },
      { repo: 'lib', sha: SHA2 },
    ]);
    expect(first.map((r) => [r.repo, r.status])).toEqual([
      ['workspace', 'merged'],
      ['lib', 'conflict'],
    ]);
    expect(first[1]!.files).toEqual(['src/a.ts']);
    // Multi-repo: the merged repo stays recorded; no merge task.
    expect(Object.keys(mdb.repos.tasks.get(task.id)!.merged ?? {})).toEqual(['workspace']);
    expect(mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge')).toEqual([]);
    // The run resolved it: the retry merges lib only; workspace is up to date without a provider call.
    git.mergeOutcomes.delete(`p-lib:vibem/run-${run.id}`);
    const calls = git.merges.length;
    const again = await merges.integrateTask(run, mdb.repos.tasks.get(task.id)!, [
      { repo: 'workspace', sha: SHA },
      { repo: 'lib', sha: SHA2 },
    ]);
    expect(again.map((r) => [r.repo, r.status])).toEqual([
      ['workspace', 'up_to_date'],
      ['lib', 'merged'],
    ]);
    expect(git.merges.length).toBe(calls + 1);
    expect(Object.keys(mdb.repos.tasks.get(task.id)!.merged ?? {}).sort()).toEqual(['lib', 'workspace']);
    // A commit merge_to already contains (the provider says so) is recorded as merged too.
    const other = startedTask('Other');
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'up_to_date' });
    expect(await merges.integrateTask(run, other, [{ repo: 'workspace', sha: SHA2 }])).toEqual([
      { repo: 'workspace', status: 'up_to_date', sha: SHA2 },
    ]);
    expect(mdb.repos.tasks.get(other.id)!.merged?.workspace?.sha).toBe(SHA2);
  });

  it('both reviews of one commit stay testable when their run fails (VM-1997)', async () => {
    const tasks = [startedTask('A'), startedTask('B')];
    const run = devRun(tasks.map((t) => t.id));
    const input = [{ repo: 'workspace', sha: SHA }];
    for (const task of tasks) {
      await merges.integrateTask(run, task, input);
      mdb.repos.tasks.update(task.id, { status: 'review' });
      git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'up_to_date' });
    }
    const waiting = unmergedReview(mdb.repos, project.id, Date.parse(run.created_at) + 60000);
    for (const task of tasks) {
      expect(mdb.repos.tasks.get(task.id)?.merged?.workspace?.sha).toBe(SHA);
      expect(waiting.has(task.id)).toBe(false);
    }
    const failed = mdb.repos.runs.update(run.id, { status: 'failed' })!;
    expect(reopenUnmergedReview({ repos: mdb.repos, events }, failed, 'exit 1')).toEqual([]);
    for (const task of tasks) expect(mdb.repos.tasks.get(task.id)?.status).toBe('review');
  });

  it('pull_request repos, untrusted runs, a blocking secret scan and unknown repos do not merge now', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    const res = await merges.integrateTask(run, task, [
      { repo: 'site', sha: SHA },
      { repo: 'nope', sha: SHA },
    ]);
    expect(res.map((r) => [r.repo, r.status])).toEqual([
      ['site', 'skipped'],
      ['nope', 'error'],
    ]);
    expect(res[0]!.message).toContain('one pull request per run');
    block = true;
    const blocked = await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    expect(blocked).toEqual([{ repo: 'workspace', status: 'blocked', message: 'a secret was found' }]);
    block = false;
    // Untrusted input (VM-856): held for the owner, the run-end hold applies.
    const untrusted = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'From an issue',
      untrusted: true,
    } as never);
    const held = devRun([untrusted.id]);
    const r = await merges.integrateTask(held, task, [{ repo: 'workspace', sha: SHA }]);
    expect(r[0]).toMatchObject({ repo: 'workspace', status: 'held' });
    expect(r[0]!.message).toContain('held for the owner');
    expect(git.merges).toEqual([]);
    expect(mdb.repos.tasks.get(task.id)!.merged ?? null).toBeNull();
  });

  it.each(['merged', 'fast_forward'] as const)(
    'fires once on review moves (%s) and ignores their push notifications (VM-1998)',
    async (status) => {
      const pipelines = new PipelineService({ repos: mdb.repos });
      const jobs = new JobService({ db: mdb, kinds: { only: ['pipeline_run'] } });
      const runs = new PipelineRunService({ repos: mdb.repos, pipelines, jobs, targets: {} });
      const triggers = new PipelineTriggers({ repos: mdb.repos, runs });
      const deploy = pipelines.create(
        {
          project: project.slug,
          yaml: `
name: deploy
triggers: [{type: merge, repo: workspace}]
steps: [{name: deploy, target: {node: {}}, run: 'true'}]`,
        },
        { kind: 'owner', actor: 'owner', project: null },
      );
      const tasks = [startedTask('first'), startedTask('second'), startedTask('same commit')];
      const run = devRun(tasks.map((t) => t.id));
      const key = `p-workspace:vibem/run-${run.id}`;
      const repo = mdb.repos.repos.getByName(project.id, 'workspace')!;
      const tips = status === 'merged' ? ['merged-first', 'merged-second'] : [SHA, SHA2];
      for (const [index, sha] of [SHA, SHA2].entries()) {
        const tip = tips[index]!;
        git.mergeOutcomes.set(key, { status, sha: tip });
        await merges.integrateTask(run, tasks[index]!, [{ repo: 'workspace', sha }]);
        expect(
          publishRefUpdates(
            { repos: mdb.repos, events },
            repo,
            [{ ref: 'refs/heads/main', before: 'old', after: tip }],
            'remote',
          ),
        ).toBe(0);
      }
      const own = ownMergeShas(mdb.repos, repo, mdb.clock!());
      expect(own).toEqual(new Set(tips));
      expect(ownMergeShas(mdb.repos, repo, mdb.clock!() + 25 * 3600000).size).toBe(0);
      git.mergeOutcomes.set(key, { status: 'up_to_date' });
      await merges.integrateTask(run, tasks[2]!, [{ repo: 'workspace', sha: SHA2 }]);
      const ended = mdb.repos.runs.update(run.id, { status: 'succeeded' })!;
      await merges.afterRun(ended);
      for (const row of mdb.repos.events.list({ order: 'asc' })) {
        if (row.type !== 'run.integrated') expect(triggers.onEvent(row)).toHaveLength(0);
        else {
          expect(triggers.onEvent(row)).toHaveLength(1);
          expect(triggers.onEvent(row)).toHaveLength(0);
        }
      }
      const started = mdb.repos.pipelineRuns.list(deploy.id);
      expect(started).toHaveLength(1);
      expect(started[0]?.trigger).toMatchObject({ type: 'merge', sha: tips[1], ref: 'main' });
    },
  );

  it('a review already contained before this run causes no deploy (VM-1998)', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'up_to_date' });
    await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    await merges.afterRun(mdb.repos.runs.update(run.id, { status: 'succeeded' })!);
    expect(mdb.repos.events.list({ type: 'run.integrated' })).toHaveLength(0);
    expect(ownMergeShas(mdb.repos, mdb.repos.repos.getByName(project.id, 'workspace')!, mdb.clock!()).size).toBe(0);
  });

  it('the run end merges the leftovers, deletes the branch and still publishes run.integrated once', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'merged', sha: SHA2 });
    await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    const ended = mdb.repos.runs.update(run.id, { status: 'succeeded' } as never) as Run;
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'up_to_date' });
    const res = await merges.afterRun(ended);
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([['workspace', 'up_to_date']]);
    // Nothing left: the run branch is dropped although the provider kept the head it did not merge (VM-1605).
    expect(git.deleted).toEqual([{ repo: 'p-workspace', branch: `vibem/run-${run.id}`, base: 'main' }]);
    const integrated = mdb.repos.events.list({ type: 'run.integrated' });
    expect(integrated).toHaveLength(1);
    // The repo merged on review counts as landed by this run (deploy after merges fires once per run).
    expect((integrated[0]!.data as { repos: unknown[] }).repos).toEqual([
      { repo: 'workspace', base: 'main', branch: `vibem/run-${run.id}`, status: 'merged', sha: SHA2 },
    ]);
  });

  it('a run-end conflict makes only the tasks not merged on review wait for the merge task (VM-529)', async () => {
    const merged = startedTask('Merged on review');
    const late = startedTask('Reviewed without integrate');
    const run = devRun([merged.id, late.id]);
    await merges.integrateTask(run, merged, [{ repo: 'workspace', sha: SHA }]);
    for (const t of [merged, late]) mdb.repos.tasks.update(t.id, { status: 'review' });
    const ended = mdb.repos.runs.update(run.id, { status: 'succeeded' } as never) as Run;
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['x.ts'] });
    const [m] = await merges.afterRun(ended);
    const mergeTask = mdb.repos.tasks.list(project.id).find((t) => t.key === m!.task)!;
    expect(mdb.repos.tasks.get(merged.id)!.depends_on).toEqual([]);
    expect(mdb.repos.tasks.get(late.id)!.depends_on).toEqual([mergeTask.id]);
  });
});

describe('run-end merge after per-task merges (VM-1605)', () => {
  let events: EventBus;
  let paused: string[];
  let merges: MergeService;
  let clock: number;
  beforeEach(async () => {
    await setup();
    events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    paused = [];
    clock = Date.parse('2026-12-12T08:00:00Z');
    merges = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      events,
      now: () => (clock += 1_500),
      onConflict: (_run, key) => paused.push(key),
    });
  });
  afterEach(() => mdb.close());

  it('a per-task conflict pauses no lane and files no merge task; it is published for the cycle stats', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['a.ts'] });
    await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    expect(paused).toEqual([]);
    expect(mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge')).toEqual([]);
    expect(mdb.repos.events.list({ type: 'task.merge_conflict' })[0]).toMatchObject({
      task_id: task.id,
      run_id: run.id,
      data: { key: task.key, repo: 'workspace', base: 'main', files: ['a.ts'] },
    });
    git.mergeOutcomes.delete(`p-workspace:vibem/run-${run.id}`);
    await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    // Request to result, queue wait included (the fake clock ticks 1.5 s per read: request, record, result).
    expect(mdb.repos.events.list({ type: 'task.merged' })[0]!.data).toMatchObject({ waited_ms: 3_000 });
  });

  it('leftovers that conflict at the run end file the fallback merge task (lane pause as before), naming what merged', async () => {
    const merged = startedTask('Merged on review');
    const run = devRun([merged.id]);
    await merges.integrateTask(run, merged, [{ repo: 'workspace', sha: SHA }]);
    const ended = mdb.repos.runs.update(run.id, { status: 'stopped' } as never) as Run;
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['b.ts'] });
    const [m] = await merges.afterRun(ended);
    expect(paused).toEqual([m!.task]);
    const task = mdb.repos.tasks.list(project.id).find((t) => t.key === m!.task)!;
    expect(task.description).toContain(`${merged.key} merged into it on review already`);
    expect(git.deleted).toEqual([]);
  });
});

describe('test selection sees merged review tasks while the dev run goes on (VM-1603)', () => {
  beforeEach(setup);
  afterEach(() => mdb.close());

  it('unmergedReview skips a task its active run merged on review', () => {
    const a = startedTask('Merged');
    const b = startedTask('Not merged');
    const run = devRun([a.id, b.id]);
    mdb.repos.tasks.update(a.id, {
      status: 'review',
      merged: { workspace: { sha: SHA, at: '2026-12-12T08:00:00.000Z', run_id: run.id, base: 'main', paths: [] } },
    });
    mdb.repos.tasks.update(b.id, { status: 'review' });
    const now = Date.parse(run.created_at) + 60_000;
    const unmerged = unmergedReview(mdb.repos, project.id, now);
    expect([...unmerged.keys()]).toEqual([b.id]);
    // A record of another (older) run does not count for this run's newer work.
    mdb.repos.tasks.update(a.id, {
      merged: { workspace: { sha: SHA, at: '2026-12-12T08:00:00.000Z', run_id: 'other', base: 'main', paths: [] } },
    });
    expect(unmergedReview(mdb.repos, project.id, now).has(a.id)).toBe(true);
  });
});

describe('POST /tasks/:id/review with integrate (VM-1603)', () => {
  let app: FastifyInstance;
  let tokens: TokenService;
  let owner: string;
  beforeEach(async () => {
    await setup();
    tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
      // One clock for the app and the rows (merged.at vs run.created_at, VM-1608: tests run beside dev by default).
      now: mdb.clock,
    });
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  const post = async <T>(url: string, payload: object, bearer = owner) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      payload,
    });
    return { status: res.statusCode, body: res.json() as T };
  };
  type Err = { error: { code: string; message: string; details: Record<string, unknown> } };
  type Answer = Task & { integration?: TaskIntegration[] };

  it('merges, then reviews; the answer lists the integration; a test run is offered the task at once', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    const token = tokens.create({ scope: `run:${run.id}` }).secret;
    const res = await post<Answer>(`/tasks/${task.id}/review`, { integrate: [{ repo: 'workspace', sha: SHA }] }, token);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('review');
    expect(res.body.integration).toEqual([{ repo: 'workspace', status: 'merged', sha: expect.any(String) }]);
    expect(res.body.merged?.workspace).toMatchObject({ sha: SHA, run_id: run.id, base: 'main' });
    expect(git.merges.at(-1)).toMatchObject({ head: `vibem/run-${run.id}`, sha: SHA, deleteHead: false });
    // The dev run is still running; a test run gets the task.
    const tester = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'test',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const testToken = tokens.create({ scope: `run:${tester.id}` }).secret;
    const next = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/p/tasks/next?mode=test`,
      headers: { authorization: `Bearer ${testToken}` },
    });
    expect(next.statusCode).toBe(200);
    expect((next.json() as { task: Task | null }).task?.id).toBe(task.id);
  });

  it('review after a plain git push through the proxy merges without vibem run push (VM-1715)', async () => {
    const task = startedTask();
    const run = liveDevRun([task.id]);
    const token = tokens.create({ scope: `run:${run.id}` }).secret;
    proxyPush(run, 'workspace', SHA);
    const res = await post<Answer>(`/tasks/${task.id}/review`, { integrate: [{ repo: 'workspace', sha: SHA }] }, token);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('review');
    expect(res.body.integration).toEqual([{ repo: 'workspace', status: 'merged', sha: expect.any(String) }]);
    expect(git.merges.at(-1)).toMatchObject({ head: `vibem/run-${run.id}`, sha: SHA, deleteHead: false });
  });

  it('a conflict answers 409 merge_conflict with the files and leaves the task in progress; the retry reviews', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    const token = tokens.create({ scope: `run:${run.id}` }).secret;
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['src/a.ts', 'src/b.ts'] });
    const res = await post<Err>(`/tasks/${task.id}/review`, { integrate: [{ repo: 'workspace', sha: SHA }] }, token);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('merge_conflict');
    expect(res.body.error.details).toMatchObject({ repo: 'workspace', files: ['src/a.ts', 'src/b.ts'] });
    expect(res.body.error.message).toContain('review again');
    expect(mdb.repos.tasks.get(task.id)!.status).toBe('in_progress');
    git.mergeOutcomes.delete(`p-workspace:vibem/run-${run.id}`);
    const retry = await post<Answer>(
      `/tasks/${task.id}/review`,
      { integrate: [{ repo: 'workspace', sha: SHA2 }] },
      token,
    );
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('review');
  });

  it('integrate is for active dev runs; without it review works as before; a pull_request repo reviews unmerged', async () => {
    const task = startedTask();
    const bad = await post<Err>(`/tasks/${task.id}/review`, { integrate: [{ repo: 'workspace', sha: SHA }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain('active dev runs');
    expect((await post<Err>(`/tasks/${task.id}/review`, { integrate: [{ repo: 'x', sha: 'not-hex' }] })).status).toBe(
      400,
    );
    const run = devRun([task.id]);
    const token = tokens.create({ scope: `run:${run.id}` }).secret;
    const res = await post<Answer>(`/tasks/${task.id}/review`, { integrate: [{ repo: 'site', sha: SHA }] }, token);
    expect(res.status).toBe(200);
    expect(res.body.integration?.[0]).toMatchObject({ repo: 'site', status: 'skipped' });
    expect(res.body.merged ?? null).toBeNull();
    const plain = startedTask('Plain');
    const ok = await post<Answer>(`/tasks/${plain.id}/review`, {}, token);
    expect(ok.status).toBe(200);
    expect(ok.body.integration).toBeUndefined();
  });
  it('research work merges at the run end after its path guard; next brings the rules to a fresh dev run (VM-1839)', async () => {
    const question = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Compare queues',
      type: 'research',
    } as never);
    // A fresh dev run is offered the research task with the research rules.
    const fresh = liveDevRun();
    const freshToken = tokens.create({ scope: `run:${fresh.id}` }).secret;
    const offered = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/p/tasks/next`,
      headers: { authorization: `Bearer ${freshToken}` },
    });
    const body = offered.json() as { task: Task | null; rules?: string };
    expect(body.task?.id).toBe(question.id);
    expect(body.rules).toContain('# Research work');
    expect(body.rules).toContain('Write only under `docs/proposals/**`, `docs/research/**`.');
    // The run took it: its review merges nothing now, the run end does once the path guard passed.
    mdb.repos.tasks.update(question.id, { status: 'in_progress' });
    const run = devRun([question.id]);
    const token = tokens.create({ scope: `run:${run.id}` }).secret;
    const res = await post<Answer>(
      `/tasks/${question.id}/review`,
      { integrate: [{ repo: 'workspace', sha: SHA }] },
      token,
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('review');
    expect(res.body.integration).toEqual([
      {
        repo: 'workspace',
        status: 'skipped',
        message: expect.stringContaining('research work merges when the run ends'),
      },
    ]);
    expect(git.merges).toEqual([]);
    // A feature task's run gets no rules.
    const feature = mdb.repos.tasks.create({ project_id: project.id, title: 'Build it' } as never);
    mdb.repos.tasks.update(question.id, { status: 'done' });
    const plain = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/p/tasks/next`,
      headers: { authorization: `Bearer ${tokens.create({ scope: `run:${liveDevRun().id}` }).secret}` },
    });
    expect((plain.json() as { task: Task | null }).task?.id).toBe(feature.id);
    expect(plain.json()).not.toHaveProperty('rules');
  });
});

describe('the pre-merge gate on review (VM-1702)', () => {
  const gateCfg = {
    shared_paths: ['lib/'],
    max_packages: null,
    max_tasks: null,
    commands: ['pnpm test'],
  };
  let merges: MergeService;
  let commands: string[];
  beforeEach(async () => {
    await setup();
    commands = ['pnpm test'];
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    merges = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      events,
      // The fake paths are `<repo>/<sha>.ts`: the lib repo's change touches the shared area `lib/`.
      changedPaths: async (repo, _branch, sha) => [`${repo.name}/${sha.slice(0, 4)}.ts`],
      preGate: () => ({ ...gateCfg, commands }),
    });
  });
  afterEach(() => mdb.close());

  it('a change to a shared area is held, not merged; other repos merge on review as before', async () => {
    const task = startedTask();
    const run = devRun([task.id]);
    const res = await merges.integrateTask(run, task, [
      { repo: 'workspace', sha: SHA },
      { repo: 'lib', sha: SHA2 },
    ]);
    expect(res).toEqual([
      { repo: 'workspace', status: 'merged', sha: expect.any(String) },
      {
        repo: 'lib',
        status: 'held',
        message:
          'held for the pre-merge gate (shared area lib/ (1 file)); its work merges after the gate, when the run ends',
      },
    ]);
    expect(git.merges.map((m) => m.repo)).toEqual(['p-workspace']);
    expect(Object.keys(mdb.repos.tasks.get(task.id)?.merged ?? {})).toEqual(['workspace']);
  });

  it('without gate commands nothing is held', async () => {
    commands = [];
    const task = startedTask();
    const run = devRun([task.id]);
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: SHA2 });
    const res = await merges.integrateTask(run, task, [{ repo: 'lib', sha: SHA2 }]);
    expect(res).toEqual([{ repo: 'lib', status: 'fast_forward', sha: SHA2 }]);
  });
});

describe('POST /tasks/:id/pre-gate (VM-1704)', () => {
  let app: FastifyInstance;
  let tokens: TokenService;
  let owner: string;
  beforeEach(async () => {
    await setup();
    tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
      now: mdb.clock,
    });
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  const post = async <T>(url: string, payload: object, bearer = owner) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      payload,
    });
    return { status: res.statusCode, body: res.json() as T };
  };
  type Answer = { task: Task; merges: { repo: string; status: string }[]; rejected: string[] };
  type Err = { error: { code: string; message: string } };

  /** A dev run whose run-end merge the gate held (VM-1702): two review tasks waiting for the hold task. */
  function heldRun() {
    const a = mdb.repos.tasks.create({ project_id: project.id, title: 'Settings A' } as never);
    const b = mdb.repos.tasks.create({ project_id: project.id, title: 'Settings B' } as never);
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [a.id, b.id],
    } as never);
    const run = mdb.repos.runs.update(r.id, {
      status: 'succeeded',
      branches: { workspace: `vibem/run-${r.id}` },
      commits: [{ repo: 'workspace', sha: SHA, message: 'work' }],
    } as never) as Run;
    const hold = mdb.repos.tasks.create({
      project_id: project.id,
      title: gateHoldTaskTitle(run.id),
      type: 'merge',
      priority: 0,
      status: 'backlog',
      untrusted: true,
      labels: ['merge', 'pre-gate'],
    } as never);
    for (const t of [a, b]) mdb.repos.tasks.update(t.id, { status: 'review', depends_on: [hold.id] });
    return { run, hold, a, b };
  }
  const runToken = (mode: 'test' | 'dev') => {
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    return tokens.create({ scope: `run:${r.id}` }).secret;
  };

  it('a test run reports passed: the held branches merge and the hold task is done', async () => {
    const { run, hold, a } = heldRun();
    const res = await post<Answer>(
      `/tasks/${hold.key}/pre-gate`,
      { result: 'passed', tests: { passed: 812, failed: 0 } },
      runToken('test'),
    );
    expect(res.status).toBe(200);
    expect(res.body.task.status).toBe('done');
    expect(res.body.merges).toEqual([{ repo: 'workspace', base: 'main', status: 'merged' }]);
    expect(res.body.rejected).toEqual([]);
    expect(git.merges.at(-1)).toMatchObject({ head: `vibem/run-${run.id}`, base: 'main' });
    // The review tasks no longer wait: their work is on the merge branch.
    expect(mdb.repos.tasks.get(a.id)!.status).toBe('review');
    const ev = mdb.repos.events.list({ type: 'run.pre_gate' })[0]!;
    expect(ev.summary).toBe(`${hold.key}: pre-merge gate of run ${run.id}: passed (812 passed, 0 failed)`);
    // Settled: a second report is refused.
    const again = await post<Err>(`/tasks/${hold.key}/pre-gate`, { result: 'passed' });
    expect(again.status).toBe(409);
  });

  it('failed: nothing merges, the hold is cancelled, the review tasks go back with the failures', async () => {
    const { run, hold, a, b } = heldRun();
    const res = await post<Answer>(`/tasks/${hold.key}/pre-gate`, {
      result: 'failed',
      tests: { passed: 810, failed: 2 },
      failures: [
        { test: 'e2e/screens-settings.spec.ts › guard level', task: a.key, message: 'expected 1 row\nstack' },
        { test: 'packages/web/src/x.test.ts › renders' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.task.status).toBe('cancelled');
    expect(res.body.merges).toEqual([]);
    expect(res.body.rejected.sort()).toEqual([a.key, b.key].sort());
    expect(git.merges).toEqual([]);
    const backA = mdb.repos.tasks.get(a.id)!;
    expect(backA.status).toBe('ready');
    expect(backA.handoff).toContain(`It is still on \`vibem/run-${run.id}\` (workspace)`);
    expect(backA.handoff).toContain(
      'Failures of this task:\n- e2e/screens-settings.spec.ts › guard level: expected 1 row',
    );
    expect(backA.handoff).toContain('Other failures:\n- packages/web/src/x.test.ts › renders');
    expect(mdb.repos.tasks.get(b.id)!.handoff).toContain('Failures:\n- e2e/screens-settings.spec.ts › guard level');
  });

  it('tasks/next offers a test run the pending gates with the project commands (VM-1706)', async () => {
    const { run, hold } = heldRun();
    mdb.repos.tasks.update(hold.id, {
      description: 'Run … did not merge.\n\nWhy the gate applies:\n- shared area e2e/ (2 files)',
    });
    mdb.repos.projects.update(project.id, {
      config_overrides: { merge: { pre_gate: { commands: ['pnpm test', 'pnpm e2e'] } } },
    } as never);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/projects/p/tasks/next',
      headers: { authorization: `Bearer ${runToken('test')}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { task: Task | null; pre_gates?: unknown[] };
    // Its review tasks wait for the hold; the gate is the work.
    expect(body.task).toBeNull();
    expect(body.pre_gates).toEqual([
      {
        hold: hold.key,
        run_id: run.id,
        reasons: ['shared area e2e/ (2 files)'],
        repos: [{ repo: 'workspace', branch: `vibem/run-${run.id}`, base: 'main' }],
        commands: ['pnpm test', 'pnpm e2e'],
      },
    ]);
    // Dev runs are not offered gates.
    const dev = await app.inject({
      method: 'GET',
      url: '/api/v1/projects/p/tasks/next',
      headers: { authorization: `Bearer ${runToken('dev')}` },
    });
    expect(dev.json()).not.toHaveProperty('pre_gates');
  });

  it('only the owner or an active test run of the project; only on a pending gate hold', async () => {
    const { hold } = heldRun();
    for (const bearer of [
      runToken('dev'),
      tokens.create({ scope: 'controller:p' }).secret,
      tokens.create({ scope: 'controller:global' }).secret,
    ]) {
      expect((await post<Err>(`/tasks/${hold.key}/pre-gate`, { result: 'passed' }, bearer)).status).toBe(403);
    }
    const other = mdb.repos.tasks.create({ project_id: project.id, title: 'Plain' } as never);
    const res = await post<Err>(`/tasks/${other.key}/pre-gate`, { result: 'passed' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('is not a pending pre-merge gate hold');
    expect(git.merges).toEqual([]);
  });
});
