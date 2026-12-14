// Next-task selection (task 20, SPEC §4.3): candidates per mode, dependencies, placement hook, ordering, answers,
// compact text under 2 KB.
import { formatTaskNext, type Project, type Task, type TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { TaskService } from '../src/tasks/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(mode: 'dev' | 'test' | 'merge'): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const create = async (body: object) => (await call<Task>('POST', '/projects/sync-music/tasks', body)).body;
const next = async (q = '', bearer = ctl) =>
  (await call<TaskNext>('GET', `/projects/sync-music/tasks/next${q}`, undefined, bearer)).body;
const nextKey = async (q = '', bearer = ctl) => (await next(q, bearer)).task?.key ?? null;

/** A fresh master whose database's fake clock starts now: run lookbacks compare stored times with the real clock. */
async function restartAtRealTime() {
  await app.close();
  mdb.close();
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
}

describe('ordering', () => {
  it('priority first, then milestone order (none last), owner source on ties, then age', async () => {
    const m1 = mdb.repos.milestones.create({ project_id: project.id, key: 'M1', title: 'one', order: 1 });
    const m2 = mdb.repos.milestones.create({ project_id: project.id, key: 'M2', title: 'two', order: 2 });
    await create({ title: 'p2', priority: 2 }); // SM-1
    await create({ title: 'p1 no milestone', priority: 1 }); // SM-2
    await create({ title: 'p1 m2', priority: 1, milestone_id: m2.id }); // SM-3
    await create({ title: 'p1 m1 agent', priority: 1, milestone_id: m1.id }); // SM-4
    // Same priority + milestone, created later but by the owner (SM-4 was created by a controller).
    mdb.repos.tasks.update((await call<Task>('GET', '/tasks/SM-4')).body.id, { source: 'controller' });
    await create({ title: 'p1 m1 owner', priority: 1, milestone_id: m1.id }); // SM-5, source owner
    const order: (string | null)[] = [];
    for (let i = 0; i < 6; i++) {
      const key = await nextKey();
      order.push(key);
      if (key) await call('POST', `/tasks/${key}/cancel`);
    }
    expect(order).toEqual(['SM-5', 'SM-4', 'SM-3', 'SM-2', 'SM-1', null]);
  });

  it('skips tasks with unfinished dependencies (also missing ones) and non-ready statuses', async () => {
    const dep = await create({ title: 'dep', priority: 3 });
    const blocked = await create({ title: 'needs dep', priority: 0, depends_on: [dep.id] });
    await create({ title: 'idea', priority: 0, status: 'backlog' });
    expect(await nextKey()).toBe(dep.key);
    await call('POST', `/tasks/${dep.key}/done`);
    expect(await nextKey()).toBe(blocked.key);
    // A dependency that was deleted counts as not done.
    const gone = await create({ title: 'gone' });
    const waiting = await create({ title: 'w', priority: 0, depends_on: [gone.id] });
    mdb.repos.tasks.delete(gone.id);
    await call('POST', `/tasks/${blocked.key}/cancel`);
    expect(await nextKey()).not.toBe(waiting.key);
  });

  it('a dependency in review unblocks dev and test work, not merge work (task 532)', async () => {
    const dep = await create({ title: 'dep', priority: 3 });
    const after = await create({ title: 'builds on dep', priority: 0, depends_on: [dep.id] });
    mdb.repos.tasks.update(dep.id, { status: 'review' });
    expect(await nextKey('?mode=dev')).toBe(after.key);
    // The dependent task in review too: one test run verifies both (its higher priority goes first, dep in review).
    mdb.repos.tasks.update(after.id, { status: 'review' });
    expect(await nextKey('?mode=test')).toBe(after.key);
    mdb.repos.tasks.update(after.id, { status: 'done' });
    expect(await nextKey('?mode=test')).toBe(dep.key);
    // Merge tasks still wait for done.
    const dep2 = await create({ title: 'dep2' });
    mdb.repos.tasks.update(dep2.id, { status: 'review' });
    await create({ title: 'merge it', type: 'merge', depends_on: [dep2.id] });
    expect(await nextKey('?mode=merge')).toBeNull();
  });
});

describe('dependencies in review wait for their merge (VM-923)', () => {
  beforeEach(restartAtRealTime);
  const run = (mode: 'dev' | 'merge', status: string, taskIds: string[]) =>
    mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status,
      task_ids: taskIds,
    } as never);
  const explained = async (mode: 'dev' | 'test') =>
    (await call<{ task: null; reason: string }>('GET', `/projects/sync-music/tasks/next?mode=${mode}`, undefined, ctl))
      .body.reason;

  it('not while the run that did it is still active; once it ended (its branch merged) it unblocks', async () => {
    const dep = await create({ title: 'dep', priority: 3 });
    const after = await create({ title: 'builds on dep', priority: 0, depends_on: [dep.id] });
    mdb.repos.tasks.update(dep.id, { status: 'review' });
    const worker = run('dev', 'running', [dep.id]);
    expect(await nextKey('?mode=dev')).toBeNull();
    expect(await explained('dev')).toContain(
      `${after.key} waits for ${dep.key} (review, waiting for its merge: its run ${worker.id} is still running; ` +
        `its work is merged when the run ends)`,
    );
    // The same run asks: its own branch has the dependency's work.
    const own = tokens.create({ scope: `run:${worker.id}` }).secret;
    expect(await nextKey('?mode=dev', own)).toBe(after.key);
    // A test run does not verify the dependent task before the dependency is merged either.
    mdb.repos.tasks.update(after.id, { status: 'review' });
    expect(await nextKey('?mode=test')).toBeNull();
    mdb.repos.tasks.update(after.id, { status: 'ready' });
    mdb.repos.runs.update(worker.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
    expect(await nextKey('?mode=dev')).toBe(after.key);
  });

  it("not while its branch waits for the conflict's merge task, nor while the merge run of that task is active", async () => {
    const dep = await create({ title: 'dep', priority: 3 });
    const after = await create({ title: 'builds on dep', priority: 0, depends_on: [dep.id] });
    mdb.repos.tasks.update(dep.id, { status: 'review' });
    run('dev', 'succeeded', [dep.id]);
    // The post-run merge conflicted (runs/merge.ts adds the merge task to the run's review tasks, VM-529).
    const merge = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Merge vibem/run-x into main (workspace)',
      type: 'merge',
      priority: 0,
      status: 'ready',
    } as never);
    mdb.repos.tasks.update(dep.id, { depends_on: [merge.id] } as never);
    expect(await nextKey('?mode=dev')).toBeNull();
    expect(await explained('dev')).toContain(
      `${after.key} waits for ${dep.key} (review, waiting for its merge: its branch did not merge cleanly: ` +
        `merge task ${merge.key} (ready) merges it first)`,
    );
    // The merge run resolved it and is still running: its branch (with dep's work) lands when it ends.
    mdb.repos.tasks.update(merge.id, { status: 'review' });
    const merger = run('merge', 'running', [merge.id]);
    expect(await nextKey('?mode=dev')).toBeNull();
    expect(await explained('dev')).toContain(`merge task ${merge.key} merges its branch first: its run ${merger.id}`);
    mdb.repos.runs.update(merger.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
    expect(await nextKey('?mode=dev')).toBe(after.key);
  });
});

