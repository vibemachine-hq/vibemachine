// Post-run merge (SPEC §6.5, task 52): merged branches, conflicts → one merge task + agent-editable merge rules,
// skipped repos and outcomes, and the merge run's prompt.
import { DEFAULT_CONFIG, RUN_MODES, type MergeBranchResult, type Repo, type Run, type WorkMode } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { LaneService } from '../lanes/index.js';
import { FakeGitProvider } from '../git/fake.js';
import { PromptService } from '../prompts/service.js';
import { releaseRunTasks, reopenUnmergedReview } from '../tasks/release.js';
import { TaskService } from '../tasks/service.js';
import {
  gateHoldTitle,
  holdTitle,
  MERGE_HOLD_GATE,
  MERGE_HOLD_OPTIONS,
  MERGE_RULES_PROMPT,
  MergeService,
} from './merge.js';
import { InboxService } from '../inbox/service.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let events: EventBus;
let prompts: PromptService;
let merges: MergeService;
let projectId: string;

beforeEach(async () => {
  // Branch cleanup looks at merge tasks updated in the last 14 days of real time (VM-1318: a fixed fake clock made the
  // cleanup tests fail once that date was 14 days old).
  mdb = memoryDb(Date.now());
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
      provider_access: true,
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

  it('a run branch that cannot be deleted after the merge is a warning: no merge task, no card (VM-3177)', async () => {
    const said = 'Gitea: can not delete default branch (403)';
    const log: { state: string; detail: string }[] = [];
    const logged = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      runLog: { record: (_id: string, e: never) => void log.push(e) } as never,
    });
    const first = endedRun('succeeded', ['workspace']);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${first.id}`, { status: 'fast_forward', sha: 'f1', cleanup: said });
    expect((await logged.afterRun(first))[0]?.result).toMatchObject({ status: 'fast_forward', cleanup: said });
    // Everything merged on review before: the run-end cleanup itself fails.
    const second = endedRun('succeeded', ['workspace']);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${second.id}`, { status: 'up_to_date' });
    git.deleteMergedBranch = () => Promise.reject(new Error(said));
    expect((await logged.afterRun(second))[0]?.result).toEqual({ status: 'up_to_date', cleanup: said });

    expect(log.map((e) => e.state)).toEqual(['warn', 'warn']);
    expect(log.every((e) => e.detail.includes(said))).toBe(true);
    expect(mdb.repos.events.list({ type: 'run.merged' })).toHaveLength(2);
    expect(mdb.repos.events.list({ type: 'run.merge_failed' })).toEqual([]);
    expect(mdb.repos.runs.get(first.id)?.stamps?.landed_repos).toEqual(['workspace']);
    expect(mdb.repos.tasks.list(projectId).filter((t) => t.type === 'merge')).toEqual([]);
    expect(mdb.repos.inbox.list({})).toEqual([]);
  });

  it('commits of every run type on its own run branch are merged after the run, the global controller too (VM-804)', async () => {
    const internal = mdb.repos.projects.create({ slug: 'gc', name: 'GC', internal: true } as never);
    await git.createRepo({ name: 'gc-workspace' });
    mdb.repos.repos.create({
      provider_access: true,
      project_id: internal.id,
      name: 'workspace',
      role: 'workspace',
      remote: 'http://git.fake/vibem/gc-workspace.git',
    } as never);
    for (const mode of RUN_MODES) {
      const run = endedRun('succeeded', ['workspace'], mode as WorkMode);
      const res = await merges.afterRun(run);
      expect(
        res.map((m) => [m.repo, m.base, m.result.status]),
        mode,
      ).toEqual([['workspace', 'main', 'merged']]);
      expect(git.merges.at(-1), mode).toMatchObject({ repo: 'p-workspace', head: `vibem/run-${run.id}` });
    }
    const gc = mdb.repos.runs.create({
      project_id: internal.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    mdb.repos.runs.update(gc.id, {
      status: 'stopped',
      branches: { workspace: `vibem/run-${gc.id}` },
      commits: [{ repo: 'workspace', sha: 'g1', message: 'notes' }],
    } as never);
    const res = await merges.afterRun(mdb.repos.runs.get(gc.id) as Run);
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([['workspace', 'merged']]);
    expect(git.merges.at(-1)).toMatchObject({ repo: 'gc-workspace', head: `vibem/run-${gc.id}` });
  });

  it('run.integrated: once per run after its merges when new commits landed; terminals say so; nothing new → none (VM-27)', async () => {
    const run = endedRun('succeeded', ['workspace', 'lib']);
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: 'f1' });
    await merges.afterRun(run);
    const evs = mdb.repos.events.list({ type: 'run.integrated' });
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({
      run_id: run.id,
      summary: 'dev run merged: workspace → main, lib → develop',
      data: {
        mode: 'dev',
        repos: [
          { repo: 'workspace', base: 'main', status: 'merged' },
          { repo: 'lib', base: 'develop', status: 'fast_forward', sha: 'f1' },
        ],
      },
    });
    // Already merged (up to date) or conflicting only: nothing landed, no event.
    const again = endedRun('succeeded', ['lib']);
    git.mergeOutcomes.set(`p-lib:vibem/run-${again.id}`, { status: 'up_to_date' });
    await merges.afterRun(again);
    const conflict = endedRun('succeeded', ['lib']);
    git.mergeOutcomes.set(`p-lib:vibem/run-${conflict.id}`, { status: 'conflict', files: ['a'] });
    await merges.afterRun(conflict);
    expect(mdb.repos.events.list({ type: 'run.integrated' })).toHaveLength(1);
    // A terminal: mode terminal, no run link.
    const T = '01M8T0000000000000000000T6';
    await merges.afterTerminal({
      id: T,
      project_id: projectId,
      node_id: 'N1',
      pushed: [{ repo: 'workspace', branch: `vibem/term-${T.toLowerCase()}`, commits: 1 }],
    });
    const term = mdb.repos.events.list({ type: 'run.integrated' })[0]!;
    expect(term.run_id ?? null).toBeNull();
    expect(term.data).toMatchObject({ mode: 'terminal', terminal_id: T });
  });

  it('a workspace terminal branch merges like a chat; no run link on its events; a conflict files a merge task (task 495)', async () => {
    const T = '01M8T0000000000000000000T5';
    const branch = `vibem/term-${T.toLowerCase()}`;
    git.mergeOutcomes.set(`p-lib:${branch}`, { status: 'conflict', files: ['src/a.ts'] });
    const res = await merges.afterTerminal({
      id: T,
      project_id: projectId,
      node_id: 'N1',
      pushed: [
        { repo: 'workspace', branch, commits: 2 },
        { repo: 'lib', branch, commits: 1 },
        { repo: 'docs', branch, commits: 0 },
      ],
    });
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([
      ['workspace', 'merged'],
      ['lib', 'conflict'],
    ]);
    const merged = mdb.repos.events.list({ type: 'run.merged' })[0]!;
    expect(merged.run_id ?? null).toBeNull();
    expect(merged.summary).toBe(`terminal ${branch} (workspace) merged into main`);
    const task = mdb.repos.tasks.list(projectId).find((t) => t.type === 'merge')!;
    expect(task.description).toContain(`Workspace terminal ${T} pushed`);
    expect(await merges.afterTerminal({ id: T, project_id: projectId, node_id: 'N1', pushed: [] })).toEqual([]);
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

  it("a conflict makes the run's review tasks wait for the merge task (VM-529)", async () => {
    const inReview = mdb.repos.tasks.create({ project_id: projectId, title: 'Done work', status: 'review' } as never);
    const left = mdb.repos.tasks.create({ project_id: projectId, title: 'Unfinished', status: 'ready' } as never);
    const run = endedRun('succeeded', ['workspace'], 'dev', [inReview.id, left.id]);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['a.ts'] });
    await merges.afterRun(run);
    const merge = mdb.repos.tasks.list(projectId).find((t) => t.type === 'merge')!;
    expect(mdb.repos.tasks.get(inReview.id)!.depends_on).toEqual([merge.id]);
    expect(mdb.repos.tasks.get(left.id)!.depends_on).toEqual([]);
    // A retry finds the open merge task: the dependency is not doubled.
    await merges.afterRun(run);
    expect(mdb.repos.tasks.get(inReview.id)!.depends_on).toEqual([merge.id]);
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

  it('a merge task whose branch is now in merge_to goes to review, never to another merge run (VM-195)', async () => {
    const run = endedRun('succeeded', ['workspace']);
    const branch = `vibem/run-${run.id}`;
    git.mergeOutcomes.set(`p-workspace:${branch}`, { status: 'conflict', files: ['a.ts'] });
    const [m] = await merges.afterRun(run);
    const task = mdb.repos.tasks.getByKey(m!.task!)!;
    expect(task.status).toBe('ready');
    const tasks = new TaskService({ db: mdb, events });
    expect(tasks.next(projectId, 'merge').task?.id).toBe(task.id);
    // The merge run resolved it but ended without `task review` (VM-128 released its task back to ready); its own
    // branch merges into main, which now contains the conflicting branch.
    await merges.afterRun(endedRun('succeeded', ['workspace'], 'merge', [task.id]));
    const settled = mdb.repos.tasks.get(task.id)!;
    expect(settled.status).toBe('review');
    expect(tasks.next(projectId, 'merge').task).toBeNull();
    expect(
      mdb.repos.events.list({ type: 'task.updated' }).some((e) => /nothing left to merge/.test(JSON.stringify(e))),
    ).toBe(true);
  });

  it('a merge task an active run still holds is left to that run (VM-195)', async () => {
    const run = endedRun('succeeded', ['workspace']);
    const branch = `vibem/run-${run.id}`;
    git.mergeOutcomes.set(`p-workspace:${branch}`, { status: 'conflict', files: ['a.ts'] });
    const [m] = await merges.afterRun(run);
    const task = mdb.repos.tasks.getByKey(m!.task!)!;
    mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
    const holder = mdb.repos.runs.create({
      project_id: projectId,
      mode: 'merge',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    mdb.repos.runs.update(holder.id, { status: 'running' } as never);
    await merges.afterRun(endedRun('succeeded', ['workspace'], 'merge'));
    expect(git.deleted).toHaveLength(1);
    expect(mdb.repos.tasks.get(task.id)!.status).toBe('in_progress');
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

describe('MergeService provider access (task 414)', () => {
  it("never merges on the provider for a repo without provider_access (another project's repo a controller added)", async () => {
    await git.createRepo({ name: 'victim-workspace' });
    mdb.repos.repos.create({
      project_id: projectId,
      name: 'loot',
      remote: 'http://git.fake/vibem/victim-workspace.git',
    });
    const run = endedRun('succeeded', ['workspace', 'loot']);
    const res = await merges.afterRun(run);
    expect(res.map((m) => m.repo)).toEqual(['workspace']);
    expect(git.merges.map((m) => m.repo)).toEqual(['p-workspace']);
  });
});

describe('MergeService node-side merges of generic remotes (task 333)', () => {
  it('repos with their own credential merge on the run node; conflicts file a merge task; no node merger → skipped', async () => {
    const gen = mdb.repos.repos.create({
      provider_access: true,
      project_id: projectId,
      name: 'gen',
      remote: 'https://github.com/o/gen.git',
      credential: 'GH',
    });
    const calls: { run: string; repo: string; head: string; base: string; deleteHead?: boolean; identity?: unknown }[] =
      [];
    let outcome: MergeBranchResult = { status: 'merged', sha: 'm1' };
    const withNode = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      // The project's commit identity (VM-1337) goes with every merge.
      identity: (id) => ({ name: `Bot of ${id === projectId ? 'p' : id}`, email: 'bot@shop.example' }),
      nodeMerge: (run: Run, repo: Repo, input) => {
        calls.push({ run: run.id, repo: repo.name, ...input });
        return Promise.resolve(outcome);
      },
    });
    const run = endedRun('succeeded', ['workspace', 'gen']);
    const res = await withNode.afterRun(run);
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([
      ['workspace', 'merged'],
      ['gen', 'merged'],
    ]);
    // The provider never sees the generic repo; the node gets it with the run branch.
    expect(git.merges.map((m) => m.repo)).toEqual(['p-workspace']);
    expect(git.merges[0]!.identity).toEqual({ name: 'Bot of p', email: 'bot@shop.example' });
    expect(calls).toEqual([
      {
        run: run.id,
        repo: 'gen',
        head: `vibem/run-${run.id}`,
        base: gen.merge_to,
        title: expect.any(String),
        deleteHead: true,
        identity: { name: 'Bot of p', email: 'bot@shop.example' },
      },
    ]);

    outcome = { status: 'conflict', files: ['x.ts'] };
    const second = endedRun('succeeded', ['gen']);
    const [m] = await withNode.afterRun(second);
    expect(m).toMatchObject({
      repo: 'gen',
      result: { status: 'conflict' },
      task: expect.stringMatching(/^P-\d+$/) as string,
    });
    expect(mdb.repos.tasks.list(projectId).find((t) => t.type === 'merge')?.title).toBe(
      `Merge vibem/run-${second.id} into main (gen)`,
    );

    // A node failure is a merge_failed event, not a thrown merge.
    const failing = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      events,
      nodeMerge: () => Promise.reject(new Error('node offline')),
    });
    const [f] = await failing.afterRun(endedRun('succeeded', ['gen']));
    expect(f?.result).toEqual({ status: 'error', message: 'node offline' });

    // Without a node merger (the default service) generic repos are left alone.
    expect(await merges.afterRun(endedRun('succeeded', ['gen']))).toEqual([]);
  });
});

describe('merge conflicts and parallel lanes (task 475)', () => {
  it('a conflict pauses the run’s lane and every lane owning a conflicting file; the finished merge task resumes them', async () => {
    const lanes = new LaneService({
      db: mdb,
      events,
      config: () => ({
        ...DEFAULT_CONFIG,
        workflow: { mode: 'direct', max_dev_runs: 3, max_merge_test_runs: 1, max_review_tasks: 15 },
      }),
    });
    const project = mdb.repos.projects.get(projectId)!;
    const t = (title: string) => mdb.repos.tasks.create({ project_id: projectId, title, status: 'ready' } as never);
    const owner = { actor: 'owner', kind: 'owner' } as const;
    const why = 'disjoint packages, no dependencies';
    const a = lanes.open(
      project,
      { name: 'Web', tasks: [t('w').key], owned_paths: ['web/**'], justification: why },
      owner,
    );
    const b = lanes.open(
      project,
      { name: 'Docs', tasks: [t('d').key], owned_paths: ['docs/**'], justification: why },
      owner,
    );
    const c = lanes.open(
      project,
      { name: 'Node', tasks: [t('n').key], owned_paths: ['node/**'], justification: why },
      owner,
    );
    const withLanes = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      onConflict: (run, task, files) => void lanes.pauseForConflict(run, task, files),
    });
    const run = endedRun('succeeded', ['workspace']);
    mdb.repos.runs.update(run.id, { lane_id: a.id });
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['web/a.ts', 'docs/x.md'] });
    const [m] = await withLanes.afterRun(mdb.repos.runs.get(run.id)!);
    const merge = mdb.repos.tasks.getByKey(m!.task!)!;
    const state = () => Object.fromEntries(lanes.openLanes(projectId).map((l) => [l.key, l.paused?.task_id ?? null]));
    expect(state()).toEqual({ A: merge.id, B: merge.id, C: null });
    expect(mdb.repos.events.list({ type: 'lane.paused' }).map((e) => e.data)).toHaveLength(2);
    expect(c.paused).toBeNull();
    // The merge run finishes the merge task: the lanes resume.
    mdb.repos.tasks.update(merge.id, { status: 'done' } as never);
    lanes.refresh(projectId, 'system');
    expect(state()).toEqual({ A: null, B: null, C: null });
    expect(mdb.repos.events.list({ type: 'lane.resumed' })).toHaveLength(2);
    expect(b.key).toBe('B');
  });
});

