// Mode choice (SPEC §6.2, task 47; mode choice v2 with work cycles, VM-1606): the rule table, the cycle and counters
// from tasks and the run history, and the API/run start.
import type { WorkMode } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { CycleState } from '../tasks/review-gate.js';
import { TaskService } from '../tasks/service.js';
import {
  chooseMode,
  directChoice,
  directRuns,
  parallelChoice,
  runCounters,
  selectMode,
  type DirectRuns,
  type ModeInput,
} from './mode.js';
import { taskMode } from './service.js';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');
const PARALLEL = { mode: 'parallel', max_dev_runs: 1, max_merge_test_runs: 1, max_review_tasks: 15 } as const;
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
/** The filling cycle with `in_progress` + `review` filled. */
const cyc = (c: Partial<CycleState> = {}): CycleState => ({
  max_hours: 4,
  in_progress: 0,
  review: 0,
  oldest_review_at: null,
  ...c,
});
const base: ModeInput = {
  forced: null,
  merge: false,
  dev: true,
  test: false,
  review: 0,
  devRunsSinceTest: 0,
  lastTestAt: null,
  untestedSince: null,
  now: NOW,
  cycle: cyc(),
};

describe('chooseMode: forced starts (SPEC §6.2; the cycle rules went with VM-1786)', () => {
  const cases: [string, Partial<ModeInput>, WorkMode | null, RegExp][] = [
    ['dev task', {}, 'dev', /dev task ready/],
    ['merge task first', { merge: true, test: true, review: 9 }, 'merge', /merge task/],
    ['merge task before a forced test', { merge: true, forced: 'test' }, 'merge', /merge task/],
    ['forced merge', { merge: true, forced: 'merge' }, 'merge', /forced merge/],
    ['forced test without anything to test', { forced: 'test' }, 'test', /forced test/],
    ['forced dev with tasks to verify', { forced: 'dev', test: true, review: 5 }, 'dev', /forced dev/],
    ['no count trigger: dev runs since a test alone', { devRunsSinceTest: 9, lastTestAt: hoursAgo(9) }, 'dev', /dev/],
    ['only test work', { dev: false, test: true, review: 1 }, 'test', /tasks to verify/],
    ['no work at all', { dev: false }, null, /no work/],
  ];
  it.each(cases)('%s', (_name, input, mode, reason) => {
    const c = chooseMode({ ...base, ...input });
    expect(c.mode).toBe(mode);
    expect(c.reason).toMatch(reason);
  });

  it('a run for one task takes the task’s mode', () => {
    expect(taskMode({ type: 'merge', status: 'ready', mode: 'any' }).mode).toBe('merge');
    expect(taskMode({ type: 'feature', status: 'review', mode: 'dev' }).mode).toBe('test');
    // A ready mode=test task is dev work (VM-495): a test run cannot start it (VM-467).
    expect(taskMode({ type: 'test', status: 'ready', mode: 'test' }).mode).toBe('dev');
    expect(taskMode({ type: 'test', status: 'review', mode: 'test' }).mode).toBe('test');
    expect(taskMode({ type: 'feature', status: 'ready', mode: 'any' }).mode).toBe('dev');
  });
});

describe('the cycle over a project (VM-1606)', () => {
  it('counts dev work in progress and in review; merge, design, research and held tasks take no room', () => {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const task = (title: string, status: string, extra: Record<string, unknown> = {}) =>
      db.repos.tasks.create({ project_id: project.id, title, status, ...extra } as never);
    task('Ready', 'ready');
    task('Doing', 'in_progress');
    const reviewed = task('Reviewed', 'review');
    task('Merge', 'review', { type: 'merge' });
    task('Research', 'in_progress', { type: 'research' });
    task('Design', 'review', { type: 'design' });
    const hold = task('Owner review before merging', 'backlog', { type: 'merge', labels: ['merge', 'untrusted'] });
    task('Held', 'review', { depends_on: [hold.id] });
    task('Done', 'verified');
    const tasks = new TaskService({ db });
    const choice = selectMode({ repos: db.repos, tasks }, project.id, { cycle: { max_hours: 2 } }, null, NOW);
    expect(choice.inputs?.cycle).toMatchObject({ max_hours: 2, in_progress: 1, review: 1 });
    // Its last change without a move event: when the oldest review task reached review.
    expect(Date.parse(choice.inputs!.cycle.oldest_review_at!)).toBe(Date.parse(reviewed.updated_at));
    db.close();
  });
});

