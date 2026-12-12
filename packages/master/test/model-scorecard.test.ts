// Model scorecard (task VM-1659): per mode × model × effort over seeded runs and task events — counts, median cost,
// window share, verdicts credited to the test run and the reviewed run, reopens, the review lookback, findings and
// GET /projects/:id/cycle/models with its token scopes.
import type { ModelScore, ModelScorecard, RunMode, RunStatus } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { modelScorecard, scorecardFindings } from '../src/runs/model-scorecard.js';
import { memoryDb } from './db.js';

const UNTIL = '2026-12-10T12:00:00.000Z';
const NOW = Date.parse(UNTIL);
const at = (hoursBefore: number) => new Date(NOW - hoursBefore * 3_600_000).toISOString();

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

const project = () => db.repos.projects.create({ slug: `s${++projectSeq}`, name: `S${projectSeq}` });

interface RunSeed {
  mode?: RunMode;
  model?: string;
  effort?: 'low' | 'medium' | 'high';
  status?: RunStatus;
  endedAgo?: number;
  cost?: number;
  account?: string;
}

function seedRun(projectId: string, s: RunSeed = {}) {
  const run = db.repos.runs.create({
    project_id: projectId,
    mode: s.mode ?? 'dev',
    provider: 'claude',
    model: s.model ?? 'opus',
    effort: s.effort ?? 'low',
    status: s.status ?? 'succeeded',
  });
  db.repos.runs.update(run.id, { ended_at: at(s.endedAgo ?? 1) });
  if (s.account) {
    // The scorecard only reads the id; no account row needed.
    db.sqlite.pragma('foreign_keys = OFF');
    db.sqlite.prepare('UPDATE runs SET account_id = ? WHERE id = ?').run(s.account, run.id);
    db.sqlite.pragma('foreign_keys = ON');
  }
  if (s.cost !== undefined)
    db.sqlite.prepare("UPDATE runs SET usage = json_set(usage, '$.cost_usd', ?) WHERE id = ?").run(s.cost, run.id);
  return run.id;
}

let eventSeq = 0;
function move(projectId: string, taskId: string, runId: string | null, action: string, hoursAgo: number) {
  db.sqlite
    .prepare(
      'INSERT INTO events (id, ts, type, project_id, actor, data, task_id, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      `sc${++eventSeq}`,
      at(hoursAgo),
      'task.updated',
      projectId,
      'system',
      JSON.stringify({ action }),
      taskId,
      runId,
    );
}

const row = (card: ModelScorecard, mode: string, model: string, effort = 'low') =>
  card.rows.find((r) => r.mode === mode && r.model === model && r.effort === effort);

describe('modelScorecard', () => {
  it('counts runs, failures, median cost and window share per profile', () => {
    const p = project();
    seedRun(p.id, { cost: 1, account: 'acc' });
    seedRun(p.id, { cost: 3, account: 'acc' });
    seedRun(p.id, { cost: 2, status: 'failed', account: 'acc' });
    seedRun(p.id, { status: 'lost', cost: 2 });
    seedRun(p.id, { model: 'sonnet', cost: 0.5 });
    seedRun(p.id, { mode: 'chat' as RunMode, cost: 9 });
    seedRun(p.id, { endedAgo: 24 * 40, cost: 9 });
    const card = modelScorecard(db.repos.cycleStats, p.id, {
      days: 30,
      now: NOW,
      capacity: (id) => (id === 'acc' ? 10 : null),
    });
    expect(card.until).toBe(UNTIL);
    expect(card.min_verdicts).toBe(30);
    expect(card.rows).toHaveLength(2);
    expect(row(card, 'dev', 'opus')).toMatchObject({
      runs: 4,
      failed: 2,
      median_cost_usd: 2,
      window_share: 0.2,
      verdicts: 0,
      rejection_rate: null,
      reopen_rate: null,
    });
    expect(row(card, 'dev', 'sonnet')).toMatchObject({ runs: 1, median_cost_usd: 0.5, window_share: null });
  });

  it('credits verdicts to the test run and the reviewed run, reopens to both, with a review lookback', () => {
    const p = project();
    const dev = seedRun(p.id, { endedAgo: 24 * 9 }); // before the 7-day window, reviewed then
    const dev2 = seedRun(p.id, { model: 'sonnet', endedAgo: 10 });
    const test = seedRun(p.id, { mode: 'test', model: 'haiku', endedAgo: 2 });
    move(p.id, 'a', dev, 'review', 24 * 9);
    move(p.id, 'a', test, 'reject', 5); // the old review is judged in the window
    move(p.id, 'b', dev2, 'review', 10);
    move(p.id, 'b', test, 'verify', 4);
    move(p.id, 'b', null, 'reopen', 3);
    move(p.id, 'c', dev2, 'review', 24 * 8);
    move(p.id, 'c', test, 'verify', 24 * 8); // before the window: not counted
    const card = modelScorecard(db.repos.cycleStats, p.id, { days: 7, now: NOW });
    expect(row(card, 'test', 'haiku')).toMatchObject({
      runs: 1,
      verdicts: 2,
      rejected: 1,
      rejection_rate: 0.5,
      reopened: 1,
      reopen_rate: 1,
    });
    // The reviewed dev run ended before the window: no runs, but its verdict shows.
    expect(row(card, 'dev', 'opus')).toMatchObject({ runs: 0, verdicts: 1, rejected: 1, rejection_rate: 1 });
    expect(row(card, 'dev', 'sonnet')).toMatchObject({ runs: 1, verdicts: 1, rejected: 0, reopened: 1 });
  });

  it('is empty without runs', () => {
    const p = project();
    expect(modelScorecard(db.repos.cycleStats, p.id, { days: 7, now: NOW })).toMatchObject({
      rows: [],
      findings: [],
    });
  });
});