describe('paused lanes resume when the merge run lands (VM-480)', () => {
  function setup() {
    const lanes = new LaneService({
      db: mdb,
      events,
      config: () => ({
        ...DEFAULT_CONFIG,
        workflow: { mode: 'direct', max_dev_runs: 3, max_merge_test_runs: 1, max_review_tasks: 15 },
      }),
    });
    const project = mdb.repos.projects.get(projectId)!;
    const t = (title: string) => mdb.repos.tasks.create({ project_id: projectId, title, status: 'ready' } as never);
    const owner = { actor: 'owner', kind: 'owner' } as const;
    const why = 'disjoint packages, no dependencies';
    const a = lanes.open(
      project,
      { name: 'Web', tasks: [t('w').key], owned_paths: ['web/**'], justification: why },
      owner,
    );
    const service = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      onConflict: (run, task, files) => void lanes.pauseForConflict(run, task, files),
      onMerged: (run, bases) => void lanes.resumeMerged(run, bases),
    });
    const state = () => lanes.openLanes(projectId).find((l) => l.id === a.id)!.paused?.task_id ?? null;
    return { lanes, a, service, state };
  }
  async function conflict(service: MergeService, laneId: string | null, files = ['web/a.ts']) {
    const run = endedRun('succeeded', ['workspace']);
    if (laneId) mdb.repos.runs.update(run.id, { lane_id: laneId });
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files });
    const [m] = await service.afterRun(mdb.repos.runs.get(run.id)!);
    return mdb.repos.tasks.getByKey(m!.task!)!;
  }

  it('the merge run that took the merge task is merged into merge_to: the lane resumes while the task is in review', async () => {
    const { a, service, state } = setup();
    const merge = await conflict(service, a.id);
    expect(state()).toBe(merge.id);
    mdb.repos.tasks.update(merge.id, { status: 'review' } as never);
    const mergeRun = endedRun('succeeded', ['workspace'], 'merge', [merge.id]);
    const [m] = await service.afterRun(mergeRun);
    expect(['fast_forward', 'merged']).toContain(m!.result.status);
    expect(state()).toBeNull();
    expect(mdb.repos.tasks.get(merge.id)?.status).toBe('review');
    const [resumed] = mdb.repos.events.list({ type: 'lane.resumed' });
    expect(resumed?.summary).toBe(`lane A resumed: ${merge.key} merged into main`);
    // A run that did not work on the merge task resumes nothing.
    const again = await conflict(service, a.id);
    const [other] = await service.afterRun(endedRun('succeeded', ['workspace']));
    expect(['fast_forward', 'merged']).toContain(other!.result.status);
    expect(state()).toBe(again.id);
  });

  it('a merge run whose own merge conflicts again leaves the lane paused, on the new merge task', async () => {
    const { a, service, state } = setup();
    const merge = await conflict(service, a.id);
    const mergeRun = endedRun('succeeded', ['workspace'], 'merge', [merge.id]);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${mergeRun.id}`, { status: 'conflict', files: ['web/a.ts'] });
    const [m] = await service.afterRun(mergeRun);
    expect(m!.result.status).toBe('conflict');
    expect(m!.task).not.toBe(merge.key);
    expect(state()).toBe(mdb.repos.tasks.getByKey(m!.task!)!.id);
    expect(mdb.repos.events.list({ type: 'lane.resumed' })).toHaveLength(0);
    // A failed merge (provider error) resumes nothing either.
    const failing = endedRun('succeeded', ['workspace'], 'merge', [mdb.repos.tasks.getByKey(m!.task!)!.id]);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${failing.id}`, {
      status: 'error',
      message: 'provider down',
    } as never);
    await service.afterRun(failing).catch(() => undefined);
    expect(state()).not.toBeNull();
  });

  it('a done or cancelled merge task still resumes the lane (branch merged by hand, task cancelled)', async () => {
    const { a, lanes, service, state } = setup();
    const merge = await conflict(service, a.id);
    mdb.repos.tasks.update(merge.id, { status: 'cancelled' } as never);
    lanes.refresh(projectId, 'system');
    expect(state()).toBeNull();
  });

  it('a lane paused on its own conflict waits for it after another conflict involving it landed (VM-2042)', async () => {
    const { a, lanes, service, state } = setup();
    const lane = () => lanes.openLanes(projectId).find((l) => l.id === a.id)!;
    const own = await conflict(service, a.id);
    // A main-stream run conflicts on another file the lane owns: the lane waits for both merge tasks.
    const other = await conflict(service, null, ['web/b.ts']);
    expect(lane().paused).toMatchObject({
      task_id: own.id,
      task_ids: [own.id, other.id],
      reason: `merge conflicts: ${own.key}, ${other.key}`,
    });
    // The other conflict's merge run lands: the lane stays paused on its own conflict.
    mdb.repos.tasks.update(other.id, { status: 'review' } as never);
    await service.afterRun(endedRun('succeeded', ['workspace'], 'merge', [other.id]));
    expect(state()).toBe(own.id);
    expect(lane().paused).toMatchObject({ reason: `merge conflict: ${own.key}` });
    expect(lane().paused?.task_ids).toBeUndefined();
    expect(mdb.repos.events.list({ type: 'lane.resumed' })).toHaveLength(0);
    // Its own merge run lands: the lane resumes.
    mdb.repos.tasks.update(own.id, { status: 'review' } as never);
    await service.afterRun(endedRun('succeeded', ['workspace'], 'merge', [own.id]));
    expect(state()).toBeNull();
    expect(mdb.repos.events.list({ type: 'lane.resumed' }).map((e) => e.summary)).toEqual([
      `lane A resumed: ${own.key} merged into main`,
    ]);
  });

  it('a finished merge task of a lane waiting for two releases only that one (VM-2042)', async () => {
    const { a, lanes, service, state } = setup();
    const own = await conflict(service, a.id);
    const other = await conflict(service, null, ['web/b.ts']);
    mdb.repos.tasks.update(other.id, { status: 'cancelled' } as never);
    lanes.refresh(projectId, 'system');
    expect(state()).toBe(own.id);
    mdb.repos.tasks.update(own.id, { status: 'done' } as never);
    lanes.refresh(projectId, 'system');
    expect(state()).toBeNull();
  });

  describe('a merge run that claimed two merge tasks (VM-2365)', () => {
    /** The lane waits for two conflicts, one merge run claimed both and handed the first over. */
    async function claimed() {
      const w = setup();
      const first = await conflict(w.service, w.a.id);
      const second = await conflict(w.service, null, ['web/b.ts']);
      const branch = /vibem\/run-\w+/.exec(second.title)![0];
      const tasks = new TaskService({ db: mdb, events });
      const run = endedRun('running', ['workspace'], 'merge');
      const who = { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'merge' } as const;
      for (const t of [first, second]) tasks.act(t, 'start', who, 'started by the master', { atDispatch: true });
      const get = () => mdb.repos.tasks.get(second.id)!;
      tasks.act(mdb.repos.tasks.get(first.id)!, 'review', who, 'resolved web/a.ts');
      const end = async (status: Run['status']) => {
        const ended = mdb.repos.runs.update(run.id, { status } as never) as Run;
        releaseRunTasks({ repos: mdb.repos }, ended, status);
        const [m] = await w.service.afterRun(mdb.repos.runs.get(run.id)!);
        expect(m!.result.status).toBe('merged');
      };
      return { ...w, second, branch, tasks, who, get, end };
    }

    it.each([
      ['blocked the second for the owner', 'succeeded', 'blocked'],
      ['was stopped before the second', 'stopped', 'ready'],
    ] as const)('%s: the lane stays paused on it until it lands', async (_what, status, left) => {
      const { second, branch, tasks, who, get, end, state, service } = await claimed();
      if (left === 'blocked') tasks.act(get(), 'block', who, 'the owner has to choose a side');
      git.deleteOutcomes.set(`p-workspace:${branch}`, 'not_merged');
      await end(status);
      expect(get().status).toBe(left);
      expect(state()).toBe(second.id);
      expect(mdb.repos.events.list({ type: 'lane.resumed' })).toHaveLength(0);
      // The next merge run resolves it: the lane resumes.
      mdb.repos.tasks.update(second.id, { status: 'review' } as never);
      await service.afterRun(endedRun('succeeded', ['workspace'], 'merge', [second.id]));
      expect(state()).toBeNull();
    });

    it('waiting for the owner’s check counts as landed, waiting on another task does not', async () => {
      const { second, branch, get, end, state, lanes, a } = await claimed();
      git.deleteOutcomes.set(`p-workspace:${branch}`, 'not_merged');
      const request = mdb.repos.tasks.create({ project_id: projectId, title: 'request' } as never);
      mdb.repos.tasks.update(second.id, { status: 'waiting', waiting_on: request.id } as never);
      await end('succeeded');
      expect(state()).toBe(second.id);
      const item = mdb.repos.inbox.create({
        project_id: projectId,
        type: 'owner_task',
        title: 'Owner check needed',
        created_by: 'system',
      } as never);
      mdb.repos.tasks.update(get().id, { status: 'waiting', waiting_on: item.id } as never);
      lanes.resumeMerged({ project_id: projectId, task_ids: [second.id] }, ['main']);
      expect(lanes.openLanes(projectId).find((l) => l.id === a.id)!.paused).toBeNull();
    });

    it('a conflict it merged without handing the task over resumes the lane too (VM-195)', async () => {
      const { get, end, state } = await claimed();
      await end('stopped');
      expect(get().status).toBe('review');
      expect(state()).toBeNull();
    });
  });
});

