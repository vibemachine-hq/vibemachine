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
    ['max hours since the last test', { devRunsSinceTest: 1, lastTestAt: hoursAgo(5) }, 'test', /5 h since/],
    ['max hours but no dev run since', { lastTestAt: hoursAgo(50) }, 'dev', /dev task/],
    ['never tested: hours since the first dev run', { devRunsSinceTest: 1, lastTestAt: hoursAgo(4) }, 'test', /4 h/],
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
    expect(at({ devRunsSinceTest: 1, lastTestAt: hoursAgo(5), test: true, review: 1 })).toBe('test');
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

describe('selectMode over tasks and runs', () => {
  it('counts dev runs started since the last test run and finds actionable work per mode', () => {
    const db = memoryDb();
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const run = (mode: WorkMode, startedHoursAgo: number | null) => {
      const r = db.repos.runs.create({
        project_id: project.id,
        mode,
        node_id: node.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never);
      if (startedHoursAgo !== null) db.repos.runs.update(r.id, { started_at: hoursAgo(startedHoursAgo) } as never);
    };
    expect(runCounters(db.repos, project.id)).toEqual({ devRunsSinceTest: 0, lastTestAt: null, tested: false });
    run('dev', 10);
    expect(runCounters(db.repos, project.id)).toEqual({ devRunsSinceTest: 1, lastTestAt: hoursAgo(10), tested: false });
    run('test', 3);
    run('test', null); // queued, never started: not the last test
    run('dev', 2);
    run('dev', null);
    expect(runCounters(db.repos, project.id)).toEqual({ devRunsSinceTest: 1, lastTestAt: hoursAgo(3), tested: true });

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