describe('modes', () => {
  it('dev takes ready work of any mode (VM-495); test takes review tasks only (VM-467); merge takes merge tasks', async () => {
    const devOnly = await create({ title: 'dev', mode: 'dev', priority: 1 });
    const testOnly = await create({ title: 'test', type: 'test', mode: 'test', priority: 2 });
    const merge = await create({ title: 'merge', type: 'merge', priority: 0 });
    expect(await nextKey('?mode=dev')).toBe(devOnly.key);
    expect(await nextKey('?mode=test')).toBeNull(); // ready work is never offered to a test run, even mode=test
    expect(await nextKey('?mode=merge')).toBe(merge.key);
    await call('POST', `/tasks/${devOnly.key}/start`);
    await call('POST', `/tasks/${devOnly.key}/review`);
    expect(await nextKey('?mode=test')).toBe(devOnly.key);
    // The ready mode=test task is not stranded (VM-495): a dev run does it, a test run verifies it in review.
    expect(await nextKey('?mode=dev')).toBe(testOnly.key);
    await call('POST', `/tasks/${testOnly.key}/start`);
    await call('POST', `/tasks/${testOnly.key}/review`);
    expect(await nextKey('?mode=dev')).toBeNull();
    await call('POST', `/tasks/${devOnly.key}/done`);
    expect(await nextKey('?mode=test')).toBe(testOnly.key);
  });

  it('a ready P1 mode=any feature and a P2 review task: a test run gets the review task; only the feature → nothing (VM-467)', async () => {
    const feature = await create({ title: 'feature', type: 'feature', mode: 'any', priority: 1 });
    expect(await nextKey('?mode=test')).toBeNull();
    const reviewed = await create({ title: 'reviewed', priority: 2 });
    mdb.repos.tasks.update(reviewed.id, { status: 'review' });
    expect(await nextKey('?mode=test')).toBe(reviewed.key);
    expect(await nextKey('?mode=dev')).toBe(feature.key);
  });

  it('a merge task the merge run handed to review is verified by a test run, never by a dev run (task 56)', async () => {
    const merge = await create({ title: 'Merge vibem/run-x into main (workspace)', type: 'merge', priority: 0 });
    // Ready merge tasks only go to merge runs.
    expect(await nextKey('?mode=test')).toBeNull();
    expect(await nextKey('?mode=dev')).toBeNull();
    await call('POST', `/tasks/${merge.key}/start`);
    await call('POST', `/tasks/${merge.key}/review`);
    expect(await nextKey('?mode=test')).toBe(merge.key);
    expect(await nextKey('?mode=merge')).toBeNull();
    expect(await nextKey('?mode=dev')).toBeNull();
  });

  it('a merge task filed after a merge run started is left for the next merge run (VM-787)', async () => {
    const early = await create({ title: 'Merge vibem/run-a into main (workspace)', type: 'merge', priority: 0 });
    const token = runToken('merge');
    // Strictly later than the run's created_at (ISO timestamps with ms).
    await new Promise((r) => setTimeout(r, 5));
    const late = await create({
      title: 'Merge vibem/run-b into main (workspace)',
      type: 'merge',
      priority: 0,
      allow_duplicate: true,
    });
    expect(await nextKey('', token)).toBe(early.key);
    await call('POST', `/tasks/${early.key}/start`, undefined, token);
    await call('POST', `/tasks/${early.key}/review`, undefined, token);
    const after = await call<{ task: null; reason: string }>(
      'GET',
      '/projects/sync-music/tasks/next',
      undefined,
      token,
    );
    expect(after.body.task).toBeNull();
    expect(after.body.reason).toContain(`${late.key} was filed after this merge run started`);
    // Outside that run (the scheduler's mode choice, the next merge run) the late task is actionable.
    expect(await nextKey('?mode=merge')).toBe(late.key);
    expect(await nextKey('', runToken('merge'))).toBe(late.key);
  });

  it("run tokens get their run's mode; asking for another mode → 403", async () => {
    // Real time: the direct-mode dev phase gate (VM-1786) compares the runs' start with the real clock.
    await restartAtRealTime();
    await create({ title: 'dev work', mode: 'dev' });
    const t = await create({ title: 'test work', mode: 'test' });
    mdb.repos.tasks.update(t.id, { status: 'review' });
    expect(await nextKey('', runToken('test'))).toBe(t.key);
    expect(await nextKey('', runToken('dev'))).toBe('SM-1');
    expect((await call('GET', '/projects/sync-music/tasks/next?mode=test', undefined, runToken('dev'))).status).toBe(
      403,
    );
    expect((await call('GET', '/projects/sync-music/tasks/next', undefined, owner)).status).toBe(403); // R C only
  });

  it('the requirements hook filters out tasks that cannot be placed', () => {
    const service = new TaskService({ db: mdb, requirementsSatisfiable: (t) => !t.labels.includes('gpu') });
    const who = { kind: 'owner' as const, actor: 'owner' };
    service.create(project.id, { title: 'needs gpu', labels: ['gpu'], priority: 0 }, who);
    service.create(project.id, { title: 'cpu', priority: 3 }, who);
    expect(service.next(project.id, 'dev').task?.title).toBe('cpu');
  });
});