describe('scorecardFindings', () => {
  const score = (s: Partial<ModelScore>): ModelScore => ({
    mode: 'test',
    model: 'opus',
    effort: 'low',
    runs: 40,
    failed: 0,
    median_cost_usd: 1,
    window_share: null,
    verdicts: 40,
    rejected: 4,
    rejection_rate: 0.1,
    reopened: 0,
    reopen_rate: 0,
    ...s,
  });

  it('names a cheaper profile that rejects as often over enough verdicts', () => {
    const f = scorecardFindings([
      score({}),
      score({ model: 'sonnet', median_cost_usd: 0.13, rejection_rate: 0.105, verdicts: 35 }),
    ]);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      mode: 'test',
      cheaper: { model: 'sonnet', effort: 'low' },
      reference: { model: 'opus', effort: 'low' },
      verdicts: 35,
    });
    expect(f[0]!.text).toBe(
      'test: sonnet low rejects as often as opus low (10.5 % against 10.0 % over 35 and 40 verdicts), at 13 % of the cost',
    );
  });

  it('stays quiet below the minimum, for worse verdicts, similar costs or other modes', () => {
    const ref = score({});
    expect(scorecardFindings([ref, score({ model: 'sonnet', median_cost_usd: 0.2, verdicts: 29 })])).toEqual([]);
    expect(scorecardFindings([ref, score({ model: 'sonnet', median_cost_usd: 0.2, rejection_rate: 0.2 })])).toEqual([]);
    expect(scorecardFindings([ref, score({ model: 'sonnet', median_cost_usd: 0.9 })])).toEqual([]);
    expect(scorecardFindings([ref, score({ mode: 'dev', model: 'sonnet', median_cost_usd: 0.2 })])).toEqual([]);
  });

  it('compares against the dearest matching profile once', () => {
    const f = scorecardFindings([
      score({ effort: 'high', median_cost_usd: 2 }),
      score({}),
      score({ model: 'sonnet', median_cost_usd: 0.2 }),
    ]);
    expect(f.map((x) => `${x.cheaper.model} ${x.cheaper.effort} < ${x.reference.effort}`)).toEqual([
      'opus low < high',
      'sonnet low < high',
    ]);
  });
});

describe('GET /projects/:id/cycle/models', () => {
  const get = async <T>(url: string, token = owner) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: res.statusCode, body: res.json() as T };
  };

  it('serves the scorecard and refuses bad windows and another project’s tokens', async () => {
    const p = project();
    const other = project();
    seedRun(p.id, { cost: 1 });
    const res = await get<ModelScorecard>(`/projects/${p.id}/cycle/models?until=${UNTIL}`);
    expect(res.status).toBe(200);
    expect(res.body.days).toBe(30);
    expect(res.body.rows).toHaveLength(1);
    expect((await get(`/projects/${p.id}/cycle/models?days=0`)).status).toBe(400);
    expect((await get('/projects/nope/cycle/models')).status).toBe(404);
    const ctl = tokens.create({ scope: `controller:${p.id}` }).secret;
    expect((await get(`/projects/${p.id}/cycle/models`, ctl)).status).toBe(200);
    expect((await get(`/projects/${other.id}/cycle/models`, ctl)).status).toBe(403);
  });
});
