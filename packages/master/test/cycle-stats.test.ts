// Work cycle measures (task VM-1600): GET /projects/:id/cycle/stats over seeded runs and events — every measure, an
// empty window, the per-mode/lane split, the run length buckets, the review lookback and the token scopes.
import type { CycleStats, RunMode, RunStatus } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { projectCycleStats } from '../src/runs/cycle-stats.js';
import { memoryDb } from './db.js';

/** End of every window here: no test depends on the wall clock. */
const UNTIL = '2026-12-10T12:00:00.000Z';
const at = (hoursBefore: number) => new Date(Date.parse(UNTIL) - hoursBefore * 3_600_000).toISOString();

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let projectSeq = 0;
beforeAll(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterAll(async () => {
  await app.close();
  db.close();
});

const project = () => db.repos.projects.create({ slug: `p${++projectSeq}`, name: `P${projectSeq}` });

interface RunSeed {
  mode?: RunMode;
  status?: RunStatus;
  /** Hours before UNTIL the run ended. */
  endedAgo?: number;
  minutes?: number;
  started?: boolean;
  lane?: string;
  role?: 'gate' | 'tasks';
  tasks?: number;
  context?: [number, number];
}

function seedRun(projectId: string, s: RunSeed = {}) {
  const run = db.repos.runs.create({
    project_id: projectId,
    mode: s.mode ?? 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: s.status ?? 'succeeded',
  });
  const ended = at(s.endedAgo ?? 1);
  db.repos.runs.update(run.id, {
    ended_at: ended,
    started_at: s.started === false ? null : new Date(Date.parse(ended) - (s.minutes ?? 30) * 60_000).toISOString(),
    lane_id: s.lane ?? null,
    test_role: s.role ?? null,
    task_ids: Array.from({ length: s.tasks ?? 0 }, (_, i) => `t${i}`),
    context_tokens: s.context?.[0] ?? null,
    context_window: s.context?.[1] ?? null,
  });
  return run.id;
}

let eventSeq = 0;
function seedEvent(
  projectId: string,
  type: string,
  hoursAgo: number,
  ids: { run_id?: string; task_id?: string },
  data: Record<string, unknown>,
) {
  db.sqlite
    .prepare(
      'INSERT INTO events (id, ts, type, project_id, actor, data, task_id, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      `ev${++eventSeq}`,
      at(hoursAgo),
      type,
      projectId,
      'system',
      JSON.stringify(data),
      ids.task_id ?? null,
      ids.run_id ?? null,
    );
}

const merge = (projectId: string, runId: string, hoursAgo: number, conflict = false, status?: string) =>
  seedEvent(
    projectId,
    conflict ? 'run.merge_conflict' : 'run.merged',
    hoursAgo,
    { run_id: runId },
    {
      repo: 'workspace',
      result: { status: status ?? (conflict ? 'conflict' : 'fast_forward') },
    },
  );

const move = (projectId: string, task: string, hoursAgo: number, data: Record<string, unknown>) =>
  seedEvent(projectId, 'task.updated', hoursAgo, { task_id: task }, { task: { big: 'x'.repeat(100) }, ...data });

const stats = (projectId: string, days = 7) =>
  projectCycleStats(db.repos.cycleStats, projectId, { days, until: UNTIL, now: 0 });

describe('cycle stats (task VM-1600)', () => {
  it('an empty window: zero counts, null rates and spreads, later measures null', () => {
    const p = project();
    // Outside the window: ended 8 days before, and another project's run.
    merge(p.id, seedRun(p.id, { endedAgo: 8 * 24 }), 8 * 24, true);
    seedRun(project().id);
    const s = stats(p.id);
    expect(s.window).toEqual({ since: '2026-12-03T12:00:00.000Z', until: UNTIL, days: 7 });
    expect(s.runs).toEqual({ dev: 0, dev_lane: 0, test: 0, merge: 0 });
    expect(s.run_merges).toMatchObject({ merges: 0, conflicts: 0, rate: null, by_group: [] });
    expect(s.run_merges.by_dev_length.map((b) => [b.bucket, b.merges, b.rate])).toEqual([
      ['<20', 0, null],
      ['20-40', 0, null],
      ['40-80', 0, null],
      ['>80', 0, null],
    ]);
    expect(s.merge_runs).toEqual({
      count: 0,
      per_week: 0,
      minutes: { median: null, p75: null, p90: null, max: null },
      tasks_per_run: null,
    });
    expect(s.review).toMatchObject({ verified: 0, rejected: 0, rejection_rate: null });
    expect(s.review.hours_to_verified.median).toBeNull();
    expect(s.dev_runs.tasks_per_run).toEqual({ mean: null, median: null, max: null });
    expect(s.dev_runs.context_share).toMatchObject({ runs: 0, median: null, median_8_plus_tasks: null });
    expect(s.gate_sessions).toEqual({ sessions: 0, failed: 0, failed_per_week: 0 });
    expect(s.released_after_failure).toEqual({ failed_runs: 0, tasks: 0, per_failed_run: null });
    expect(s).toMatchObject({
      per_task_merges: null,
      fallback_merge_tasks: null,
      cycle_time_hours: null,
      dev_idle_minutes: null,
      owner_checks: { answered: 0, failed: 0, failed_rate: null, by_verified_in: [] },
      pre_merge_gates: { gates: 0, passed: 0, failed: 0, overridden: 0, pending: 0, held_minutes_total: 0 },
    });
  });

  it('run-end merges and conflicts per merge, split by mode and main stream vs lane', () => {
    const p = project();
    const main = seedRun(p.id, { minutes: 10 });
    const lane = seedRun(p.id, { lane: 'L1', minutes: 50 });
    const test = seedRun(p.id, { mode: 'test' });
    const mergeRun = seedRun(p.id, { mode: 'merge' });
    // The main-stream dev run merges two repos, one conflicts; the lane run conflicts once of two.
    merge(p.id, main, 2);
    merge(p.id, main, 2, true);
    merge(p.id, lane, 3, true);
    merge(p.id, lane, 4, false, 'merged');
    merge(p.id, test, 5);
    merge(p.id, mergeRun, 6);
    // Not counted: a branch cleanup, a merge of a run that is gone, one before the window.
    merge(p.id, mergeRun, 6, false, 'branch_deleted');
    seedEvent(p.id, 'run.merged', 2, { run_id: 'gone' }, { result: { status: 'fast_forward' } });
    merge(p.id, main, 8 * 24);
    const s = stats(p.id).run_merges;
    expect(s).toMatchObject({ merges: 6, conflicts: 2, rate: 0.333 });
    expect(s.by_group).toEqual([
      { group: 'dev', merges: 4, conflicts: 2, rate: 0.5 },
      { group: 'dev_main', merges: 2, conflicts: 1, rate: 0.5 },
      { group: 'dev_lane', merges: 2, conflicts: 1, rate: 0.5 },
      { group: 'test', merges: 1, conflicts: 0, rate: 0 },
      { group: 'merge', merges: 1, conflicts: 0, rate: 0 },
    ]);
  });

  it('conflict rate by dev run length: <20, 20-40, 40-80, >80 minutes (bounds go up)', () => {
    const p = project();
    for (const [minutes, conflict] of [
      [5, false],
      [19.9, true],
      [20, true],
      [39, false],
      [40, true],
      [80, true],
      [200, false],
    ] as const) {
      merge(p.id, seedRun(p.id, { minutes }), 1, conflict);
    }
    // A test run's merge is no dev length.
    merge(p.id, seedRun(p.id, { mode: 'test', minutes: 5 }), 1, true);
    expect(stats(p.id).run_merges.by_dev_length).toEqual([
      { bucket: '<20', min_minutes: 0, max_minutes: 20, merges: 2, conflicts: 1, rate: 0.5 },
      { bucket: '20-40', min_minutes: 20, max_minutes: 40, merges: 2, conflicts: 1, rate: 0.5 },
      { bucket: '40-80', min_minutes: 40, max_minutes: 80, merges: 1, conflicts: 1, rate: 1 },
      { bucket: '>80', min_minutes: 80, max_minutes: null, merges: 2, conflicts: 1, rate: 0.5 },
    ]);
  });

  it('review → verified from the last move into review, also one before the window; rejections are review → ready', () => {
    const p = project();
    // A: into review 10 days ago (lookback), verified 1 h ago → 239 h.
    move(p.id, 'A', 240, { action: 'review', from: 'in_progress', to: 'review' });
    move(p.id, 'A', 1, { action: 'verify', from: 'review', to: 'done' });
    // B: rejected, back in review, verified 2 h after its last review move.
    move(p.id, 'B', 10, { action: 'review', from: 'in_progress', to: 'review' });
    move(p.id, 'B', 9, { action: 'reject', from: 'review', to: 'ready' });
    move(p.id, 'B', 5, { action: 'review', from: 'in_progress', to: 'review' });
    move(p.id, 'B', 3, { action: 'verify', from: 'review', to: 'done' });
    // C: 1 h; D: released from review after a lost run (a rejection too).
    move(p.id, 'C', 4, { action: 'review', from: 'in_progress', to: 'review' });
    move(p.id, 'C', 3, { action: 'verify', from: 'review', to: 'verified' });
    move(p.id, 'D', 6, { action: 'review', from: 'in_progress', to: 'review' });
    move(p.id, 'D', 5, { action: 'released', from: 'review', to: 'ready', run_status: 'lost' });
    // Before the window: neither a verification nor a rejection of this window.
    move(p.id, 'E', 300, { action: 'review', from: 'in_progress', to: 'review' });
    move(p.id, 'E', 299, { action: 'verify', from: 'review', to: 'done' });
    move(p.id, 'F', 299, { action: 'reject', from: 'review', to: 'ready' });
    // Another project's verification.
    move(project().id, 'G', 1, { action: 'verify', from: 'review', to: 'done' });
    const s = stats(p.id).review;
    expect(s).toMatchObject({ verified: 3, rejected: 2, rejection_rate: 0.4 });
    expect(s.hours_to_verified).toEqual({ median: 2, p75: 239, p90: 239, max: 239 });
  });

  it('dev runs: length, tasks per run and the context share at the end; merge runs per week', () => {
    const p = project();
    seedRun(p.id, { minutes: 10, tasks: 1, context: [100_000, 1_000_000] });
    seedRun(p.id, { minutes: 30, tasks: 2, context: [200_000, 1_000_000] });
    seedRun(p.id, { minutes: 60, tasks: 9, context: [370_000, 1_000_000], lane: 'L1' });
    seedRun(p.id, { tasks: 8, context: [300_000, 1_000_000], started: false, status: 'failed' });
    seedRun(p.id, { tasks: 0 });
    // Merge runs: 3 in 14 days = 1.5 a week.
    seedRun(p.id, { mode: 'merge', minutes: 6, tasks: 1 });
    seedRun(p.id, { mode: 'merge', minutes: 4, tasks: 2, endedAgo: 9 * 24 });
    seedRun(p.id, { mode: 'merge', minutes: 8, tasks: 1, endedAgo: 12 * 24 });
    const week = stats(p.id);
    expect(week.runs).toEqual({ dev: 5, dev_lane: 1, test: 0, merge: 1 });
    expect(week.dev_runs.runs).toBe(5);
    expect(week.dev_runs.minutes).toEqual({ median: 30, p75: 30, p90: 60, max: 60 });
    expect(week.dev_runs.tasks_per_run).toEqual({ mean: 4, median: 2, max: 9 });
    expect(week.dev_runs.context_share).toEqual({
      runs: 4,
      median: 0.2,
      p75: 0.3,
      p90: 0.37,
      max: 0.37,
      median_8_plus_tasks: 0.3,
    });
    const two = stats(p.id, 14).merge_runs;
    expect(two).toEqual({
      count: 3,
      per_week: 1.5,
      minutes: { median: 6, p75: 8, p90: 8, max: 8 },
      tasks_per_run: 1.33,
    });
  });

  it('gate-session failures and tasks released after failed or lost runs', () => {
    const p = project();
    seedRun(p.id, { mode: 'test', role: 'gate' });
    seedRun(p.id, { mode: 'test', role: 'gate', status: 'failed' });
    seedRun(p.id, { mode: 'test', role: 'gate', status: 'lost' });
    seedRun(p.id, { mode: 'test', role: 'tasks', status: 'failed' });
    seedRun(p.id, { mode: 'dev', status: 'lost' });
    seedRun(p.id, { mode: 'research', status: 'failed' });
    move(p.id, 'A', 2, { action: 'released', from: 'in_progress', to: 'ready', run_status: 'lost' });
    move(p.id, 'B', 2, { action: 'released', from: 'review', to: 'ready', run_status: 'lost' });
    move(p.id, 'C', 2, { action: 'released', from: 'in_progress', to: 'ready', run_status: 'failed' });
    // Not after a failure: a run that hit its limit, a hand release.
    move(p.id, 'D', 2, { action: 'released', from: 'in_progress', to: 'ready', run_status: 'limited' });
    move(p.id, 'E', 2, { action: 'release', from: 'in_progress', to: 'ready' });
    const s = stats(p.id);
    expect(s.gate_sessions).toEqual({ sessions: 3, failed: 2, failed_per_week: 2 });
    expect(s.released_after_failure).toEqual({ failed_runs: 4, tasks: 3, per_failed_run: 0.75 });
  });

  it('per-task merges vs fallback merge tasks (VM-1605)', () => {
    const p = project();
    const dev = seedRun(p.id, { minutes: 50 });
    const merged = (task: string, hoursAgo: number, repos: number, waited?: number) =>
      seedEvent(
        p.id,
        'task.merged',
        hoursAgo,
        { run_id: dev, task_id: task },
        {
          repos: Array.from({ length: repos }, (_, i) => ({ repo: `r${i}` })),
          ...(waited === undefined ? {} : { waited_ms: waited }),
        },
      );
    const conflict = (task: string, hoursAgo: number) =>
      seedEvent(p.id, 'task.merge_conflict', hoursAgo, { run_id: dev, task_id: task }, { repo: 'r0', files: ['a'] });
    merged('A', 5, 1, 30_000);
    conflict('B', 4);
    conflict('B', 3.5);
    merged('B', 3, 2, 90_000);
    merged('C', 2, 1); // an older record without waited_ms
    merged('D', 9 * 24, 1, 60_000); // outside the window
    // Run-end merges: a dev conflict is a fallback merge task, a test run's is not.
    merge(p.id, dev, 1, true);
    merge(p.id, dev, 1);
    merge(p.id, seedRun(p.id, { mode: 'test' }), 1, true);
    const s = stats(p.id);
    expect(s.per_task_merges).toEqual({
      merges: 6,
      conflicts: 2,
      rate: 0.333,
      attempts_over_one: 1,
      latency_minutes: { median: 0.5, p75: 1.5, p90: 1.5, max: 1.5 },
    });
    expect(s.fallback_merge_tasks).toEqual({ count: 1, per_week: 1 });
  });

  it('cycle time: first start → done of the tasks done in the window, in hours (VM-1607)', () => {
    const p = project();
    const done = (startedAgo: number, doneAgo: number) => {
      const t = db.repos.tasks.create({ project_id: p.id, title: `T${startedAgo}` });
      db.repos.tasks.update(t.id, { status: 'done', started_at: at(startedAgo), done_at: at(doneAgo) } as never);
    };
    done(5, 3); // 2 h
    done(10, 4); // 6 h
    done(30 * 24, 9 * 24); // done outside the window
    db.repos.tasks.create({ project_id: p.id, title: 'open' });
    expect(stats(p.id).cycle_time_hours).toEqual({ median: 2, p75: 6, p90: 6, max: 6 });
  });
});

describe('owner checks in cycle stats (VM-1662)', () => {
  it('counts owner checks answered failed in the window, by where the run checked them first', () => {
    const p = project();
    const check = (
      option: string | null,
      hoursAgo: number,
      where?: string,
      type: 'owner_task' | 'question' = 'owner_task',
    ) => {
      const item = db.repos.inbox.create({
        project_id: p.id,
        type,
        title: 'Owner check needed',
        context: `## Steps for the owner\nLook${where ? `\n\n## Evidence\n- Verified in: ${where}\n- Reference: r\n- Left for the owner: real Pi` : ''}`,
        options: [
          { key: 'done', label: 'Done' },
          { key: 'failed', label: 'Failed' },
        ],
        created_by: 'run:x',
      });
      if (option) {
        db.repos.inbox.update(item.id, {
          status: 'resolved',
          answer: { option, text: null, by: 'owner', at: at(hoursAgo) },
        });
      }
    };
    expect(stats(p.id).owner_checks).toEqual({ answered: 0, failed: 0, failed_rate: null, by_verified_in: [] });
    check('done', 1, 'test_machine');
    check('done', 2, 'test_machine');
    check('failed', 3, 'docker');
    check('failed', 4); // made before VM-1662: no evidence section
    check('done', 5, 'none');
    check('failed', 8 * 24, 'docker'); // answered before the window
    check(null, 1, 'docker'); // still open
    check('failed', 1, undefined, 'question'); // not an owner check
    expect(stats(p.id).owner_checks).toEqual({
      answered: 5,
      failed: 2,
      failed_rate: 0.4,
      by_verified_in: [
        { verified_in: 'docker', answered: 1, failed: 1 },
        { verified_in: 'test_machine', answered: 2, failed: 0 },
        { verified_in: 'none', answered: 1, failed: 0 },
        { verified_in: 'unknown', answered: 1, failed: 1 },
      ],
    });
  });

  it('pre-merge gates (VM-1700): results and owner overrides settled in the window, pending holds, hold time', () => {
    const p = project();
    const run = seedRun(p.id);
    const hold = (state: string, heldAgo: number, settledAgo: number | null, own = true) => {
      const t = db.repos.tasks.create({ project_id: p.id, title: `hold ${state}`, type: 'merge', status: 'backlog' });
      db.repos.tasks.update(t.id, {
        pre_gate: {
          state: state as 'pending',
          // A run's other tasks carry the hold's record too: counted once, on the hold task.
          hold: own ? t.key : 'X-1',
          run_id: run,
          reasons: ['shared area e2e/'],
          commands: ['pnpm test'],
          tests: null,
          held_at: at(heldAgo),
          settled_at: settledAgo === null ? null : at(settledAgo),
          by: settledAgo === null ? null : 'owner',
        },
      });
    };
    hold('passed', 3, 2); // 60 min
    hold('passed', 5, 4.5); // 30 min
    hold('failed', 2, 1.5); // 30 min
    hold('approved', 2, 1); // 60 min, the owner's card
    hold('pending', 1, null);
    hold('passed', 9 * 24, 8 * 24); // settled before the window
    hold('failed', 2, 1, false); // a held run's review task, not the hold
    expect(stats(p.id).pre_merge_gates).toEqual({
      gates: 3,
      passed: 2,
      failed: 1,
      overridden: 1,
      pending: 1,
      held_minutes_total: 180,
      held_minutes: { median: 30, p75: 60, p90: 60, max: 60 },
    });
  });
});

describe('footprints in cycle stats (VM-1610)', () => {
  it('lists the hot files; null prediction quality without per-task merges in the window', () => {
    const p = project();
    expect(stats(p.id).footprints).toEqual({ hot_files: ['docs/CONFIG.md'], parallel: null });
  });

  it('predicted vs actual overlap of tasks in progress at once in different runs; hot files never overlap', () => {
    const p = project();
    const task = (
      title: string,
      s: { paths?: string[]; labels?: string[]; startedAgo?: number; mergedAgo: number; run: string | null },
      changed: string[],
    ) => {
      const t = db.repos.tasks.create({
        project_id: p.id,
        title,
        ...(s.paths ? { paths: s.paths } : {}),
        ...(s.labels ? { labels: s.labels } : {}),
      } as never);
      const merged = { workspace: { sha: 'a', at: at(s.mergedAgo), run_id: s.run, base: 'b', paths: changed } };
      db.repos.tasks.update(t.id, {
        status: 'done',
        merged,
        ...(s.startedAgo === undefined ? {} : { started_at: at(s.startedAgo) }),
      } as never);
      return t;
    };
    // Before the window: 10 tasks that all changed docs/SPEC.md (hot), three `board` ones the board pages.
    for (let i = 0; i < 10; i++) {
      const board = i < 3;
      task(`old ${i}`, { mergedAgo: 8 * 24 + i, run: null, labels: [board ? 'board' : 'misc'] }, [
        'docs/SPEC.md',
        board ? 'packages/web/src/pages/board/Lanes.tsx' : `scripts/s${i}.mjs`,
      ]);
    }
    const [r1, r2, r3, r4] = [1, 2, 3, 4].map(() => seedRun(p.id));
    // A (paths) and B (text) changed one file: predicted and actual.
    task('A', { paths: ['packages/web/**'], startedAgo: 10, mergedAgo: 5, run: r1! }, [
      'packages/web/src/a.ts',
      'docs/SPEC.md',
    ]);
    task('Fix packages/web/src/b.ts', { startedAgo: 8, mergedAgo: 4, run: r2! }, ['packages/web/src/a.ts']);
    // C (learned from the board tasks: packages/web/src/pages/**) shares only the hot SPEC with A: a false alarm.
    task('C', { labels: ['board'], startedAgo: 9, mergedAgo: 3, run: r3! }, ['packages/cli/src/c.ts', 'docs/SPEC.md']);
    // D has no footprint and changed C's file: missed.
    task('D', { startedAgo: 7, mergedAgo: 2, run: r4! }, ['packages/cli/src/c.ts', 'pnpm-lock.yaml']);
    // E overlaps A in time but ran in A's run: no pair.
    task('E', { startedAgo: 30, mergedAgo: 9.5, run: r1! }, ['packages/web/src/a.ts']);
    const f = stats(p.id).footprints;
    expect(f.hot_files).toEqual(['docs/CONFIG.md', 'docs/SPEC.md']);
    expect(f.parallel).toEqual({
      tasks: 5,
      sources: { paths: 1, text: 1, learned: 1, none: 2 },
      pairs: 6,
      predicted: 2,
      actual: 2,
      both: 1,
      missed: 1,
      false_alarms: 1,
      without_footprint: 3,
      precision: 0.5,
      recall: 0.5,
    });
  });
});

describe('limited runs in cycle stats (VM-1811)', () => {
  it('counts work runs that ended limited and limit waits of kept sessions, per day, week and account', () => {
    const p = project();
    const a = db.repos.accounts.create({ provider: 'claude', name: `lim-a-${p.slug}`, kind: 'subscription' });
    const b = db.repos.accounts.create({ provider: 'claude', name: `lim-b-${p.slug}`, kind: 'subscription' });
    const onAccount = (id: string, account: string) => db.repos.runs.update(id, { account_id: account } as never);
    const idle = (runId: string, hoursAgo: number, account: string) =>
      seedEvent(p.id, 'run.idle', hoursAgo, { run_id: runId }, { run: { account_id: account }, reason: 'limit' });
    onAccount(seedRun(p.id, { status: 'limited', endedAgo: 2 }), a.id);
    onAccount(seedRun(p.id, { mode: 'test', endedAgo: 30 }), a.id);
    onAccount(seedRun(p.id, { status: 'limited', endedAgo: 50 }), b.id);
    // Not counted: a chat session, a run that ended before the window.
    onAccount(seedRun(p.id, { mode: 'chat', status: 'limited', endedAgo: 3 }), a.id);
    onAccount(seedRun(p.id, { status: 'limited', endedAgo: 8 * 24 }), a.id);
    // Kept 2 h, resumed, then finished.
    const kept = seedRun(p.id, { endedAgo: 3 });
    onAccount(kept, a.id);
    idle(kept, 10, a.id);
    seedEvent(p.id, 'run.limit_resumed', 8, { run_id: kept }, { account_id: a.id, moved: false });
    // Kept since before the window, ended limited 1 h into it: 1 h counted.
    const early = seedRun(p.id, { status: 'limited', endedAgo: 7 * 24 - 1 });
    onAccount(early, b.id);
    idle(early, 7 * 24 + 1, b.id);
    // Still waiting: up to the window's end.
    const waiting = db.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'idle',
    });
    onAccount(waiting.id, b.id);
    idle(waiting.id, 2, b.id);
    // A taken-over session going idle is no limit wait.
    const taken = seedRun(p.id, { status: 'stopped', endedAgo: 1 });
    db.repos.runs.update(taken, { takeover: true } as never);
    idle(taken, 4, a.id);
    const l = projectCycleStats(db.repos.cycleStats, p.id, {
      days: 7,
      until: UNTIL,
      now: Date.parse(UNTIL),
    }).limited_runs!;
    expect(l).toMatchObject({
      ended: 6,
      limited: 3,
      rate: 0.5,
      per_day: 0.43,
      per_week: 3,
      waits: 3,
      waited_minutes: 300,
      waited_minutes_per_day: 42.9,
      waited_minutes_per_week: 300,
    });
    expect(l.by_account).toEqual([
      { account_id: b.id, ended: 2, limited: 2, waited_minutes: 180 },
      { account_id: a.id, ended: 3, limited: 1, waited_minutes: 120 },
      // The taken-over run (no account stamped).
      { account_id: null, ended: 1, limited: 0, waited_minutes: 0 },
    ]);
    expect(l.by_day.map((d) => d.day)).toEqual([
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
    ]);
    expect(l.by_day[0]).toEqual({ day: '2026-12-03', ended: 1, limited: 1, waited_minutes: 60 });
    expect(l.by_day.at(-1)).toEqual({ day: '2026-12-10', ended: 3, limited: 1, waited_minutes: 240 });
    // Another project sees none of it.
    expect(stats(project().id).limited_runs).toMatchObject({
      ended: 0,
      limited: 0,
      rate: null,
      waits: 0,
      by_account: [],
    });
  });
});

