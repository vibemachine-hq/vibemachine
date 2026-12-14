// Usage insights (task VM-1007): per-run usage grouped by project/mode/lane/milestone/task/account/model, work and
// controller/chat sessions apart, and the efficiency figures (wasted spend, cost per finished task, cache savings,
// throughput) on a fixed fixture.
import type { AccountUsageReport, NodeUsageReport, UsageBreakdown, UsageEfficiency } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
const NOW = Date.parse('2026-11-25T12:00:00Z');

beforeEach(async () => {
  // History and events are written at the DB clock: the morning of the period's day.
  db = memoryDb(Date.parse('2026-11-25T06:00:00Z'));
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    now: () => NOW,
  });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const get = async <T>(url: string) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}` } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as T;
};

const IN = '2026-11-25T11:10:00.000Z';
const OLD = '2026-11-20T09:00:00.000Z';

function fixture() {
  const r = db.repos;
  const project = r.projects.create({ slug: 'demo', name: 'Demo' });
  const other = r.projects.create({ slug: 'other', name: 'Other' });
  const m1 = r.milestones.create({ project_id: project.id, title: 'First' });
  const lane = r.lanes.create({
    project_id: project.id,
    name: 'ui',
    task_ids: [],
    filter: null,
    owned_paths: [],
    justification: 'test',
    created_by: 'owner',
  });
  const task = (title: string, type: 'feature' | 'bug', milestone_id: string | null = null) =>
    r.tasks.create({ project_id: project.id, title, type, status: 'in_progress', milestone_id } as never);
  const t1 = task('one', 'feature', m1.id);
  const t2 = task('two', 'bug');
  const t3 = task('three', 'feature');
  const run = (
    mode: 'dev' | 'test' | 'controller' | 'chat',
    status: 'succeeded' | 'failed' | 'idle',
    task_ids: string[],
    extra: { lane_id?: string; project_id?: string; model?: string } = {},
  ) =>
    r.runs.create({
      project_id: extra.project_id ?? project.id,
      mode,
      provider: 'claude',
      model: extra.model ?? 'sonnet',
      effort: 'low',
      status,
      task_ids,
      ...(extra.lane_id ? { lane_id: extra.lane_id } : {}),
    });
  const rA = run('dev', 'succeeded', [t1.id], { lane_id: lane.id });
  const rB = run('dev', 'failed', [t2.id]);
  const rC = run('dev', 'succeeded', [t3.id]);
  const rD = run('test', 'succeeded', [t1.id, t2.id]);
  const rE = run('controller', 'idle', []);
  const rF = run('chat', 'idle', [], { model: 'mystery' });
  const rG = run('dev', 'succeeded', [], { project_id: other.id });
  const use = (
    runId: string,
    projectId: string,
    at: string,
    cost: number,
    extra: { cache_read?: number; model?: string } = {},
  ) =>
    r.usage.add({
      at,
      run_id: runId,
      project_id: projectId,
      provider: 'claude',
      model: extra.model ?? 'sonnet',
      input: 100,
      output: 10,
      cache_read: extra.cache_read ?? 0,
      cache_write: 0,
      reasoning: 0,
      requests: 1,
      cost_usd: cost,
      unpriced: 0,
    });
  use(rA.id, project.id, IN, 3, { cache_read: 1_000_000 });
  use(rA.id, project.id, OLD, 1); // before the period: only in the finished task's cost
  use(rB.id, project.id, IN, 1);
  use(rC.id, project.id, IN, 2);
  use(rD.id, project.id, IN, 0.5);
  use(rE.id, project.id, IN, 4);
  use(rF.id, project.id, IN, 0.25, { model: 'mystery', cache_read: 10 });
  use(rG.id, other.id, IN, 8);
  // Task 1 goes through review to done; task 3 is rejected from review (an attempt more); task 2 stays in progress.
  for (const s of ['review', 'verified', 'done'] as const) r.tasks.update(t1.id, { status: s });
  r.tasks.update(t3.id, { status: 'review' });
  r.tasks.update(t3.id, { status: 'ready', attempts: 1 });
  r.events.append({
    type: 'run.merged',
    actor: 'system',
    project_id: project.id,
    data: { repo: 'web', branch: 'b', base: 'main', result: { status: 'merged' } },
  });
  r.events.append({
    type: 'run.merged',
    actor: 'system',
    project_id: project.id,
    data: { repo: 'web', branch: 'c', base: 'main', result: { status: 'conflict' } },
  });
  return { project, m1, lane, t1, t2, t3, rA, rB, rC, rD, rE, rF };
}

describe('usage breakdown (VM-1007)', () => {
  it('groups by project, most expensive first, with work and sessions apart', async () => {
    fixture();
    const b = await get<UsageBreakdown>('/usage/breakdown?since=24h');
    expect(b.group_by).toBe('project');
    expect(b.groups.map((g) => [g.label, g.cost_usd, g.runs])).toEqual([
      ['demo', 10.75, 6],
      ['other', 8, 1],
    ]);
    expect(b.totals.cost_usd).toBe(18.75);
    expect(b.work.cost_usd).toBe(14.5);
    expect(b.sessions.cost_usd).toBe(4.25);
    expect(b.groups[0]!.share).toBeCloseTo(10.75 / 18.75, 3);
    expect(b.rest).toBeNull();
  });

  it('groups by mode, lane, model and account; kind narrows to work or sessions', async () => {
    const f = fixture();
    const mode = await get<UsageBreakdown>('/usage/breakdown?group_by=mode&project=demo');
    expect(Object.fromEntries(mode.groups.map((g) => [g.key, g.cost_usd]))).toEqual({
      dev: 6,
      controller: 4,
      test: 0.5,
      chat: 0.25,
    });
    const lane = await get<UsageBreakdown>('/usage/breakdown?group_by=lane&project=demo&kind=work');
    expect(lane.groups.map((g) => [g.key, g.label, g.cost_usd])).toEqual([
      [null, '(none)', 3.5],
      [f.lane.id, f.lane.key, 3],
    ]);
    const sessions = await get<UsageBreakdown>('/usage/breakdown?group_by=model&kind=sessions');
    expect(sessions.groups.map((g) => [g.key, g.cost_usd])).toEqual([
      ['sonnet', 4],
      ['mystery', 0.25],
    ]);
    expect(sessions.totals.cost_usd).toBe(4.25);
    const account = await get<UsageBreakdown>('/usage/breakdown?group_by=account');
    expect(account.groups.map((g) => g.label)).toEqual(['(none)']);
  });

  it('by task splits a run on several tasks equally; by milestone follows the tasks; limit sums the rest', async () => {
    const f = fixture();
    const task = await get<UsageBreakdown>('/usage/breakdown?group_by=task&project=demo&kind=work');
    expect(task.groups.map((g) => [g.label, g.cost_usd, g.runs])).toEqual([
      [f.t1.key, 3.25, 2],
      [f.t3.key, 2, 1],
      [f.t2.key, 1.25, 2],
    ]);
    expect(task.totals.cost_usd).toBe(6.5);
    const ms = await get<UsageBreakdown>('/usage/breakdown?group_by=milestone&project=demo&kind=work');
    expect(ms.groups.map((g) => [g.label, g.cost_usd])).toEqual([
      ['(none)', 3.25],
      [f.m1.key, 3.25],
    ]);
    const top = await get<UsageBreakdown>('/usage/breakdown?group_by=run&limit=2');
    expect(top.groups.map((g) => g.cost_usd)).toEqual([8, 4]);
    expect(top.rest).toMatchObject({ groups: 5, cost_usd: 6.75 });
  });

  it('task, run, lane and milestone groups carry what they belong to for links (VM-1009)', async () => {
    const f = fixture();
    const task = await get<UsageBreakdown>('/usage/breakdown?group_by=task&project=demo&kind=work');
    expect(task.groups.find((g) => g.key === f.t1.id)?.context).toEqual({ project_id: f.project.id, title: 'one' });
    const runs = await get<UsageBreakdown>('/usage/breakdown?group_by=run&project=demo');
    expect(runs.groups.find((g) => g.key === f.rA.id)?.context).toEqual({
      project_id: f.project.id,
      mode: 'dev',
      status: 'succeeded',
      task: { id: f.t1.id, key: f.t1.key },
      tasks: 1,
      lane: { id: f.lane.id, key: f.lane.key },
      account: null,
    });
    expect(runs.groups.find((g) => g.key === f.rD.id)?.context).toMatchObject({ task: { key: f.t1.key }, tasks: 2 });
    expect(runs.groups.find((g) => g.key === f.rE.id)?.context).toMatchObject({ mode: 'controller', task: null });
    const lane = await get<UsageBreakdown>('/usage/breakdown?group_by=lane&project=demo');
    expect(lane.groups.find((g) => g.key === f.lane.id)?.context).toEqual({ project_id: f.project.id });
    expect(lane.groups.find((g) => g.key === null)?.context).toBeUndefined();
    const ms = await get<UsageBreakdown>('/usage/breakdown?group_by=milestone&project=demo');
    expect(ms.groups.find((g) => g.key === f.m1.id)?.context).toEqual({ project_id: f.project.id });
    const mode = await get<UsageBreakdown>('/usage/breakdown?group_by=mode');
    expect(mode.groups.every((g) => g.context === undefined)).toBe(true);
  });

  it('refuses an unknown project and a bad group', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/usage/breakdown?project=nope',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(res.statusCode).toBe(404);
    const bad = await app.inject({
      method: 'GET',
      url: '/api/v1/usage/breakdown?group_by=colour',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('usage efficiency (VM-1007)', () => {
  it('computes wasted spend, cost per finished task, cache savings and throughput', async () => {
    const f = fixture();
    // rC ended itself at its context warning (VM-1679): its own row in the run ends (VM-1681).
    db.repos.runs.update(f.rC.id, { reason: 'context limit' });
    const e = await get<UsageEfficiency>('/usage/efficiency?project=demo');
    expect(e.cost).toEqual({ work_usd: 6.5, sessions_usd: 4.25 });
    // Ended work runs by status and end reason group; sessions left out.
    expect(e.ends).toEqual([
      { status: 'succeeded', reason: 'other', runs: 2, cost_usd: 3.5 },
      { status: 'failed', reason: 'other', runs: 1, cost_usd: 1 },
      { status: 'succeeded', reason: 'context limit', runs: 1, cost_usd: 2 },
    ]);
    // Failed: rB ($1); returned: rC, the last dev run on task 3 before it went back from review ($2).
    expect(e.wasted).toEqual({
      cost_usd: 3,
      share: Math.round((3 / 6.5) * 1e4) / 1e4,
      failed: { runs: 1, cost_usd: 1 },
      returned: { runs: 1, cost_usd: 2 },
      // By reason, and the runs behind it most expensive first with their task (VM-1010).
      reasons: [
        { reason: 'failed', runs: 1, cost_usd: 1 },
        { reason: 'stopped', runs: 0, cost_usd: 0 },
        { reason: 'lost', runs: 0, cost_usd: 0 },
        { reason: 'returned', runs: 1, cost_usd: 2 },
      ],
      runs: [
        {
          run_id: f.rC.id,
          project_id: f.project.id,
          mode: 'dev',
          status: 'succeeded',
          reason: 'returned',
          cost_usd: 2,
          task: { id: f.t3.id, key: f.t3.key },
        },
        {
          run_id: f.rB.id,
          project_id: f.project.id,
          mode: 'dev',
          status: 'failed',
          reason: 'failed',
          cost_usd: 1,
          task: { id: f.t2.id, key: f.t2.key },
        },
      ],
    });
    // Task 1: rA all time ($3 + $1 before the period) + half of rD ($0.25).
    expect(e.finished_tasks).toEqual({
      count: 1,
      total_usd: 4.25,
      mean_usd: 4.25,
      median_usd: 4.25,
      by_type: [{ type: 'feature', count: 1, total_usd: 4.25, mean_usd: 4.25, median_usd: 4.25 }],
    });
    // 1M cache-read tokens of sonnet: $2 as input − $0.10 as cache reads.
    expect(e.cache).toEqual({
      cache_read: 1_000_010,
      // Six runs' 100 fresh input tokens each; the cache-read share of all input (VM-1010).
      input: 600,
      cache_write: 0,
      share: Math.round((1_000_010 / 1_000_610) * 1e4) / 1e4,
      savings_usd: 1.9,
      by_model: [{ model: 'sonnet', cache_read: 1_000_000, savings_usd: 1.9 }],
      unpriced_models: ['mystery'],
    });
    // The day's work cost (sessions apart) and what the task done that day cost (VM-1010).
    expect(e.throughput.at(-1)).toEqual({
      day: '2026-11-25',
      done: 1,
      verified: 1,
      merged: 1,
      work_usd: 6.5,
      done_median_usd: 4.25,
      done_mean_usd: 4.25,
    });
    expect(e.throughput[0]).toMatchObject({ work_usd: 0, done_median_usd: 0 });
    expect(e.throughput[0]!.day).toBe('2026-11-24');
    expect(f.rA.id).toBeTruthy();
  });

  it('a returned task costs its share of a multi-task run; releases and accepted tasks cost nothing (VM-1743)', async () => {
    const r = db.repos;
    const project = r.projects.create({ slug: 'demo', name: 'Demo' });
    const tasks = Array.from({ length: 10 }, (_, i) =>
      r.tasks.create({ project_id: project.id, title: `t${i}`, type: 'feature', status: 'in_progress' } as never),
    );
    const run = r.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'sonnet',
      effort: 'low',
      status: 'succeeded',
      task_ids: tasks.map((t) => t.id),
    });
    r.usage.add({
      at: IN,
      run_id: run.id,
      project_id: project.id,
      provider: 'claude',
      model: 'sonnet',
      input: 100,
      output: 10,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      requests: 1,
      cost_usd: 20,
      unpriced: 0,
    });
    for (const t of tasks) r.tasks.update(t.id, { status: 'review' });
    // Accepted: done. Rejected: an attempt more. Released (its run ended before the merge): back to ready, no attempt.
    for (const t of tasks.slice(3)) r.tasks.update(t.id, { status: 'done' });
    // Reopened from review by the owner (the event's action, no attempt more).
    const reopen = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${tasks[2]!.id}/reopen`,
      headers: { authorization: `Bearer ${owner}` },
      payload: {},
    });
    expect(reopen.statusCode, reopen.body).toBe(200);
    r.tasks.update(tasks[0]!.id, { status: 'ready', attempts: 1 });
    r.tasks.update(tasks[1]!.id, { status: 'ready' });
    const e = await get<UsageEfficiency>('/usage/efficiency?project=demo');
    // Two returned tasks of ten: $4 of the run's $20.
    expect(e.wasted.returned).toEqual({ runs: 1, cost_usd: 4 });
    expect(e.wasted.cost_usd).toBe(4);
    expect(e.wasted.runs).toEqual([expect.objectContaining({ run_id: run.id, reason: 'returned', cost_usd: 4 })]);
    // The run is listed with one of its returned tasks, not its first task.
    expect([tasks[0]!.key, tasks[2]!.key]).toContain(e.wasted.runs[0]!.task?.key);
  });

  it('a period without usage gives zeros', async () => {
    const e = await get<UsageEfficiency>('/usage/efficiency?since=2026-11-01T00:00:00Z&until=2026-11-02T00:00:00Z');
    expect(e.wasted.cost_usd).toBe(0);
    expect(e.finished_tasks.count).toBe(0);
    expect(e.throughput).toEqual([
      { day: '2026-11-01', done: 0, verified: 0, merged: 0, work_usd: 0, done_median_usd: 0, done_mean_usd: 0 },
    ]);
    expect(e.wasted.runs).toEqual([]);
    expect(e.cache.share).toBe(0);
  });
});