describe('a lost merge run does not leave its lane paused (VM-632)', () => {
  function setup() {
    const lanes = new LaneService({
      db: mdb,
      events,
      config: () => ({
        ...DEFAULT_CONFIG,
        workflow: { mode: 'direct', max_dev_runs: 3, max_merge_test_runs: 1, max_review_tasks: 15 },
      }),
    });
    const project = mdb.repos.projects.get(projectId)!;
    const t = (title: string) => mdb.repos.tasks.create({ project_id: projectId, title, status: 'ready' } as never);
    const owner = { actor: 'owner', kind: 'owner' } as const;
    const a = lanes.open(
      project,
      { name: 'Web', tasks: [t('w').key], owned_paths: ['web/**'], justification: 'disjoint' },
      owner,
    );
    const service = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      onConflict: (run, task, files) => void lanes.pauseForConflict(run, task, files),
      onMerged: (run, bases) => void lanes.resumeMerged(run, bases),
    });
    const state = () => lanes.openLanes(projectId).find((l) => l.id === a.id)!.paused?.task_id ?? null;
    const view = () => lanes.list(project).find((l) => l.id === a.id)!;
    return { lanes, a, service, state, view };
  }
  async function conflictTask(service: MergeService, laneId: string) {
    const run = endedRun('succeeded', ['workspace']);
    mdb.repos.runs.update(run.id, { lane_id: laneId });
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: ['web/a.ts'] });
    const [m] = await service.afterRun(mdb.repos.runs.get(run.id)!);
    return mdb.repos.tasks.getByKey(m!.task!)!;
  }
  /** A merge run that moved the merge task to review and was then lost (node restart), as in VM-628. */
  function lostAfterReview(mergeId: string): Run {
    mdb.repos.tasks.update(mergeId, { status: 'review', handoff: 'resolved web/a.ts: kept both sides' } as never);
    const run = endedRun('lost', [], 'merge', [mergeId]);
    reopenUnmergedReview({ repos: mdb.repos, events }, run, 'the node restarted; the session is gone');
    return run;
  }

  it('the merge task goes back to ready with a note; the next merge run merges it and the lane resumes', async () => {
    const { a, service, state, view } = setup();
    const merge = await conflictTask(service, a.id);
    const lost = lostAfterReview(merge.id);
    const back = mdb.repos.tasks.get(merge.id)!;
    expect(back.status).toBe('ready');
    expect(back.handoff).toMatch(new RegExp(`^Back from review: run ${lost.id} ended lost \\(the node restarted`));
    expect(back.handoff).toContain('resolved web/a.ts: kept both sides');
    expect(back.attempts).toBe(merge.attempts);
    // Still paused, but not stuck: the next merge run picks the ready task.
    expect(state()).toBe(merge.id);
    expect(view().stuck).toBeUndefined();
    const next = new TaskService({ db: mdb, events }).next(projectId, 'merge', {});
    expect(next.task?.id).toBe(merge.id);
    // That run resolves it and its branch lands: the lane resumes.
    mdb.repos.tasks.update(merge.id, { status: 'review' } as never);
    const [m] = await service.afterRun(endedRun('succeeded', ['workspace'], 'merge', [merge.id]));
    expect(['fast_forward', 'merged']).toContain(m!.result.status);
    expect(state()).toBeNull();
  });

  it('a lane paused on a merge task no run works on is stuck; a merge run without work reports it', async () => {
    const { a, lanes, service, view } = setup();
    const merge = await conflictTask(service, a.id);
    // In review, its merge run lost without the reopen (as before VM-632): stuck.
    mdb.repos.tasks.update(merge.id, { status: 'review' } as never);
    const lost = endedRun('lost', [], 'merge', [merge.id]);
    expect(view().stuck).toBe(`its run was lost (${merge.key} in review)`);
    // An active run holding it: not stuck.
    const active = endedRun('running', [], 'merge', [merge.id]);
    expect(view().stuck).toBeUndefined();
    mdb.repos.runs.update(active.id, { status: 'failed' } as never);
    // Runs are newest first: the failed one is the last that held it.
    expect(view().stuck).toBe(`its run failed (${merge.key} in review)`);
    expect(lost.status).toBe('lost');
    expect(lanes.pausedSummary(projectId)).toBe(
      `lane A paused on ${merge.key} (review; stuck: its run failed (${merge.key} in review))`,
    );
    const tasks = new TaskService({ db: mdb, events, pausedLanes: (id) => lanes.pausedSummary(id) });
    const next = tasks.next(projectId, 'merge', { explain: true });
    expect(next.task).toBeNull();
    expect(next.reason).toContain(`lane A paused on ${merge.key} (review; stuck: its run failed`);
    // Dev runs are not told.
    expect(tasks.next(projectId, 'dev', { explain: true }).reason ?? '').not.toContain('paused on');
    // Ready: the next merge run picks it up, not stuck.
    mdb.repos.tasks.update(merge.id, { status: 'ready' } as never);
    expect(view().stuck).toBeUndefined();
  });
});

