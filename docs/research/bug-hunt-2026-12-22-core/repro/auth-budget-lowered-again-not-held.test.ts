/**
 * VM-2222: raising `budget.daily_usd` (or switching it off) resolves the open `limit` item as "the hold no longer
 * applies". Set back to the old value, the budget holds nothing: `BudgetMonitor.overridden` takes every resolved item
 * without an answer for one the owner dismissed, so runs go on past the budget until the hold end the old item named.
 * Expected: SPEC §6.4 (budgets): when the 24 h spend reaches `budget.daily_usd` the project's runs are stopped and the
 * scheduler skips it; only `continue` or the owner dismissing the item lifts that hold.
 */
import type { ConfigOverrides, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { BudgetMonitor } from '../../../../packages/master/src/usage/budget.js';
import { UsageService } from '../../../../packages/master/src/usage/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let usage: UsageService;
let monitor: BudgetMonitor;
let shop: Project;
let now: number;
let stops: string[];

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  now = Date.parse('2026-12-22T10:00:30.000Z');
  stops = [];
  monitor = new BudgetMonitor({
    repos: mdb.repos,
    events,
    stopRun: async (run) => void stops.push(run.id),
    now: () => now,
  });
  usage = new UsageService({ repos: mdb.repos, afterRecord: (run) => monitor.check(run), now: () => now });
});
afterEach(() => mdb.close());

/** The owner saves the budget (Settings, `vibem config set`): the bus tells the monitor at once, as in app.ts. */
function setBudget(daily_usd: number | null, layer: 'project' | 'global'): void {
  const budget = { budget: { daily_usd } };
  if (layer === 'project') mdb.repos.projects.update(shop.id, { config_overrides: budget as never });
  else mdb.repos.config.put(budget as ConfigOverrides as never);
  monitor.onEvent({
    type: 'config.changed',
    project_id: layer === 'project' ? shop.id : null,
    data: { layer, paths: ['budget.daily_usd'] },
  } as never);
}
function running(): Run {
  const run = mdb.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'low',
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { status: 'running', started_at: new Date(now).toISOString() } as never) as Run;
}
const spend = (run: Run, usd: number) =>
  usage.record(run, new Date(now).toISOString(), { usage: { input: 10, output: 10, cost_usd: usd } as never });
const project = () => mdb.repos.projects.get(shop.id) as Project;
const limitItems = () => mdb.repos.inbox.list({}).filter((i) => i.type === 'limit');

it('control: the daily budget holds the project', () => {
  setBudget(10, 'project');
  const run = running();
  spend(run, 12);
  expect(stops).toEqual([run.id]);
  expect(monitor.holdUntil(project())).not.toBeNull();
});

it.each([
  ['project', 20],
  ['project', null],
  ['global', 20],
] as const)('%s budget 10, then %s, then 10 again: the project is held again', (layer, raised) => {
  setBudget(10, layer);
  spend(running(), 12);
  setBudget(raised, layer);
  expect(monitor.holdUntil(project())).toBeNull();
  expect(limitItems().map((i) => i.status)).toEqual(['resolved']);

  now += 10 * 60_000;
  setBudget(10, layer);
  // $12 of $10 were spent in the last 24 h, and nobody dismissed the item or answered `continue`.
  const run = running();
  spend(run, 9);
  expect.soft(stops).toContain(run.id); // $21 of $10
  expect.soft(limitItems().filter((i) => i.status === 'open')).toHaveLength(1);
  expect(monitor.holdUntil(project())).not.toBeNull();
});
