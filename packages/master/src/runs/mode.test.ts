// Mode choice (SPEC §6.2, task 47): the rule table, counters from the run history, and the API/run start.
import type { WorkMode } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TaskService } from '../tasks/service.js';
import { chooseMode, closedModes, runCounters, selectMode, type ModeInput } from './mode.js';
import { taskMode } from './service.js';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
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
  alternation: { test_every_runs: 2, test_max_hours: 4, test_review_threshold: 5, review_gate: true },
};

describe('chooseMode (SPEC §6.2)', () => {
  const cases: [string, Partial<ModeInput>, WorkMode | null, RegExp][] = [
    ['dev task, nothing due', {}, 'dev', /dev task ready/],
    ['merge task first', { merge: true, test: true, review: 9 }, 'merge', /merge task/],
    ['merge task before a forced test', { merge: true, forced: 'test' }, 'merge', /merge task/],
    ['forced merge', { merge: true, forced: 'merge' }, 'merge', /forced merge/],
    ['forced test without anything to test', { forced: 'test' }, 'test', /forced test/],
    ['forced dev although test is due', { forced: 'dev', test: true, review: 7 }, 'dev', /forced dev/],
    ['review threshold reached', { test: true, review: 5 }, 'test', /5 tasks in review \(threshold 5\)/],
    ['review below threshold', { test: true, review: 4 }, 'dev', /dev task/],
    ['every 2 dev runs', { devRunsSinceTest: 2, lastTestAt: hoursAgo(1) }, 'test', /2 dev runs since the last test/],
    ['1 dev run, recent test', { devRunsSinceTest: 1, lastTestAt: hoursAgo(1) }, 'dev', /dev task/],
    [
      'max hours since the oldest untested run ended',
      { devRunsSinceTest: 1, lastTestAt: hoursAgo(9), untestedSince: hoursAgo(5) },
      'test',
      /oldest untested run ended 5 h ago \(max 4 h\)/,
    ],
    // VM-771: the last test long ago, but the untested work is young.
    [
      'last test long ago, untested work young',
      { devRunsSinceTest: 1, lastTestAt: hoursAgo(9), untestedSince: hoursAgo(1) },
      'dev',
      /dev task/,
    ],
    ['max hours but no dev run since', { lastTestAt: hoursAgo(50) }, 'dev', /dev task/],
    [
      'never tested: hours since the first dev run ended',
      { devRunsSinceTest: 1, lastTestAt: hoursAgo(6), untestedSince: hoursAgo(4) },
      'test',
      /4 h/,
    ],
    ['only test work', { dev: false, test: true, review: 1 }, 'test', /no dev task, tasks to verify/],
    ['no work at all', { dev: false }, null, /no work/],
    ['dev runs since test but no dev task', { dev: false, devRunsSinceTest: 3 }, 'test', /3 dev runs/],
  ];
  it('count trigger off (the default, task 532): dev work goes on until the threshold, no work or max hours', () => {
    const off = { ...base.alternation, test_every_runs: null };
    const at = (input: Partial<ModeInput>) => chooseMode({ ...base, alternation: off, ...input }).mode;
    expect(at({ devRunsSinceTest: 5, lastTestAt: hoursAgo(1), test: true, review: 3 })).toBe('dev');
    expect(at({ devRunsSinceTest: 5, lastTestAt: hoursAgo(1), test: true, review: 5 })).toBe('test');
    expect(at({ devRunsSinceTest: 1, lastTestAt: hoursAgo(1), test: true, review: 1, dev: false })).toBe('test');
    expect(
      at({ devRunsSinceTest: 1, lastTestAt: hoursAgo(5), untestedSince: hoursAgo(5), test: true, review: 1 }),
    ).toBe('test');
  });
  it.each(cases)('%s', (_name, input, mode, reason) => {
    const c = chooseMode({ ...base, ...input });
    expect(c.mode).toBe(mode);
    expect(c.reason).toMatch(reason);
  });

  it('mode windows (VM-188): a closed mode is skipped, the next mode with work runs; forced is not held', () => {
    const closed = (modes: WorkMode[]) => Object.fromEntries(modes.map((m) => [m, ['22:00-06:00']]));
    const at = (input: Partial<ModeInput>) => chooseMode({ ...base, ...input });
    // A waiting merge task does not hold dev work while merge is closed.
    expect(at({ merge: true, closed: closed(['merge']) })).toMatchObject({ mode: 'dev' });
    // A due test waits for its window; dev runs meanwhile.
    expect(at({ test: true, review: 9, closed: closed(['test']) })).toMatchObject({ mode: 'dev' });
    // Dev closed: tasks to verify run a test session instead.
    expect(at({ test: true, review: 1, closed: closed(['dev']) })).toMatchObject({
      mode: 'test',
      reason: 'dev outside its work windows, tasks to verify',
    });
    // Every mode with work closed: nothing, and the reason names the windows.
    expect(at({ merge: true, test: true, closed: closed(['merge', 'test', 'dev']) })).toEqual({
      mode: null,
      reason:
        'merge outside its work windows (22:00-06:00); test outside its work windows (22:00-06:00); ' +
        'dev outside its work windows (22:00-06:00)',
    });
    // Closed modes without work are not named.
    expect(at({ closed: closed(['test']), dev: true })).toMatchObject({ mode: 'dev' });
    expect(at({ dev: false, closed: closed(['test']) })).toMatchObject({ mode: null, reason: 'no work in any mode' });
    // The owner's forced mode is not held; a waiting merge task preempts it only while merge is open.
    expect(at({ forced: 'dev', closed: closed(['dev']) })).toMatchObject({ mode: 'dev', reason: 'forced dev' });
    expect(at({ forced: 'test', merge: true, closed: closed(['merge']) })).toMatchObject({ mode: 'test' });
  });

  it('closedModes reads schedule.mode_windows in the owner time zone (VM-188)', () => {
    // NOW is 12:00 UTC: 13:00 in Berlin (UTC+1 in November).
    const schedule = (dev: string[], timezone = 'UTC') => ({ timezone, mode_windows: { dev, test: [], merge: [] } });
    expect(closedModes(schedule([]), NOW)).toEqual({});
    expect(closedModes(schedule(['09:00-17:00']), NOW)).toEqual({});
    expect(closedModes(schedule(['22:00-06:00']), NOW)).toEqual({ dev: ['22:00-06:00'] });
    expect(closedModes(schedule(['12:30-14:00'], 'Europe/Berlin'), NOW)).toEqual({});
    expect(closedModes(schedule(['12:30-14:00']), NOW)).toEqual({ dev: ['12:30-14:00'] });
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

// VM-771: `test_max_hours` counts from the oldest untested work, not from the last test.
describe('test due by time after an idle gap (VM-771)', () => {
  const T = Date.parse('2026-12-05T10:00:00.000Z');
  const at = (h: number) => new Date(T + h * 3_600_000).toISOString();
  const alternation = { test_every_runs: null, test_max_hours: 2, test_review_threshold: 5, review_gate: true };
  function setup() {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    db.repos.tasks.create({ project_id: project.id, title: 'Build', status: 'ready' } as never);
    const run = (mode: WorkMode, start: number, end: number | null = null) => {
      const r = db.repos.runs.create({
        project_id: project.id,
        mode,
        node_id: node.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never);
      db.repos.runs.update(r.id, { started_at: at(start), ...(end !== null ? { ended_at: at(end) } : {}) } as never);
      return r;
    };
    const tasks = new TaskService({ db });
    const pick = (h: number) =>
      selectMode({ repos: db.repos, tasks }, project.id, { alternation }, null, T + h * 3_600_000);
    return { db, run, pick };
  }

  it('idle for 5 h, a dev run starts: no test while it runs; due 2 h after it ended', () => {
    const { db, run, pick } = setup();
    run('test', 0, 0.5);
    const dev = run('dev', 5);
    // Running: the other streams' dev runs may start (the choice stays dev).
    expect(pick(5.1)).toMatchObject({ mode: 'dev', reason: 'dev task ready', inputs: { dev_runs_since_test: 0 } });
    expect(pick(5.9).mode).toBe('dev');
    db.repos.runs.update(dev.id, { ended_at: at(6) } as never);
    expect(pick(6)).toMatchObject({ mode: 'dev', inputs: { dev_runs_since_test: 1, untested_since: at(6) } });
    expect(pick(7.9).mode).toBe('dev');
    expect(pick(8)).toMatchObject({ mode: 'test', reason: 'oldest untested run ended 2 h ago (max 2 h)' });
  });

  it('dev runs ending all the time since the test: due 2 h after the first ended, as before', () => {
    const { run, pick } = setup();
    run('test', 0, 0.5);
    run('dev', 0.6, 1);
    run('dev', 1.1, 2);
    run('dev', 2.1, 2.9);
    run('dev', 3); // running
    expect(pick(2.9).mode).toBe('dev');
    expect(pick(3)).toMatchObject({ mode: 'test', inputs: { dev_runs_since_test: 3, untested_since: at(1) } });
  });

  it('no dev run since the last test: never due by time', () => {
    const { run, pick } = setup();
    run('test', 0, 0.5);
    expect(pick(50)).toMatchObject({ mode: 'dev', inputs: { dev_runs_since_test: 0, untested_since: null } });
  });

  it('the review threshold still makes it due earlier', () => {
    const { db, run, pick } = setup();
    run('test', 0, 0.5);
    run('dev', 5, 6);
    const project = db.repos.projects.list()[0]!;
    for (const title of ['A', 'B', 'C', 'D', 'E']) {
      db.repos.tasks.create({ project_id: project.id, title, status: 'review' } as never);
    }
    expect(pick(6.1)).toMatchObject({ mode: 'test', reason: '5 tasks in review (threshold 5)' });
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
    const alternation = { test_every_runs: 2, test_max_hours: 4, test_review_threshold: 2, review_gate: true };
    const pick = () => selectMode({ repos: db.repos, tasks }, project.id, { alternation }, null, NOW);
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
    expect(pick()).toMatchObject({ mode: 'test', reason: '2 tasks in review (threshold 2)' });
    db.repos.tasks.create({ project_id: project.id, title: 'Merge', type: 'merge', status: 'ready' } as never);
    expect(pick()).toMatchObject({ mode: 'merge', inputs: { merge_work: true } });
    db.close();
  });
});

describe('tasks in review no test run can take (VM-1540)', () => {
  it('make no test due on the counters, and the reason says why test waits', () => {
    const held = "review tasks wait for the owner's merge review P-9";
    const pick = (over: Partial<ModeInput>) => chooseMode({ ...base, testHeld: held, ...over });
    // The review threshold, the count trigger and the max hours would each make a test due.
    expect(pick({ review: 7, devRunsSinceTest: 3, lastTestAt: hoursAgo(9), untestedSince: hoursAgo(5) })).toEqual({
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
    const alternation = { test_every_runs: 1, test_max_hours: 4, test_review_threshold: 2, review_gate: true };
    const pick = () => selectMode({ repos: db.repos, tasks }, project.id, { alternation }, null, NOW);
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
    expect(after).toMatchObject({ mode: 'test', reason: '2 tasks in review (threshold 2)' });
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
    const alternation = { test_every_runs: null, test_max_hours: 4, test_review_threshold: 1, review_gate: true };
    expect(selectMode({ repos: db.repos, tasks }, project.id, { alternation }, null, NOW)).toMatchObject({
      mode: 'dev',
      inputs: { test_held: `no task in review can be verified now: ${t.key} waits for ${dep.key} (ready)` },
    });
    db.close();
  });
});