describe('run_usage backfill (VM-1007)', () => {
  it('migration 0113 fills per-run usage from the runs’ totals at their start hour', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'opus',
      effort: 'low',
    });
    db.repos.runs.update(run.id, {
      started_at: '2026-11-25T09:41:00.000Z',
      usage: { input: 5, output: 6, cache_read: 7, cache_write: 8, requests: 2, cost_usd: 1.5, cost_unknown: false },
    } as never);
    db.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'opus', effort: 'low' });
    const sql = readFileSync(join(import.meta.dirname, '..', 'drizzle', '0113_run_usage.sql'), 'utf8');
    const backfill = sql.slice(sql.indexOf('INSERT OR IGNORE'));
    db.sqlite.exec(backfill);
    expect(db.sqlite.prepare('SELECT * FROM run_usage').all()).toEqual([
      {
        hour: '2026-11-25T09:00:00.000Z',
        run_id: run.id,
        model: 'opus',
        input: 5,
        output: 6,
        cache_read: 7,
        cache_write: 8,
        reasoning: 0,
        requests: 2,
        cost_usd: 1.5,
        unpriced: 0,
      },
    ]);
  });
});

describe('GET /usage/accounts (VM-1008)', () => {
  it('reports every account with its windows and the history of the range', async () => {
    const a = db.repos.accounts.create({ provider: 'claude', name: 'cl-a', kind: 'subscription' });
    db.repos.accountSamples.add(a.id, '2026-11-25T11:00:00.000Z', { five_hour: 0.4, weekly: 0.2, limited_min: 5 });
    const r = await get<AccountUsageReport>('/usage/accounts?range=24h');
    expect(r).toMatchObject({ range: '24h', step_s: 900 });
    expect(r.accounts).toHaveLength(1);
    expect(r.accounts[0]).toMatchObject({ name: 'cl-a', limited_min: 5 });
    expect(r.accounts[0]!.windows.map((w) => w.key)).toEqual(['five_hour', 'weekly']);
    expect(r.accounts[0]!.history).toEqual([
      { at: '2026-11-25T11:00:00.000Z', five_hour: 0.4, weekly: 0.2, limited_min: 5 },
    ]);
    expect((await get<AccountUsageReport>('/usage/accounts')).range).toBe('7d');
  });
});

