// Mode choice (SPEC §6.2, task 47; mode choice v2 with work cycles, VM-1606): the rule table, the cycle and counters
// from tasks and the run history, and the API/run start.
import type { WorkMode } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { CycleState } from '../tasks/review-gate.js';
import { TaskService } from '../tasks/service.js';
import { chooseMode, runCounters, selectMode, type ModeInput } from './mode.js';
import { taskMode } from './service.js';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
/** A cycle of size 5 with `in_progress` + `review` filled. */
const cyc = (c: Partial<CycleState> = {}): CycleState => {
  const size = c.size ?? 5;
  const in_progress = c.in_progress ?? 0;
  const review = c.review ?? 0;
  return { size, max_hours: 4, in_progress, review, room: size - in_progress - review, oldest_review_at: null, ...c };
};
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

describe('chooseMode (SPEC §6.2, mode choice v2 VM-1606)', () => {
  const cases: [string, Partial<ModeInput>, WorkMode | null, RegExp][] = [
    ['dev task, room', {}, 'dev', /dev task ready \(cycle room 5 of 5\)/],
    ['merge task first', { merge: true, test: true, review: 9 }, 'merge', /merge task/],
    ['merge task before a forced test', { merge: true, forced: 'test' }, 'merge', /merge task/],
    ['forced merge', { merge: true, forced: 'merge' }, 'merge', /forced merge/],
    ['forced test without anything to test', { forced: 'test' }, 'test', /forced test/],
    [
      'forced dev although a cycle is full',
      { forced: 'dev', test: true, cycle: cyc({ review: 5 }) },
      'dev',
      /forced dev/,
    ],
    [
      'cycle full, nothing in progress',
      { test: true, review: 5, cycle: cyc({ review: 5 }) },
      'test',
      /cycle full \(5\/5 tasks\), nothing in progress/,
    ],
    [
      'cycle full, tasks still in progress: wait',
      { test: true, review: 3, cycle: cyc({ review: 3, in_progress: 2 }) },
      null,
      /cycle full \(5\/5 tasks\): waiting for 2 tasks in progress/,
    ],
    ['room left', { test: true, review: 4, cycle: cyc({ review: 4 }) }, 'dev', /cycle room 1 of 5/],
    [
      'closed early: the oldest review task waited max_hours',
      { test: true, review: 1, cycle: cyc({ review: 1, in_progress: 2, oldest_review_at: hoursAgo(5) }) },
      'test',
      /cycle closed: the oldest review task waits 5 h \(max 4 h\)/,
    ],
    [
      'a young review task',
      { test: true, review: 1, cycle: cyc({ review: 1, oldest_review_at: hoursAgo(1) }) },
      'dev',
      /dev task ready/,
    ],
    [
      'no count trigger: dev runs since a test alone',
      { devRunsSinceTest: 9, lastTestAt: hoursAgo(9), untestedSince: hoursAgo(9) },
      'dev',
      /dev task ready/,
    ],
    ['only test work', { dev: false, test: true, review: 1, cycle: cyc({ review: 1 }) }, 'test', /no dev task/],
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
    const pick = (now: number) =>
      selectMode({ repos: db.repos, tasks }, project.id, { cycle: { size: 3, max_hours: 2 } }, null, now);
    const now = Date.parse(reviewed.updated_at) + 60_000;
    const choice = pick(now);
    expect(choice.inputs?.cycle).toMatchObject({ size: 3, in_progress: 1, review: 1, room: 1 });
    expect(choice).toMatchObject({ mode: 'dev', reason: 'dev task ready (cycle room 1 of 3)' });
    // The oldest review task (its last change without a move event) waited past max_hours: the cycle closes early.
    expect(Date.parse(choice.inputs!.cycle.oldest_review_at!)).toBe(Date.parse(reviewed.updated_at));
    expect(pick(now + 2.1 * 3_600_000)).toMatchObject({ mode: 'test', reason: /cycle closed/ });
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
    const cycle = { size: 2, max_hours: 4 };
    const pick = () => selectMode({ repos: db.repos, tasks }, project.id, { cycle }, null, NOW);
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
    expect(pick()).toMatchObject({ mode: 'test', reason: 'cycle full (2/2 tasks), nothing in progress' });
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
    expect(pick({ review: 7, cycle: cyc({ size: 9, review: 7, oldest_review_at: hoursAgo(5) }) })).toEqual({
      mode: 'dev',
      reason: `dev task ready (cycle room 2 of 9); test waits: ${held}`,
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
    const cycle = { size: 2, max_hours: 4 };
    const pick = () => selectMode({ repos: db.repos, tasks }, project.id, { cycle }, null, NOW);
    const why = `review tasks wait for the owner's merge review ${hold.key}`;
    expect(pick()).toMatchObject({
      mode: 'dev',
      reason: `dev task ready (cycle room 2 of 2); test waits: ${why}`,
      inputs: { review: 2, test_work: false, test_held: why },
    });
    // Parallel test sessions count only what a test run can take (the scheduler's testBacklog).
    expect(tasks.testableCount(project.id)).toBe(0);
    // The owner merges: the hold task is done, the review tasks are test work again.
    db.repos.tasks.update(hold.id, { status: 'done' });
    const after = pick();
    expect(after).toMatchObject({ mode: 'test', reason: 'cycle full (2/2 tasks), nothing in progress' });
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
    const cycle = { size: 2, max_hours: 4 };
    expect(selectMode({ repos: db.repos, tasks }, project.id, { cycle }, null, NOW)).toMatchObject({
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
      selectMode({ repos: db.repos, tasks }, project.id, { cycle: { size: 10, max_hours: 4 } }, null, NOW);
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