describe('secret scan before the merge (task VM-1133)', () => {
  it('a block keeps the branch unmerged (merge_failed); merging again with the allowed findings merges it', async () => {
    const calls: { repo: string; branch: string; allow: readonly string[] }[] = [];
    const scanned = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      secretScan: async (_run, repo, branch, allow) => {
        calls.push({ repo: repo.name, branch, allow });
        return repo.name === 'workspace' && allow.length === 0
          ? { merge: false, message: 'blocked by the secret scan: 1 finding', findings: 1 }
          : { merge: true, note: 'clean (2 commits)' };
      },
    });
    const run = endedRun('succeeded', ['workspace', 'lib']);
    const res = await scanned.afterRun(run);
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([
      ['workspace', 'blocked'],
      ['lib', 'merged'],
    ]);
    expect(git.merges.map((m) => m.repo)).toEqual(['p-lib']);
    expect(mdb.repos.events.list({ type: 'run.merge_failed' })[0]?.summary).toBe(
      `vibem/run-${run.id} (workspace) could not be merged into main: blocked by the secret scan: 1 finding`,
    );

    const again = await scanned.mergeAgain(run.id, 'workspace', ['c0:.env:generic-api-key:1']);
    expect(again.map((m) => [m.repo, m.result.status])).toEqual([['workspace', 'merged']]);
    expect(git.merges.map((m) => m.repo)).toEqual(['p-lib', 'p-workspace']);
    expect(calls.at(-1)).toEqual({
      repo: 'workspace',
      branch: `vibem/run-${run.id}`,
      allow: ['c0:.env:generic-api-key:1'],
    });
    expect(await scanned.mergeAgain('01M97Z0000000000000000NONE', 'workspace', [])).toEqual([]);
  });

  it('a scan that could not run is a warning in the run log, never ok (VM-3180)', async () => {
    const log: { state: string; detail: string }[] = [];
    const make = (secretScan: NonNullable<ConstructorParameters<typeof MergeService>[0]['secretScan']>) =>
      new MergeService({
        repos: mdb.repos,
        git,
        tasks: new TaskService({ db: mdb, events }),
        prompts,
        events,
        secretScan,
        runLog: { record: (_id: string, e: never) => void log.push(e) } as never,
      });
    const services = [
      make(async () => ({ merge: true, note: 'SCAN clean' })),
      make(async () => ({ merge: true, note: 'SCAN could not run', scanned: false })),
      make(() => Promise.reject(new Error('SCAN broke'))),
    ];
    const states = () => log.splice(0).flatMap((e) => (e.detail.includes('SCAN') ? [e.state] : []));
    for (const service of services) await service.afterRun(endedRun('succeeded', ['workspace']));
    expect(states()).toEqual(['ok', 'warn', 'warn']);
    // The same for a merge on review.
    for (const service of services) {
      const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Feature' } as never);
      const run = endedRun('running', ['workspace'], 'dev', [task.id]);
      await service.integrateTask(run, task, [{ repo: 'workspace', sha: 'c0' }]);
    }
    expect(states()).toEqual(['ok', 'warn', 'warn']);
  });
});