describe('GET /usage/nodes (VM-1011)', () => {
  it("reports each node's history with reserved memory, run counts and the runs active in the range", async () => {
    const r = db.repos;
    const node = r.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    r.nodes.create({ name: 'idle', arch: 'arm64' } as never);
    const project = r.projects.create({ slug: 'nodes', name: 'Nodes' });
    const task = r.tasks.create({
      project_id: project.id,
      title: 'one',
      type: 'feature',
      status: 'in_progress',
    } as never);
    r.nodeSamples.add(node.id, '15m', '2026-11-25T11:00:00.000Z', {
      cpu: 40,
      mem_used_mb: 3000,
      mem_total_mb: 8000,
      disk_used_mb: 500,
      disk_total_mb: 1000,
    });
    const mk = (started_at: string, ended_at: string | null, memory_mb: number, status: 'running' | 'succeeded') => {
      const run = r.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'sonnet',
        effort: 'low',
        status,
        task_ids: [task.id],
      });
      const amounts = { cpus: 1, memory_mb, pids: 100, disk_gb: 1 };
      r.runs.update(run.id, {
        node_id: node.id,
        started_at,
        ended_at,
        resources: { limits: amounts, requests: amounts },
      } as never);
      return run;
    };
    const live = mk('2026-11-25T11:00:00.000Z', null, 3000, 'running');
    const done = mk('2026-11-25T11:15:00.000Z', '2026-11-25T11:30:00.000Z', 2000, 'succeeded');
    mk('2026-11-20T11:00:00.000Z', '2026-11-20T12:00:00.000Z', 2000, 'succeeded'); // before the range

    const rep = await get<NodeUsageReport>('/usage/nodes');
    expect(rep).toMatchObject({ range: '24h', step_s: 900, runs_truncated: false, until: '2026-11-25T12:00:00.000Z' });
    expect(rep.nodes.map((n) => n.name)).toEqual(['idle', 'pi']);
    const pi = rep.nodes.find((n) => n.name === 'pi')!;
    expect(pi.samples.map((s) => s.at)).toEqual([
      '2026-11-25T11:00:00.000Z',
      '2026-11-25T11:15:00.000Z',
      '2026-11-25T11:30:00.000Z',
      '2026-11-25T11:45:00.000Z',
    ]);
    expect(pi.samples[0]).toMatchObject({ cpu_pct: 40, memory_used_mb: 3000, reserved_mb: 3000, runs: 1 });
    expect(pi.samples[1]).toMatchObject({
      reserved_mb: 5000,
      reserved_max_mb: 5000,
      runs: 2,
      runs_max: 2,
      cpu_pct: null,
    });
    expect(pi.samples[3]).toMatchObject({ reserved_mb: 3000, runs: 1 });
    expect(rep.runs.map((x) => x.id)).toEqual([done.id, live.id]);
    expect(rep.runs[0]).toMatchObject({ node_id: node.id, task_key: task.key, task_count: 1, memory_mb: 2000 });
    expect(rep.runs[1]).toMatchObject({ ended_at: null, status: 'running' });
    expect((await get<NodeUsageReport>('/usage/nodes?range=30d')).step_s).toBe(4 * 3600);
  });
});
