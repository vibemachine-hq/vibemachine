// Account limit history (task VM-1008): 5-minute samples into 15-minute buckets (highest use, limited minutes), the
// report per range with current windows, resets, plan, capacity and forecast; old buckets purged. Fake clock.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { AccountHistory, rollUp } from './history.js';

let db: MasterDatabase;
let clock: number;
const T0 = Date.parse('2026-12-07T10:00:00Z');
const H = 3_600_000;
beforeEach(() => {
  db = memoryDb();
  clock = T0;
});
afterEach(() => db.close());

const history = () => new AccountHistory({ repos: db.repos, now: () => clock });
const limits = (fiveHour: number, weekly: number, at = clock) => ({
  updated_at: new Date(at).toISOString(),
  windows: [
    {
      name: 'five_hour',
      utilization: fiveHour,
      resets_at: new Date(at + 2 * H).toISOString(),
      status: 'allowed',
      window_minutes: null,
    },
    {
      name: 'seven_day',
      utilization: weekly,
      resets_at: new Date(at + 3 * 24 * H).toISOString(),
      status: 'allowed',
      window_minutes: null,
    },
  ],
});

describe('AccountHistory (VM-1008)', () => {
  it('samples into 15-minute buckets: highest use, limited minutes summed', () => {
    const a = db.repos.accounts.create({ provider: 'claude', name: 'cl-a', kind: 'subscription' });
    const h = history();
    db.repos.accounts.update(a.id, { provider_limits: limits(0.2, 0.5) });
    h.tick();
    clock += 5 * 60_000;
    db.repos.accounts.update(a.id, { provider_limits: limits(0.6, 0.55) });
    h.tick();
    clock += 5 * 60_000;
    // At its limit: counted as 5 limited minutes per sample.
    db.repos.accounts.update(a.id, { state: 'limited', limited_until: new Date(clock + H).toISOString() });
    h.tick();
    const rows = db.repos.accountSamples.list(new Date(T0 - H).toISOString());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ five_hour: 0.6, weekly: 0.55, limited_min: 5, samples: 3 });
  });

  it('reports each account now: use, resets, plan, capacity, forecast, and its history per range', () => {
    const a = db.repos.accounts.create({ provider: 'claude', name: 'cl-a', kind: 'subscription' });
    db.repos.accounts.create({ provider: 'codex', name: 'cx-never', kind: 'subscription' });
    const h = history();
    // 6 hours of samples, weekly use climbing; limited for the last hour.
    for (let i = 0; i < 72; i++) {
      db.repos.accounts.update(a.id, {
        provider_limits: limits(0.1 + (i % 12) / 20, 0.3 + i / 200),
        ...(i >= 60 ? { state: 'limited' as const, limited_until: new Date(clock + H).toISOString() } : {}),
      });
      h.tick();
      clock += 5 * 60_000;
    }
    db.repos.accounts.update(a.id, { plan: 'max_20x', plan_source: 'provider' } as never);
    const r = h.report({ range: '24h' });
    expect(r).toMatchObject({ range: '24h', step_s: 900 });
    const cl = r.accounts.find((x) => x.name === 'cl-a')!;
    expect(cl.plan).toBe('max_20x');
    expect(cl.limited_until).not.toBeNull();
    expect(cl.history).toHaveLength(24);
    expect(cl.limited_min).toBe(60);
    expect(cl.history.at(-1)!.weekly).toBeCloseTo(0.3 + 71 / 200);
    const weekly = cl.windows.find((w) => w.key === 'weekly')!;
    expect(weekly.utilization).toBeCloseTo(0.3 + 71 / 200);
    expect(weekly.resets_at).not.toBeNull();
    // 4 days into the 7-day window at ~65 %: it runs out in about 2.15 days, before the reset in 3.
    expect(weekly.forecast).not.toBeNull();
    expect(weekly.forecast!.resets_first).toBe(false);
    const never = r.accounts.find((x) => x.name === 'cx-never')!;
    expect(never.windows.map((w) => w.utilization)).toEqual([null, null]);
    expect(never.history.every((s) => s.five_hour === null && s.weekly === null)).toBe(true);
    // 7 days in hours.
    const week = h.report({ range: '7d' });
    expect(week.step_s).toBe(3600);
    expect(week.accounts.find((x) => x.name === 'cl-a')!.history).toHaveLength(6);
    // A custom period (VM-1012): only its buckets, the limited minutes inside it.
    const first = h.report({ since: new Date(T0).toISOString(), until: new Date(T0 + 2 * H).toISOString() });
    expect(first).toMatchObject({ range: 'custom', step_s: 900, until: new Date(T0 + 2 * H).toISOString() });
    const early = first.accounts.find((x) => x.name === 'cl-a')!;
    expect(early.history).toHaveLength(8);
    expect(early.limited_min).toBe(0);
  });

  it('reports per account the work runs that ended limited and the limit waits of every project (VM-1811)', () => {
    const a = db.repos.accounts.create({ provider: 'claude', name: 'cl-a', kind: 'subscription' });
    db.repos.accounts.create({ provider: 'claude', name: 'cl-b', kind: 'subscription' });
    const iso = (ms: number) => new Date(ms).toISOString();
    const projects = new Map<string, { id: string }>();
    const run = (project: string, status: 'limited' | 'succeeded' | 'idle', endedAt: number | null) => {
      const p = projects.get(project) ?? db.repos.projects.create({ slug: project, name: project });
      projects.set(project, p);
      const r = db.repos.runs.create({
        project_id: p.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status,
      });
      db.repos.runs.update(r.id, { account_id: a.id, ended_at: endedAt === null ? null : iso(endedAt) } as never);
      return { id: r.id, project_id: p.id };
    };
    run('lim-one', 'limited', T0 - 2 * H);
    run('lim-two', 'succeeded', T0 - 3 * H);
    // Kept on the limit 30 minutes ago and still waiting (another project).
    const kept = run('lim-two', 'idle', null);
    db.sqlite
      .prepare('INSERT INTO events (id, ts, type, project_id, actor, data, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        'ev-idle',
        iso(T0 - H / 2),
        'run.idle',
        kept.project_id,
        'node:n',
        JSON.stringify({ run: { account_id: a.id } }),
        kept.id,
      );
    const r = history().report({ range: '24h' });
    const cl = r.accounts.find((x) => x.name === 'cl-a')!;
    expect(cl.limited_runs).toMatchObject({ ended: 2, limited: 1, rate: 0.5, per_day: 1, per_week: 7, waits: 1 });
    expect(cl.limited_runs!.waited_minutes).toBe(30);
    expect(cl.limited_runs!.by_account).toBeUndefined();
    expect(r.accounts.find((x) => x.name === 'cl-b')!.limited_runs).toMatchObject({ ended: 0, limited: 0, waits: 0 });
  });

  it('purges buckets older than 30 days once an hour', () => {
    const a = db.repos.accounts.create({ provider: 'claude', name: 'cl-a', kind: 'subscription' });
    db.repos.accountSamples.add(a.id, new Date(T0 - 31 * 24 * H).toISOString(), {
      five_hour: 0.1,
      weekly: 0.1,
      limited_min: 0,
    });
    history().tick();
    expect(db.repos.accountSamples.list(new Date(0).toISOString())).toHaveLength(1);
  });

  it('rollUp keeps the highest use and unknowns stay null', () => {
    const row = (at: string, five: number | null, limited = 0) => ({
      account_id: 'A',
      at,
      five_hour: five,
      weekly: null,
      limited_min: limited,
      samples: 1,
    });
    expect(
      rollUp(
        [
          row('2026-12-07T10:00:00.000Z', 0.2, 5),
          row('2026-12-07T10:15:00.000Z', null, 10),
          row('2026-12-07T10:30:00.000Z', 0.7),
        ],
        H,
      ),
    ).toEqual([{ at: '2026-12-07T10:00:00.000Z', five_hour: 0.7, weekly: null, limited_min: 15 }]);
  });
});