describe('GET /projects/:id/cycle/stats (task VM-1600)', () => {
  const get = async <T>(url: string, token = owner) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: res.statusCode, body: res.json() as T };
  };

  it('answers the measures for a window; the default is the last 7 days up to now', async () => {
    const p = project();
    merge(p.id, seedRun(p.id, { minutes: 10 }), 1, true);
    const res = await get<CycleStats>(`/projects/${p.slug}/cycle/stats?days=3&until=${UNTIL}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.window).toEqual({ since: '2026-12-07T12:00:00.000Z', until: UNTIL, days: 3 });
    expect(res.body.run_merges).toMatchObject({ merges: 1, conflicts: 1, rate: 1 });
    expect(res.body.per_task_merges).toBeNull();
    const now = await get<CycleStats>(`/projects/${p.slug}/cycle/stats`);
    expect(now.status).toBe(200);
    expect(now.body.window.days).toBe(7);
    expect(Math.abs(Date.parse(now.body.window.until) - Date.now())).toBeLessThan(60_000);
  });

  it('refuses bad windows, unknown projects and another project’s tokens; reads its own', async () => {
    const p = project();
    const other = project();
    expect((await get(`/projects/${p.id}/cycle/stats?days=0`)).status).toBe(400);
    expect((await get(`/projects/${p.id}/cycle/stats?days=91`)).status).toBe(400);
    expect((await get(`/projects/${p.id}/cycle/stats?until=yesterday`)).status).toBe(400);
    expect((await get('/projects/nope/cycle/stats')).status).toBe(404);
    const ctl = tokens.create({ scope: `controller:${p.id}` }).secret;
    expect((await get(`/projects/${p.id}/cycle/stats`, ctl)).status).toBe(200);
    expect((await get(`/projects/${other.id}/cycle/stats`, ctl)).status).toBe(403);
    const run = tokens.create({ scope: `run:${seedRun(p.id, { status: 'running' })}` }).secret;
    expect((await get(`/projects/${p.id}/cycle/stats`, run)).status).toBe(200);
  });
});