describe('bundle', () => {
  it('returns answered inbox items of the task and a compact text under 2 KB', async () => {
    const t = await create({
      title: 'Sync playlists between Spotify and the local library',
      description: 'Implement two-way sync. '.repeat(20),
      acceptance: [
        'Playlists created on either side appear on the other within one sync',
        'Deleted tracks are removed on both sides',
        'Conflicts are resolved by last-modified time and logged',
        'Sync can be cancelled and resumes safely',
      ],
      labels: ['sync', 'api'],
    });
    mdb.repos.tasks.update(t.id, {
      handoff: 'Started the diff engine in src/sync/diff.ts; tests for deletes missing.',
    });
    const asked = mdb.repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: 'Which side wins on conflict?',
      context: 'Both sides changed',
      task_ids: [t.id],
      created_by: 'owner',
    });
    mdb.repos.inbox.update(asked.id, {
      status: 'answered',
      answer: { option: null, text: 'Last modified wins', by: 'owner', at: new Date().toISOString() },
    });
    const other = mdb.repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: 'unrelated',
      context: '',
      task_ids: [],
      created_by: 'owner',
    });
    mdb.repos.inbox.update(other.id, { status: 'answered' });
    const bundle = await next();
    expect(bundle.task?.key).toBe(t.key);
    expect(bundle.answers.map((a) => a.id)).toEqual([asked.id]);
    const text = formatTaskNext(bundle);
    expect(Buffer.byteLength(text)).toBeLessThan(2048);
    expect(text).toContain(`${t.key} Sync playlists`);
    expect(text).toContain('- Deleted tracks are removed on both sides');
    expect(text).toContain('Handoff: Started the diff engine');
    expect(text).toContain('Which side wins on conflict? → Last modified wins');
    expect(formatTaskNext({ task: null, answers: [] }, { mode: 'test' })).toBe('No actionable task for test.');
  });

  it('a huge task is cut with a pointer to the full object', () => {
    const text = formatTaskNext({
      task: {
        ...({} as Task),
        key: 'SM-9',
        title: 'x'.repeat(300),
        description: 'd'.repeat(60_000),
        acceptance: Array.from({ length: 40 }, (_, i) => `criterion ${i} `.repeat(30)),
        handoff: 'h'.repeat(10_000),
        assumptions: ['a'],
        labels: [],
        status: 'ready',
        priority: 1,
        type: 'feature',
        attempts: 1,
        max_attempts: 3,
      },
      answers: [],
    });
    expect(Buffer.byteLength(text)).toBeLessThan(6 * 1024);
    expect(text).toContain('vibem task show SM-9');
    expect(text).toContain('Attempt 2 of 3.');
  });
});