describe('selectMode over tasks and runs', () => {
  it('counts dev runs ended since the last test run started and finds actionable work per mode', () => {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const run = (mode: WorkMode, startedHoursAgo: number | null, endedHoursAgo: number | null = null) => {
      const r = db.repos.runs.create({
        project_id: project.id,
        mode,
        node_id: node.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never);
      if (startedHoursAgo !== null) db.repos.runs.update(r.id, { started_at: hoursAgo(startedHoursAgo) } as never);
      if (endedHoursAgo !== null) db.repos.runs.update(r.id, { ended_at: hoursAgo(endedHoursAgo) } as never);
    };
    const none = { devRunsSinceTest: 0, lastTestAt: null, untestedSince: null, tested: false };
    expect(runCounters(db.repos, project.id)).toEqual(none);
    run('dev', 10, 9);
    expect(runCounters(db.repos, project.id)).toEqual({
      devRunsSinceTest: 1,
      lastTestAt: hoursAgo(10),
      untestedSince: hoursAgo(9),
      tested: false,
    });
    run('test', 3);
    run('test', null); // queued, never started: not the last test
    run('dev', 2, 1);
    run('dev', 1); // still running: nothing to test yet (VM-771)
    run('dev', null);
    expect(runCounters(db.repos, project.id)).toEqual({
      devRunsSinceTest: 1,
      lastTestAt: hoursAgo(3),
      untestedSince: hoursAgo(1),
      tested: true,
    });

    const tasks = new TaskService({ db });
    const cycle = { max_hours: 4 };
    const pick = () => selectMode({ repos: db.repos, tasks }, project.id, { cycle, workflow: PARALLEL }, null, NOW);
    expect(pick()).toMatchObject({ mode: null, reason: /no work/ });
    // A lone ready mode=test task is dev work, not "no work" (VM-495).
    const check = db.repos.tasks.create({
      project_id: project.id,
      title: 'Check',
      type: 'test',
      mode: 'test',
      status: 'ready',
    } as never);
    expect(pick()).toMatchObject({ mode: 'dev', inputs: { dev_work: true, test_work: false } });
    db.repos.tasks.update(check.id, { status: 'cancelled' });
    db.repos.tasks.create({ project_id: project.id, title: 'Build', status: 'ready' } as never);
    expect(pick()).toMatchObject({
      mode: 'dev',
      // Ready work is never test work (VM-467).
      inputs: { dev_work: true, test_work: false, review: 0, dev_runs_since_test: 1, last_test_at: hoursAgo(3) },
    });
    for (const title of ['A', 'B']) db.repos.tasks.create({ project_id: project.id, title, status: 'review' } as never);
    expect(pick()).toMatchObject({ mode: 'test', reason: 'tasks to verify' });
    db.repos.tasks.create({ project_id: project.id, title: 'Merge', type: 'merge', status: 'ready' } as never);
    expect(pick()).toMatchObject({ mode: 'merge', inputs: { merge_work: true } });
    db.close();
  });
});

describe('tasks in review no test run can take (VM-1540)', () => {
  it('make no test due on the counters, and the reason says why test waits', () => {
    const held = "review tasks wait for the owner's merge review P-9";
    const pick = (over: Partial<ModeInput>) => chooseMode({ ...base, testHeld: held, ...over });
    // A full cycle and the max hours would each make a test due.
    expect(pick({ review: 7, cycle: cyc({ review: 7, oldest_review_at: hoursAgo(5) }) })).toEqual({
      mode: 'dev',
      reason: `dev task ready; test waits: ${held}`,
    });
    expect(pick({ dev: false, review: 2, devRunsSinceTest: 3 })).toEqual({
      mode: null,
      reason: `no work in any mode; test waits: ${held}`,
    });
    // A forced test still runs (the owner's choice).
    expect(pick({ forced: 'test', review: 2 }).mode).toBe('test');
  });

  it('selectMode: review tasks behind a held merge wait for the owner; once it is merged a test is due again', () => {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const r = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    db.repos.runs.update(r.id, { started_at: hoursAgo(2), ended_at: hoursAgo(1) } as never);
    const hold = db.repos.tasks.create({
      project_id: project.id,
      title: 'Owner review before merging run X (untrusted input)',
      type: 'merge',
      status: 'backlog',
      untrusted: true,
      labels: ['merge', 'untrusted'],
    } as never);
    for (const title of ['A', 'B']) {
      db.repos.tasks.create({ project_id: project.id, title, status: 'review', depends_on: [hold.id] } as never);
    }
    db.repos.tasks.create({ project_id: project.id, title: 'Build', status: 'ready' } as never);
    const tasks = new TaskService({ db });
    const cycle = { max_hours: 4 };
    const pick = () => selectMode({ repos: db.repos, tasks }, project.id, { cycle, workflow: PARALLEL }, null, NOW);
    const why = `review tasks wait for the owner's merge review ${hold.key}`;
    expect(pick()).toMatchObject({
      mode: 'dev',
      reason: `dev task ready; test waits: ${why}`,
      inputs: { review: 2, test_work: false, test_held: why },
    });
    // Parallel test sessions count only what a test run can take (the scheduler's testBacklog).
    expect(tasks.testableCount(project.id)).toBe(0);
    // The owner merges: the hold task is done, the review tasks are test work again.
    db.repos.tasks.update(hold.id, { status: 'done' });
    const after = pick();
    expect(after).toMatchObject({ mode: 'test', reason: 'tasks to verify' });
    expect(after.inputs?.test_held).toBeUndefined();
    expect(tasks.testableCount(project.id)).toBe(2);
    db.close();
  });

  it('other blockers are named from the test selection', () => {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const dep = db.repos.tasks.create({ project_id: project.id, title: 'Dep', status: 'ready' } as never);
    const t = db.repos.tasks.create({
      project_id: project.id,
      title: 'A',
      status: 'review',
      depends_on: [dep.id],
    } as never);
    const tasks = new TaskService({ db });
    const cycle = { max_hours: 4 };
    expect(selectMode({ repos: db.repos, tasks }, project.id, { cycle, workflow: PARALLEL }, null, NOW)).toMatchObject({
      mode: 'dev',
      inputs: { test_held: `no task in review can be verified now: ${t.key} waits for ${dep.key} (ready)` },
    });
    db.close();
  });
});

describe('pending pre-merge gates make a test due (VM-1706)', () => {
  it('chooseMode: test right after a merge, before the cycle rules; a forced mode still wins', () => {
    expect(chooseMode({ ...base, preGates: 2, dev: true })).toEqual({
      mode: 'test',
      reason: '2 pre-merge gates waiting (held merges)',
    });
    expect(chooseMode({ ...base, preGates: 1, merge: true }).mode).toBe('merge');
    expect(chooseMode({ ...base, preGates: 1, forced: 'dev' }).mode).toBe('dev');
  });

  it('selectMode counts the gate holds; their review tasks are not reported as held for the owner', () => {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const r = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    const hold = db.repos.tasks.create({
      project_id: project.id,
      title: `Pre-merge gate before merging run ${r.id}`,
      type: 'merge',
      status: 'backlog',
      untrusted: true,
      labels: ['merge', 'pre-gate'],
    } as never);
    db.repos.tasks.create({ project_id: project.id, title: 'A', status: 'review', depends_on: [hold.id] } as never);
    db.repos.tasks.create({ project_id: project.id, title: 'Build', status: 'ready' } as never);
    const tasks = new TaskService({ db });
    const pick = () =>
      selectMode({ repos: db.repos, tasks }, project.id, { cycle: { max_hours: 4 }, workflow: PARALLEL }, null, NOW);
    const choice = pick();
    expect(choice).toMatchObject({ mode: 'test', reason: '1 pre-merge gate waiting (held merges)' });
    expect(choice.inputs).toMatchObject({ pre_gates: 1 });
    expect(choice.inputs).not.toHaveProperty('test_held');
    // Settled: the gate is gone and dev goes on.
    db.repos.tasks.update(hold.id, { status: 'done' });
    expect(pick().inputs).not.toHaveProperty('pre_gates');
    db.close();
  });
});

describe('workflow.mode direct: dev -> merge -> test phases never overlap (VM-1785)', () => {
  const work = { forced: null as WorkMode | null, merge: false, dev: false, test: false, now: NOW };
  const idle: DirectRuns = { active: { dev: 0, merge: 0, test: 0 }, last: null, devSince: null };
  const pick = (w: Partial<typeof work> & { testHeld?: string; preGates?: number }, r: Partial<DirectRuns> = {}) =>
    directChoice({ ...work, ...w }, { ...idle, ...r }, 4);

  it('an active test or merge run is its phase alone: nothing else is chosen', () => {
    const all = { merge: true, dev: true, test: true };
    expect(pick(all, { active: { dev: 0, merge: 0, test: 2 } })).toMatchObject({
      mode: null,
      reason: 'test phase: 2 test runs active',
      phase: { current: 'test', dev_since: null, max_hours: 4 },
    });
    expect(pick(all, { active: { dev: 0, merge: 1, test: 0 } })).toMatchObject({
      mode: null,
      phase: { current: 'merge' },
      reason: /^merge phase: 1 merge run active/,
    });
  });

  it('a dev phase adds dev runs while dev work is left and it is younger than max_hours; never merge or test', () => {
    const running = { active: { dev: 1, merge: 0, test: 0 }, last: 'dev' as const, devSince: hoursAgo(1) };
    expect(pick({ dev: true, merge: true, test: true }, running)).toMatchObject({
      mode: 'dev',
      phase: { current: 'dev', dev_since: hoursAgo(1) },
    });
    expect(pick({ merge: true, test: true }, running)).toMatchObject({
      mode: null,
      reason: 'dev phase: waiting for 1 dev run, then merge and test',
    });
    expect(pick({ dev: true }, { ...running, devSince: hoursAgo(5) })).toMatchObject({
      mode: null,
      reason: 'dev phase closed after 5 h (max 4 h): waits for 1 dev run, then merge and test',
    });
  });

  it('nothing active: merge first, then test after a dev phase that ended or a merge phase, else dev', () => {
    // A new project: dev before verification while dev work is ready.
    expect(pick({ dev: true, test: true })).toMatchObject({ mode: 'dev', phase: { current: 'dev', dev_since: null } });
    expect(pick({ test: true })).toMatchObject({ mode: 'test', reason: 'test phase: no dev task, tasks to verify' });
    expect(pick({ merge: true, dev: true, test: true }, { last: 'dev', devSince: hoursAgo(1) })).toMatchObject({
      mode: 'merge',
      phase: { current: 'merge' },
    });
    // The dev phase goes on with the next task (one dev run after the other) while it is young.
    expect(pick({ dev: true, test: true }, { last: 'dev', devSince: hoursAgo(1) })).toMatchObject({
      mode: 'dev',
      reason: 'dev phase: next dev task (since 1 h, max 4 h)',
      phase: { dev_since: hoursAgo(1) },
    });
    // It ends when no dev task is left or at max_hours: the test phase follows.
    expect(pick({ test: true }, { last: 'dev', devSince: hoursAgo(1) })).toMatchObject({
      mode: 'test',
      reason: 'test phase: no dev task left',
    });
    expect(pick({ dev: true, test: true }, { last: 'dev', devSince: hoursAgo(4) })).toMatchObject({
      mode: 'test',
      reason: 'test phase: the dev phase reached 4 h',
    });
    // After the merge phase: test, even with dev work.
    expect(pick({ dev: true, test: true }, { last: 'merge' })).toMatchObject({
      mode: 'test',
      reason: 'test phase: after the merge phase',
    });
    // A test phase is one batch: the next dev phase follows, the rest of the review waits for the next test phase.
    expect(pick({ dev: true, test: true }, { last: 'test' })).toMatchObject({
      mode: 'dev',
      phase: { dev_since: null },
    });
    // Held review (VM-1540) and pre-merge gates (VM-1706).
    expect(pick({ dev: false, testHeld: 'held' }, { last: 'dev', devSince: hoursAgo(1) })).toMatchObject({
      mode: null,
      reason: 'no work in any mode; test waits: held',
      phase: { current: 'idle' },
    });
    expect(pick({ dev: true, preGates: 1 }, { last: 'dev', devSince: hoursAgo(1) })).toMatchObject({ mode: 'test' });
  });

  it('a forced mode keeps the rule of SPEC §6.2 and reports the phase', () => {
    expect(pick({ forced: 'dev', dev: true }, { active: { dev: 0, merge: 1, test: 0 } })).toMatchObject({
      mode: 'dev',
      phase: { current: 'merge' },
    });
  });

  it('reads the phase from the runs: active per mode, the last started, the dev phase start', () => {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    let t = 0;
    const run = (mode: WorkMode, status: string, startedHoursAgo: number) => {
      const r = db.repos.runs.create({
        project_id: project.id,
        mode,
        node_id: node.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never);
      db.repos.runs.update(r.id, {
        status,
        started_at: hoursAgo(startedHoursAgo),
        created_at: new Date(NOW - 10_000_000 + ++t * 1000).toISOString(),
      } as never);
    };
    expect(directRuns(db.repos, project.id)).toEqual(idle);
    run('dev', 'succeeded', 9);
    run('test', 'succeeded', 8);
    run('dev', 'succeeded', 3);
    run('dev', 'running', 2);
    expect(directRuns(db.repos, project.id)).toEqual({
      active: { dev: 1, merge: 0, test: 0 },
      last: 'dev',
      devSince: hoursAgo(3),
    });
    run('merge', 'queued', 0);
    expect(directRuns(db.repos, project.id)).toMatchObject({
      active: { dev: 1, merge: 1 },
      last: 'merge',
      devSince: null,
    });

    // selectMode switches to the phase rule in direct mode and reports the phase.
    const tasks = new TaskService({ db });
    db.repos.tasks.create({ project_id: project.id, title: 'Build', status: 'ready' } as never);
    const cycle = { max_hours: 4 };
    const workflow = { mode: 'direct' as const, max_dev_runs: 8, max_merge_test_runs: 2, max_review_tasks: 15 };
    expect(selectMode({ repos: db.repos, tasks }, project.id, { cycle, workflow }, null, NOW)).toMatchObject({
      mode: null,
      phase: { current: 'merge' },
    });
    expect(
      selectMode(
        { repos: db.repos, tasks },
        project.id,
        { cycle, workflow: { ...workflow, mode: 'parallel' } },
        null,
        NOW,
      ),
    ).not.toHaveProperty('phase');
    db.close();
  });
});

describe('the review-queue limit (VM-2126): dev paused, test at once, in both modes', () => {
  const full = { review: 15, limit: 15 };
  it('direct: a full queue closes a young dev phase and makes test due at once', () => {
    const idle: DirectRuns = { active: { dev: 0, merge: 0, test: 0 }, last: null, devSince: null };
    const work = { forced: null, merge: false, dev: true, test: true, now: NOW, reviewFull: full };
    expect(directChoice(work, { ...idle, last: 'test' }, 4)).toMatchObject({
      mode: 'test',
      reason: 'test phase: 15 in review, limit 15 (workflow.max_review_tasks)',
      phase: { current: 'test' },
    });
    // Dev runs active (30 min into the phase): no more, they finish and the test phase follows.
    expect(
      directChoice(work, { active: { dev: 2, merge: 0, test: 0 }, last: 'dev', devSince: hoursAgo(0.5) }, 4),
    ).toMatchObject({
      mode: null,
      reason:
        'dev phase closed: 15 in review, limit 15 (workflow.max_review_tasks): waits for 2 dev runs, then merge and test',
    });
    // A merge goes first; with nothing testable dev waits, it does not start.
    expect(directChoice({ ...work, merge: true }, idle, 4).mode).toBe('merge');
    expect(directChoice({ ...work, test: false, testHeld: 'held' }, idle, 4)).toMatchObject({
      mode: null,
      reason: 'dev paused: 15 in review, limit 15 (workflow.max_review_tasks); test waits: held',
    });
    // Below the limit: the dev phase as usual.
    expect(directChoice({ ...work, reviewFull: null }, { ...idle, last: 'test' }, 4).mode).toBe('dev');
  });

  it('parallel: test first with the reason, never dev', () => {
    expect(parallelChoice({ ...base, test: true, reviewFull: full })).toEqual({
      mode: 'test',
      reason: 'tasks to verify; dev paused: 15 in review, limit 15 (workflow.max_review_tasks)',
    });
    expect(parallelChoice({ ...base, reviewFull: full })).toEqual({
      mode: null,
      reason: 'dev paused: 15 in review, limit 15 (workflow.max_review_tasks)',
    });
    expect(parallelChoice({ ...base, reviewFull: null }).mode).toBe('dev');
  });

  it('selectMode reads workflow.max_review_tasks over the counted review queue; 0 = off', () => {
    const mdb = memoryDb();
    const p = mdb.repos.projects.create({ slug: 'q', name: 'q' } as never);
    mdb.repos.tasks.create({ project_id: p.id, title: 'dev', status: 'ready' } as never);
    for (const t of ['a', 'b']) mdb.repos.tasks.create({ project_id: p.id, title: t, status: 'review' } as never);
    // Merge tasks in review do not count.
    mdb.repos.tasks.create({ project_id: p.id, title: 'm', type: 'merge', status: 'review' } as never);
    const deps = { repos: mdb.repos, tasks: new TaskService({ db: mdb }) };
    const choose = (limit: number) =>
      selectMode(
        deps,
        p.id,
        { cycle: { max_hours: 4 }, workflow: { ...PARALLEL, max_review_tasks: limit } },
        null,
        NOW,
      );
    expect(choose(2)).toMatchObject({ mode: 'test', review_queue: { review: 2, limit: 2, full: true } });
    expect(choose(3)).toMatchObject({ review_queue: { review: 2, limit: 3, full: false } });
    expect(choose(3).reason).toBe('tasks to verify');
    expect(choose(0)).not.toHaveProperty('review_queue');
    mdb.close();
  });
});

describe('workflow.mode parallel: no phases, no cycle (VM-1786)', () => {
  const at = (i: Partial<ModeInput>) => parallelChoice({ ...base, ...i });
  it('merge, then pre-merge gates, then tasks to verify, then dev; a full cycle never holds dev back', () => {
    expect(at({ merge: true, test: true }).mode).toBe('merge');
    expect(at({ preGates: 1, test: true })).toEqual({ mode: 'test', reason: '1 pre-merge gate waiting (held merges)' });
    expect(at({ test: true })).toEqual({ mode: 'test', reason: 'tasks to verify' });
    expect(at({ cycle: cyc({ in_progress: 3, review: 9 }) })).toEqual({ mode: 'dev', reason: 'dev task ready' });
    expect(at({ dev: false })).toEqual({ mode: null, reason: 'no work in any mode' });
  });

  it('tasks in review no test run can take: dev, with the reason why test waits; a forced mode wins', () => {
    expect(at({ test: false, review: 2, testHeld: 'review tasks wait for the owner' })).toEqual({
      mode: 'dev',
      reason: 'dev task ready; test waits: review tasks wait for the owner',
    });
    expect(at({ forced: 'test' }).mode).toBe('test');
    expect(at({ forced: 'dev', merge: true }).mode).toBe('merge');
  });

  it('selectMode switches on workflow.mode parallel', () => {
    const mdb = memoryDb();
    const p = mdb.repos.projects.create({ slug: 'par', name: 'par' } as never);
    mdb.repos.tasks.create({ project_id: p.id, title: 'dev', status: 'ready' } as never);
    mdb.repos.tasks.create({ project_id: p.id, title: 'verify', status: 'review' } as never);
    const deps = { repos: mdb.repos, tasks: new TaskService({ db: mdb }) };
    const choose = (mode: 'direct' | 'parallel') =>
      selectMode(
        deps,
        p.id,
        { cycle: { max_hours: 4 }, workflow: { mode, max_dev_runs: 4, max_merge_test_runs: 2 } } as never,
        null,
        NOW,
      );
    // Parallel: the review task is verified at once; direct: the dev phase comes first.
    expect(choose('parallel')).toMatchObject({ mode: 'test', reason: 'tasks to verify' });
    expect(choose('parallel').phase).toBeUndefined();
    expect(choose('direct')).toMatchObject({ mode: 'dev', phase: { current: 'dev' } });
    mdb.close();
  });
});
