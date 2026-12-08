// VM-1223 repro (budget/usage): provisional (`usage_live`, VM-938) usage reported before a master restart is never
// taken back from the usage time series when the turn also reports a live call *after* the restart. takeBackLive()
// uses the in-memory per-model map when it is non-empty — after a restart it holds only the post-restart calls — while
// the run totals and account windows take back the whole persisted `usage.live`. The series (GET /usage, the daily
// budget's spend, the VM-1163 window resync) keeps the pre-restart estimate on top of the exact figures for good; a
// call re-reported after the restart (same id) is counted twice in the series as well.
import type { Project, Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { UsageService } from '../../../../packages/master/src/usage/service.js';

let mdb: MasterDatabase;
let project: Project;
const now = Date.parse('2026-11-26T10:00:30.000Z');
const at = (min: number) => new Date(now + min * 60_000).toISOString();

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterEach(() => mdb.close());

function running(): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'low',
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { status: 'running', started_at: at(0) } as never) as Run;
}

const call = (id: string, output: number) => ({
  id,
  model: 'claude-sonnet-5-5',
  usage: { input: 1000, output, cache_read: 0, cache_write: 0 } as never,
});
const seriesCost = () =>
  mdb.repos.usage
    .series({ since: at(-60), until: at(60), by: 'day', project_id: project.id })
    .reduce((s, p) => s + p.cost_usd, 0);
const seriesOutput = () =>
  mdb.repos.usage
    .series({ since: at(-60), until: at(60), by: 'day', project_id: project.id })
    .reduce((s, p) => s + p.output, 0);

it('the series matches the run totals after a master restart in the middle of a turn', () => {
  const run = running();
  const before = new UsageService({ repos: mdb.repos, now: () => now });
  before.recordLive(run, at(1), call('m1', 20_000));
  expect(seriesCost()).toBeGreaterThan(0);

  // The master restarts while the turn runs (a new UsageService: its in-memory live map is empty).
  const after = new UsageService({ repos: mdb.repos, now: () => now });
  after.recordLive(run, at(2), call('m2', 5_000));
  // The turn's exact figures arrive.
  after.record(run, at(3), {
    model: 'claude-sonnet-5-5',
    usage: { input: 2000, output: 25_000, cache_read: 0, cache_write: 0, cost_usd: 0.4 } as never,
  });

  const totals = mdb.repos.runs.get(run.id)!.usage;
  expect(totals.live).toBeUndefined();
  expect(totals.cost_usd).toBeCloseTo(0.4, 6);
  expect(totals.output).toBe(25_000);
  // The time series must hold the same exact figures (only the turn's result), not the result + the pre-restart estimate.
  expect(seriesOutput()).toBe(25_000);
  expect(seriesCost()).toBeCloseTo(0.4, 6);
});