describe('held merges of runs that worked on untrusted input (VM-856)', () => {
  type Card = { project_id: string; title: string; context: string; task_ids: string[] };
  let cards: Card[];
  let held: MergeService;

  beforeEach(() => {
    cards = [];
    held = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      hold: (c) => cards.push(c),
      diffStat: async (repo) => ` src/${repo.name}.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)`,
    });
  });

  function untrustedTask() {
    return mdb.repos.tasks.create({
      project_id: projectId,
      title: 'Crash on empty playlist',
      source: 'external:gitea',
      untrusted: true,
      external_url: 'https://gitea.example.com/acme/shop/issues/7',
      trust_approved_by: 'owner',
    });
  }
  function answer(card: Card, option: string, text?: string) {
    return held.afterHoldAnswer({
      type: 'approval',
      gate: 'untrusted_merge',
      project_id: card.project_id,
      title: card.title,
      context: card.context,
      answer: { option, by: 'owner', at: new Date().toISOString(), ...(text ? { text } : {}) },
    } as never);
  }

  it('a run on an untrusted task is not merged: a hold task, a card with diff, gate results and sources', async () => {
    const t = untrustedTask();
    mdb.repos.tasks.update(t.id, { status: 'review', handoff: 'Fixed. vitest packages/lib: 12 passed. Gate: green.' });
    const run = endedRun('succeeded', ['workspace', 'lib'], 'dev', [t.id]);
    const res = await held.afterRun(run);
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([
      ['workspace', 'held'],
      ['lib', 'held'],
    ]);
    expect(git.merges).toEqual([]);
    const hold = mdb.repos.tasks.getByKey(res[0]!.task!)!;
    expect(hold).toMatchObject({ type: 'merge', status: 'backlog', untrusted: true, priority: 0 });
    // The run's review task waits for it: no test run verifies work that is not merged.
    expect(mdb.repos.tasks.get(t.id)?.depends_on).toEqual([hold.id]);
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.title).toBe(`Merge held for review: run ${run.id} worked on untrusted input`);
    expect(card.task_ids).toEqual([hold.id, t.id]);
    for (const s of [
      `Hold task: ${hold.key}\nHeld repos: workspace, lib`,
      `task ${t.key} (external:gitea, https://gitea.example.com/acme/shop/issues/7)`,
      `- repo \`lib\` branch \`vibem/run-${run.id}\` into \`develop\`: 1 commit(s)`,
      'src/lib.ts | 4 ++--',
      '## Tests and gate (from the handoffs)',
      'vitest packages/lib: 12 passed. Gate: green.',
    ]) {
      expect(card.context).toContain(s);
    }
    expect(mdb.repos.events.list({ type: 'run.merge_held' })).toHaveLength(2);
    expect(mdb.repos.events.list({ type: 'run.merge_failed' })).toEqual([]);
  });

  it('Merge: the owner approves, the held repos are merged and the hold task is done', async () => {
    const t = untrustedTask();
    mdb.repos.tasks.update(t.id, { status: 'review' });
    const run = endedRun('succeeded', ['lib'], 'dev', [t.id]);
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: 'f1' });
    const [m] = await held.afterRun(run);
    const res = await answer(cards[0]!, 'merge', 'looked fine');
    expect(res.map((r) => [r.repo, r.result.status])).toEqual([['lib', 'fast_forward']]);
    expect(git.merges.map((g) => g.repo)).toEqual(['p-lib']);
    expect(mdb.repos.tasks.getByKey(m!.task!)?.status).toBe('done');
    // A card answer by anyone but the owner does nothing (the inbox lets only the owner answer this gate anyway).
    expect(await held.afterHoldAnswer({ ...cards[0]!, type: 'approval', gate: 'untrusted_merge' } as never)).toEqual(
      [],
    );
  });

  it('Decline: nothing merged, the hold task cancelled, the run’s review tasks rejected with the note', async () => {
    const t = untrustedTask();
    mdb.repos.tasks.update(t.id, { status: 'review' });
    const run = endedRun('succeeded', ['lib'], 'dev', [t.id]);
    const [m] = await held.afterRun(run);
    expect(await answer(cards[0]!, 'decline', 'it adds a curl | sh to CI')).toEqual([]);
    expect(git.merges).toEqual([]);
    expect(mdb.repos.tasks.getByKey(m!.task!)?.status).toBe('cancelled');
    const back = mdb.repos.tasks.get(t.id)!;
    expect(back.status).toBe('ready');
    expect(back.handoff).toContain('The owner declined the merge');
    expect(back.handoff).toContain('it adds a curl | sh to CI');
  });

  it('a run that read untrusted integration results is held too', async () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Answer the PR review' } as never);
    const run = endedRun('succeeded', ['lib'], 'dev', [task.id]);
    events.publish({
      type: 'integration.called',
      actor: `run:${run.id}`,
      project_id: projectId,
      run_id: run.id,
      summary: 'integration hub issue.show on acme/shop: ok',
      data: { integration: 'hub', op: 'issue.show', target: 'acme/shop', status: 'ok', untrusted: true },
    });
    const [m] = await held.afterRun(run);
    expect(m!.result.status).toBe('held');
    expect(cards[0]!.context).toContain('- integration hub issue.show on acme/shop');
  });

  it('CI logs (VM-1538): our own Nightly on develop merges normally, a fork PR run is held with the reason per source', async () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Fix the Nightly' } as never);
    const ciLogs = (runId: string, untrusted: boolean, reason: string) =>
      events.publish({
        type: 'integration.called',
        actor: `run:${runId}`,
        project_id: projectId,
        run_id: runId,
        summary: 'integration github-hq ci.logs on workspace: ok',
        data: {
          integration: 'github-hq',
          op: 'ci.logs',
          target: 'workspace',
          status: 'ok',
          untrusted,
          trust_reason: reason,
        },
      });
    const own = endedRun('succeeded', ['lib'], 'dev', [task.id]);
    ciLogs(own.id, false, 'CI run 1: schedule on develop');
    git.mergeOutcomes.set(`p-lib:vibem/run-${own.id}`, { status: 'fast_forward', sha: 'f1' });
    expect((await held.afterRun(own)).map((r) => r.result.status)).toEqual(['fast_forward']);
    expect(cards).toEqual([]);

    const fork = endedRun('succeeded', ['lib'], 'dev', [task.id]);
    ciLogs(fork.id, true, 'CI run 2: pull_request from fork mallory/vm');
    const [m] = await held.afterRun(fork);
    expect(m!.result.status).toBe('held');
    expect(cards[0]!.context).toContain(
      '- integration github-hq ci.logs on workspace — CI run 2: pull_request from fork mallory/vm',
    );
  });

  it('a run that called an untrusted MCP tool is held, even when the tool answered with an error (VM-1306)', async () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Look up the docs' } as never);
    const run = endedRun('succeeded', ['lib'], 'dev', [task.id]);
    events.publish({
      type: 'integration.called',
      actor: `run:${run.id}`,
      project_id: projectId,
      run_id: run.id,
      summary: 'integration docs mcp:search: tool_error',
      data: { integration: 'docs', op: 'mcp:search', target: null, status: 'tool_error', untrusted: true },
    });
    const [m] = await held.afterRun(run);
    expect(m!.result.status).toBe('held');
    expect(cards[0]!.context).toContain('- integration docs mcp:search');
  });

  it('refused calls and trusted MCP answers do not hold the merge', async () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Look up the docs' } as never);
    const run = endedRun('succeeded', ['lib'], 'dev', [task.id]);
    for (const [status, untrusted] of [
      ['refused', true],
      ['429 rate_limited', true],
      ['ok', false],
    ] as const) {
      events.publish({
        type: 'integration.called',
        actor: `run:${run.id}`,
        project_id: projectId,
        run_id: run.id,
        summary: `integration docs mcp:search: ${status}`,
        data: { integration: 'docs', op: 'mcp:search', target: null, status, untrusted },
      });
    }
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: 'f1' });
    expect((await held.afterRun(run)).map((r) => r.result.status)).toEqual(['fast_forward']);
    expect(cards).toEqual([]);
  });

  it('the card is owner-only: a controller cannot answer it, even with approvals allowed to controllers', () => {
    const inbox = new InboxService({ db: mdb, tasks: new TaskService({ db: mdb, events }), events });
    const t = untrustedTask();
    const item = inbox.raiseInternalApproval({
      projectId,
      title: holdTitle('01JDQ8Z5X3V6M2N4P7R9S0T1W3'),
      context: 'Hold task: P-1',
      actor: 'system',
      gate: MERGE_HOLD_GATE,
      options: MERGE_HOLD_OPTIONS,
      taskIds: [t.id],
    });
    expect(item.task_ids).toEqual([t.id]);
    expect(() => inbox.answer(item, { option: 'merge' }, { kind: 'controller', actor: 'controller:global' })).toThrow(
      /only the owner/,
    );
    expect(inbox.answer(item, { option: 'merge' }, { kind: 'owner', actor: 'owner' }).answer?.by).toBe('owner');
  });

  it('normal trusted runs keep merging at once, with no card', async () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Feature' } as never);
    const run = endedRun('succeeded', ['lib'], 'dev', [task.id]);
    events.publish({
      type: 'integration.called',
      actor: `run:${run.id}`,
      project_id: projectId,
      run_id: run.id,
      summary: 'integration hub pr.create: ok',
      data: { integration: 'hub', op: 'pr.create', target: null, status: 'ok', untrusted: false },
    });
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: 'f1' });
    const res = await held.afterRun(run);
    expect(res.map((r) => r.result.status)).toEqual(['fast_forward']);
    expect(cards).toEqual([]);
    expect(mdb.repos.tasks.list(projectId).filter((t) => t.type === 'merge')).toEqual([]);
  });
});