describe('test runs get only merged review work (VM-529)', () => {
  // The lost-run grace compares stored times with the real clock: a database whose fake clock starts now.
  beforeEach(restartAtRealTime);
  const workRun = (status: string, taskIds: string[], endedMsAgo: number | null = null) => {
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status,
      task_ids: taskIds,
    } as never);
    if (endedMsAgo !== null) {
      mdb.repos.runs.update(r.id, { ended_at: new Date(Date.now() - endedMsAgo).toISOString() } as never);
    }
    return r;
  };
  const testRun = (taskIds: string[] = []) => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'test',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: taskIds,
    } as never);
    return { run, token: tokens.create({ scope: `run:${run.id}` }).secret };
  };
  const review = async (title: string) => {
    const t = await create({ title });
    mdb.repos.tasks.update(t.id, { status: 'review' });
    return t;
  };

  it('a task of a lost run is not offered — not even as the run’s own task — until its salvage merge task is merged', async () => {
    const lostTask = await review('reviewed by a lost run');
    const fine = await review('reviewed and merged');
    workRun('lost', [lostTask.id], 60_000);
    workRun('succeeded', [fine.id], 120_000);
    // The test run had already taken the lost run's task (the reported loop): it is still not handed out again.
    const { token } = testRun([lostTask.id]);
    expect(await nextKey('', token)).toBe(fine.key);
    mdb.repos.tasks.update(fine.id, { status: 'done' });
    const none = await next('', token);
    expect(none.task).toBeNull();
    const explained = await call<{ task: null; reason: string }>(
      'GET',
      '/projects/sync-music/tasks/next?mode=test',
      undefined,
      ctl,
    );
    expect(explained.body.reason).toMatch(
      new RegExp(`${lostTask.key} is not merged yet: its run \\S+ was lost; its work is not merged`),
    );
    // The salvage's merge task (VM-528): while it is open the dependency holds the task; merged → offered.
    const merge = await create({ title: 'Merge vibem/run-x into main (workspace)', type: 'merge', priority: 0 });
    mdb.repos.tasks.update(lostTask.id, { depends_on: [merge.id] } as never);
    expect(await nextKey('', token)).toBeNull();
    mdb.repos.tasks.update(merge.id, { status: 'review' });
    const got = await nextKey('', token);
    expect([merge.key, lostTask.key]).toContain(got);
    mdb.repos.tasks.update(merge.id, { status: 'done' });
    expect(await nextKey('', token)).toBe(lostTask.key);
  });

  it('a done merge task for the lost run’s branch counts without a dependency link (VM-654)', async () => {
    const lostTask = await review('reviewed by a lost run, merged by hand');
    const lost = workRun('lost', [lostTask.id], 60_000);
    const { token } = testRun();
    // Nothing names the branch yet: the explanation says how to get it merged.
    expect(await nextKey('', token)).toBeNull();
    const explained = async () =>
      (await call<{ task: null; reason: string }>('GET', '/projects/sync-music/tasks/next?mode=test', undefined, ctl))
        .body.reason;
    expect(await explained()).toContain(`file a merge task for vibem/run-${lost.id} (vibem task add --type merge)`);
    // A merge task filed by hand for the branch, already done, with no depends_on link (as the controller's VM-646).
    const merge = mdb.repos.tasks.create({
      project_id: project.id,
      title: `Merge lost run branch vibem/run-${lost.id} into main`,
      type: 'merge',
      status: 'done',
    } as never);
    expect(mdb.repos.tasks.get(lostTask.id)?.depends_on).toEqual([]);
    expect(await nextKey('', token)).toBe(lostTask.key);
    // Still open: the explanation names it.
    mdb.repos.tasks.update(merge.id, { status: 'ready' });
    expect(await nextKey('', token)).toBeNull();
    expect(await explained()).toContain(`merge task ${merge.key} merges its branch vibem/run-${lost.id} first`);
  });

  it('a merge task filed for a run’s branch becomes a dependency of that run’s review tasks (VM-654)', async () => {
    const lostTask = await review('reviewed by a lost run');
    const other = await review('reviewed by another run');
    const lost = workRun('lost', [lostTask.id, other.id], 60_000);
    const ready = await create({ title: 'not in review yet' });
    mdb.repos.runs.update(lost.id, { task_ids: [lostTask.id, other.id, ready.id] } as never);
    const merge = await create({
      title: 'Merge the lost branch',
      type: 'merge',
      description: `Branch \`vibem/run-${lost.id.toLowerCase()}\` was not merged: merge it into main.`,
    });
    expect(mdb.repos.tasks.get(lostTask.id)?.depends_on).toEqual([merge.id]);
    expect(mdb.repos.tasks.get(other.id)?.depends_on).toEqual([merge.id]);
    expect(mdb.repos.tasks.get(ready.id)?.depends_on).toEqual([]);
    // Not for other task types, nor twice.
    await create({ title: `Look at vibem/run-${lost.id}`, type: 'bug' });
    expect(mdb.repos.tasks.get(lostTask.id)?.depends_on).toEqual([merge.id]);
  });

  it('a cancelled merge task stops blocking the run’s review tasks when another merge of the branch is done (VM-661)', async () => {
    const lostTask = await review('reviewed by a lost run, merged twice');
    const lost = workRun('lost', [lostTask.id], 60_000);
    const { token } = testRun();
    const first = await create({ title: `Merge vibem/run-${lost.id}`, type: 'merge' });
    expect(mdb.repos.tasks.get(lostTask.id)?.depends_on).toEqual([first.id]);
    const again = mdb.repos.tasks.create({
      project_id: project.id,
      title: `Merge vibem/run-${lost.id} again`,
      type: 'merge',
      status: 'done',
    } as never);
    expect(await nextKey('', token)).toBeNull();
    const cancelled = await call<Task>('POST', `/tasks/${first.key}/cancel`, { note: 'duplicate' }, ctl);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(mdb.repos.tasks.get(lostTask.id)?.depends_on).toEqual([]);
    expect(await nextKey('', token)).toBe(lostTask.key);
    // Data from before the fix: the cancelled merge task is still a dependency — it counts once the branch is merged.
    mdb.repos.tasks.update(lostTask.id, { depends_on: [first.id] });
    expect(await nextKey('', token)).toBe(lostTask.key);
    // Not when no other merge of the branch is done: the cancelled task does not count as a merge.
    mdb.repos.tasks.update(again.id, { status: 'ready' });
    expect(await nextKey('', token)).toBeNull();
    mdb.repos.tasks.update(lostTask.id, { depends_on: [] });
    expect(await nextKey('', token)).toBeNull();
  });

  it('a task the test run rejected is not its own any more: next gives the next review task (VM-655)', async () => {
    const first = await review('rejected by the test run');
    const second = await review('next in the review queue');
    // The run took it (its own task, as after `vibem next` + acting on it).
    const { run, token } = testRun([first.id]);
    expect(await nextKey('', token)).toBe(first.key);
    const rejected = await call<Task>('POST', `/tasks/${first.key}/reject`, { note: 'acceptance 2 fails' }, token);
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.status).toBe('ready');
    expect(mdb.repos.runs.get(run.id)?.task_ids).toContain(first.id);
    expect(await nextKey('', token)).toBe(second.key);
    mdb.repos.tasks.update(second.id, { status: 'done' });
    expect(await nextKey('', token)).toBeNull();
  });

  it('a lost run long ago no longer blocks; a still-running work run does until it ends', async () => {
    const old = await review('lost two days ago');
    workRun('lost', [old.id], 25 * 3600_000);
    const busy = await review('its run still works');
    const running = workRun('running', [busy.id]);
    const { token } = testRun();
    expect(await nextKey('', token)).toBe(old.key);
    mdb.repos.tasks.update(old.id, { status: 'done' });
    expect(await nextKey('', token)).toBeNull();
    mdb.repos.runs.update(running.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
    expect(await nextKey('', token)).toBe(busy.key);
  });
});