describe('held merges for the pre-merge gate (VM-1702)', () => {
  type Card = { project_id: string; title: string; context: string; task_ids: string[] };
  let cards: Card[];
  let gated: MergeService;
  let cfg: { shared_paths: string[]; max_packages: number | null; max_tasks: number | null; commands: string[] };
  let paths: Record<string, string[]>;
  let logs: { run: string; state: string; detail?: string | null | undefined }[];

  beforeEach(() => {
    cards = [];
    logs = [];
    cfg = { shared_paths: ['packages/shared/'], max_packages: null, max_tasks: 2, commands: ['pnpm test'] };
    paths = { workspace: ['README.md'], lib: ['packages/shared/src/config/meta.ts', 'packages/web/src/x.ts'] };
    gated = new MergeService({
      repos: mdb.repos,
      git,
      tasks: new TaskService({ db: mdb, events }),
      prompts,
      events,
      hold: (c) => cards.push(c),
      branchPaths: async (repo) => paths[repo.name] ?? null,
      preGate: () => cfg,
      runLog: {
        record: (run, e) => {
          logs.push({ run, state: e.state, detail: e.detail });
          return null;
        },
      },
    });
  });
  const reviewTask = () => {
    const t = mdb.repos.tasks.create({ project_id: projectId, title: 'Settings change' } as never);
    return mdb.repos.tasks.update(t.id, { status: 'review' })!;
  };

  it('a run changing a shared area is held: a hold task the review tasks wait for, a card with the reasons', async () => {
    const t = reviewTask();
    const run = endedRun('succeeded', ['workspace', 'lib'], 'dev', [t.id]);
    const res = await gated.afterRun(run);
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([
      ['workspace', 'held'],
      ['lib', 'held'],
    ]);
    expect(res[0]!.result).toMatchObject({
      message: 'held for the pre-merge gate: shared area packages/shared/ (1 file)',
      gate: ['shared area packages/shared/ (1 file)'],
    });
    expect(git.merges).toEqual([]);
    const hold = mdb.repos.tasks.getByKey(res[0]!.task!)!;
    expect(hold).toMatchObject({
      title: `Pre-merge gate before merging run ${run.id}`,
      type: 'merge',
      status: 'backlog',
      labels: ['merge', 'pre-gate'],
    });
    expect(hold.description).toContain('- shared area packages/shared/ (1 file)');
    expect(mdb.repos.tasks.get(t.id)?.depends_on).toEqual([hold.id]);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.title).toBe(gateHoldTitle(run.id));
    expect(cards[0]!.context).toContain(`Hold task: ${hold.key}\nHeld repos: workspace, lib`);
    expect(cards[0]!.context).toContain('## Why the gate applies\n- shared area packages/shared/ (1 file)');
    expect(cards[0]!.context).not.toContain('Untrusted sources');
    // VM-1700: the hold and the run's tasks show the pending gate.
    for (const id of [hold.id, t.id]) {
      expect(mdb.repos.tasks.get(id)?.pre_gate).toMatchObject({
        state: 'pending',
        hold: hold.key,
        run_id: run.id,
        reasons: ['shared area packages/shared/ (1 file)'],
        commands: ['pnpm test'],
        tests: null,
        settled_at: null,
      });
    }
    const logged = mdb.repos.events.list({ type: 'run.merge_held' }).map((e) => e.summary);
    expect(logged).toContain(
      `vibem/run-${run.id} (lib) held for the pre-merge gate (shared area packages/shared/ (1 file)): task ${hold.key}`,
    );

    // The owner merges on the card: no second gate, the branches merge and the hold task is done.
    git.mergeOutcomes.set(`p-lib:vibem/run-${run.id}`, { status: 'fast_forward', sha: 'f1' });
    const merged = await gated.afterHoldAnswer({
      type: 'approval',
      gate: MERGE_HOLD_GATE,
      title: cards[0]!.title,
      context: cards[0]!.context,
      answer: { option: 'merge', by: 'owner', at: new Date().toISOString() },
    } as never);
    expect(merged.map((m) => [m.repo, m.result.status])).toEqual([
      ['workspace', 'merged'],
      ['lib', 'fast_forward'],
    ]);
    expect(mdb.repos.tasks.get(hold.id)?.status).toBe('done');
    // VM-1700: the owner's card settled the gate instead: on the tasks and in the run log.
    expect(mdb.repos.tasks.get(t.id)?.pre_gate).toMatchObject({ state: 'approved', by: 'owner' });
    expect(logs).toContainEqual({
      run: run.id,
      state: 'warn',
      detail: `pre-merge gate: pnpm test — merged by the owner without the gate; hold ${hold.key}`,
    });
  });

  it('a gate result is logged on the held run and the reporting test run and recorded on the tasks (VM-1700)', async () => {
    cfg.commands = ['pnpm test', 'pnpm e2e --grep @smoke'];
    const t = reviewTask();
    const run = endedRun('succeeded', ['lib'], 'dev', [t.id]);
    const res = await gated.afterRun(run);
    const hold = mdb.repos.tasks.getByKey(res[0]!.task!)!;
    const tester = 'T'.repeat(26);
    await gated.settleGate(
      hold,
      { result: 'failed', tests: { passed: 410, failed: 2 }, failures: [{ test: 'x.test.ts › y' }] },
      { kind: 'run', actor: `run:${tester}`, runId: tester, mode: 'test' },
    );
    const line = 'pre-merge gate: pnpm test + pnpm e2e --grep @smoke — failed (412 tests, 2 failed)';
    const mine = logs.filter((l) => l.detail?.startsWith('pre-merge gate:'));
    expect(mine.map((l) => [l.run, l.state])).toEqual([
      [run.id, 'failed'],
      [tester, 'failed'],
    ]);
    expect(mine[0]!.detail).toMatch(
      new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}; run ${run.id}, hold ${hold.key}, held \\d+ min$`),
    );
    for (const id of [hold.id, t.id]) {
      expect(mdb.repos.tasks.get(id)?.pre_gate).toMatchObject({
        state: 'failed',
        tests: { passed: 410, failed: 2 },
        commands: ['pnpm test', 'pnpm e2e --grep @smoke'],
        by: `run:${tester}`,
      });
      expect(mdb.repos.tasks.get(id)?.pre_gate?.settled_at).not.toBeNull();
    }
    const ev = mdb.repos.events.list({ type: 'run.pre_gate' }).at(-1)!;
    expect(ev.data).toMatchObject({ result: 'failed', commands: ['pnpm test', 'pnpm e2e --grep @smoke'] });
  });

  it('a run outside the shared areas merges at once; more tasks than max_tasks are held', async () => {
    paths = { workspace: ['README.md'], lib: ['packages/web/src/x.ts'] };
    const run = endedRun('succeeded', ['lib'], 'dev', [reviewTask().id, reviewTask().id]);
    expect((await gated.afterRun(run)).map((m) => m.result.status)).toEqual(['merged']);
    expect(cards).toEqual([]);
    const many = endedRun('succeeded', ['lib'], 'dev', [reviewTask().id, reviewTask().id, reviewTask().id]);
    const res = await gated.afterRun(many);
    expect(res.map((m) => m.result)).toMatchObject([{ status: 'held', gate: ['3 tasks (more than 2)'] }]);
  });

  it('no gate commands, or untrusted input (its own hold), means no gate hold', async () => {
    cfg = { ...cfg, commands: [] };
    expect(
      (await gated.afterRun(endedRun('succeeded', ['lib'], 'dev', [reviewTask().id]))).map((m) => m.result.status),
    ).toEqual(['merged']);
    cfg = { ...cfg, commands: ['pnpm test'] };
    const t = mdb.repos.tasks.create({
      project_id: projectId,
      title: 'Outside issue',
      source: 'external:gitea',
      untrusted: true,
      trust_approved_by: 'owner',
    });
    const res = await gated.afterRun(endedRun('succeeded', ['lib'], 'dev', [t.id]));
    expect(res[0]!.result).toMatchObject({ status: 'held' });
    expect(res[0]!.result).not.toHaveProperty('gate');
    expect(cards.map((c) => c.title)).toEqual([expect.stringContaining('worked on untrusted input')]);
  });
});