describe('the atomic take: POST tasks/next (VM-1895, `vibem next --start`)', () => {
  const take = (bearer: string, body: object = {}) =>
    call<TaskNext & { code?: string; message?: string }>('POST', '/projects/sync-music/tasks/next', body, bearer);

  it('concurrent takes never get the same task: each started once, the rest answer none', async () => {
    const created: Task[] = [];
    for (let i = 0; i < 4; i++) created.push(await create({ title: `t${i}`, status: 'ready' }));
    const runs = Array.from({ length: 7 }, () => runToken('dev'));
    const answers = await Promise.all(runs.map((t) => take(t)));
    for (const a of answers) expect(a.status).toBe(200);
    const taken = answers.flatMap((a) => (a.body.task ? [a.body.task] : []));
    expect(taken).toHaveLength(created.length);
    expect(new Set(taken.map((t) => t.id)).size).toBe(created.length);
    for (const a of answers.filter((x) => x.body.task)) {
      expect(a.body.started).toBe(true);
      expect(a.body.task?.status).toBe('in_progress');
    }
    expect(answers.filter((a) => !a.body.task)).toHaveLength(runs.length - created.length);
    // Each task is held by exactly the run that took it.
    for (const t of taken) {
      const holders = mdb.repos.runs.list({ project_id: project.id }).filter((r) => r.task_ids.includes(t.id));
      expect(holders).toHaveLength(1);
    }
  });

  it("a run that holds an unfinished task gets it back, not started again; owners and controllers can't take", async () => {
    await create({ title: 'one', status: 'ready' });
    await create({ title: 'two', status: 'ready' });
    const dev = runToken('dev');
    const first = await take(dev);
    expect(first.body.started).toBe(true);
    const again = await take(dev);
    expect(again.status).toBe(200);
    expect(again.body.task?.id).toBe(first.body.task?.id);
    expect(again.body.started).toBe(false);
    expect((await take(owner)).status).toBe(403);
    expect((await take(ctl)).status).toBe(403);
    // The GET still only reads: nothing started.
    const peek = await next('', runToken('dev'));
    expect(peek.task?.status).toBe('ready');
    expect(peek.started).toBeUndefined();
  });
});
