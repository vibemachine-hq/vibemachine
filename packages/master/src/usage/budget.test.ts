// Budget limits (task 55): per-run budget stops the run; daily budget (project, and the global cluster cap) stops the
// runs and holds the project until the rolling 24 h spend drops, the owner answers `continue` or dismisses the item.
import type { ConfigOverrides, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/index.js';
import { TaskService } from '../tasks/index.js';
import { BudgetMonitor, usd } from './budget.js';
import { UsageService } from './service.js';

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let inbox: InboxService;
let usage: UsageService;
let monitor: BudgetMonitor;
let shop: Project;
let blog: Project;
let now: number;
let stops: { run: string; reason: string }[];

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  inbox = new InboxService({ db: mdb, tasks: new TaskService({ db: mdb, events }), events });
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  blog = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
  now = Date.parse('2026-11-26T10:00:30.000Z');
  stops = [];
  monitor = new BudgetMonitor({
    repos: mdb.repos,
    events,
    stopRun: async (run, reason) => {
      stops.push({ run: run.id, reason });
    },
    now: () => now,
  });
  usage = new UsageService({ repos: mdb.repos, afterRecord: (run) => monitor.check(run), now: () => now });
});
afterEach(() => mdb.close());

function setBudget(budget: { daily_usd?: number | null; per_run_usd?: number | null }, project?: Project): void {
  if (project) {
    mdb.repos.projects.update(project.id, { config_overrides: { budget } as never });
  } else {
    mdb.repos.config.put({ budget } as ConfigOverrides as never);
  }
}

function running(project: Project): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'low',
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { status: 'running', started_at: new Date(now).toISOString() } as never) as Run;
}

function spend(run: Run, usd: number): void {
  usage.record(run, new Date(now).toISOString(), { usage: { input: 10, output: 10, cost_usd: usd } as never });
}

const project = (p: Project) => mdb.repos.projects.get(p.id) as Project;
const budgetItems = () => mdb.repos.inbox.list({}).filter((i) => i.type === 'limit');

describe('BudgetMonitor (task 55)', () => {
  it('reads only limit items of the inbox on a usage report (VM-3081)', () => {
    setBudget({ per_run_usd: 2 }, shop);
    const list = vi.spyOn(mdb.repos.inbox, 'list');
    spend(running(shop), 3);
    expect(list).toHaveBeenCalled();
    expect(list.mock.calls.filter(([filter]) => filter?.type !== 'limit')).toEqual([]);
  });

  it('no budget configured: nothing is stopped or held', () => {
    const run = running(shop);
    spend(run, 500);
    expect(stops).toEqual([]);
    expect(monitor.holdUntil(project(shop))).toBeNull();
    expect(budgetItems()).toEqual([]);
  });

  it('per_run_usd stops the run once (one item) and does not hold the project', () => {
    setBudget({ per_run_usd: 2 }, shop);
    const run = running(shop);
    spend(run, 1.5);
    expect(stops).toEqual([]);
    spend(run, 0.6);
    spend(run, 0.1);
    expect(stops).toEqual([{ run: run.id, reason: 'budget: run cost $2.10 reached budget.per_run_usd $2.00' }]);
    expect(budgetItems()).toHaveLength(1);
    expect(budgetItems()[0]).toMatchObject({
      title: `Shop: run ${run.id} stopped at its budget ($2.00)`,
      project_id: shop.id,
      blocking: false,
    });
    expect(monitor.holdUntil(project(shop))).toBeNull();
    // A fresh run has a fresh budget.
    spend(running(shop), 1);
    expect(stops).toHaveLength(1);
  });

  it('daily_usd breach stops the project runs and holds the project until the rolling spend drops', () => {
    setBudget({ daily_usd: 5 }, shop);
    const first = running(shop);
    spend(first, 3);
    mdb.repos.runs.update(first.id, { status: 'succeeded' } as never);
    now += 2 * HOUR;
    const second = running(shop);
    const other = running(blog);
    spend(other, 50);
    expect(stops).toEqual([]);
    spend(second, 2.5);
    expect(stops).toEqual([{ run: second.id, reason: 'budget: Shop spent $5.50 in 24 h, budget.daily_usd $5.00' }]);
    const [item] = budgetItems();
    expect(item).toMatchObject({ title: 'Shop: daily budget reached ($5.50 of $5.00)', project_id: shop.id });
    expect(item!.options.map((o) => o.key)).toEqual(['wait', 'continue']);
    expect(mdb.repos.events.list({ type: 'budget.exceeded' })[0]?.data).toMatchObject({
      scope: 'project',
      spent_usd: 5.5,
      limit_usd: 5,
      item_id: item!.id,
    });
    // Held until the first $3 leaves the 24 h window (its minute + 24 h).
    const until = monitor.holdUntil(project(shop));
    expect(until).toBe(Date.parse('2026-11-27T10:01:00.000Z'));
    expect(monitor.holdUntil(project(blog))).toBeNull();
    // Further checks neither duplicate the item nor the stop.
    spend(second, 0.1);
    monitor.holdUntil(project(shop));
    expect(budgetItems()).toHaveLength(1);
    expect(stops).toHaveLength(1);
    now = until! + 1000;
    expect(monitor.holdUntil(project(shop))).toBeNull();
  });

  it('a `wait` answer keeps the hold without new items', () => {
    setBudget({ daily_usd: 1 }, shop);
    spend(running(shop), 1);
    const [item] = budgetItems();
    inbox.answer(item!, { option: 'wait' }, { kind: 'owner', actor: 'owner' });
    expect(monitor.holdUntil(project(shop))).not.toBeNull();
    spend(running(shop), 0.2);
    expect(budgetItems()).toHaveLength(1);
  });

  it('a `continue` answer allows runs for 24 h from the answer', () => {
    setBudget({ daily_usd: 1 }, shop);
    spend(running(shop), 1);
    const [item] = budgetItems();
    inbox.answer(item!, { option: 'continue' }, { kind: 'owner', actor: 'owner' });
    expect(monitor.holdUntil(project(shop))).toBeNull();
    const run = running(shop);
    spend(run, 1);
    expect(stops.map((s) => s.run)).not.toContain(run.id);
  });

  it('dismissing the item lifts that hold; more spend after it is a new hold', () => {
    setBudget({ daily_usd: 1 }, shop);
    spend(running(shop), 1);
    const [item] = budgetItems();
    inbox.resolve(item!, { kind: 'owner', actor: 'owner' });
    expect(monitor.holdUntil(project(shop))).toBeNull();
    // Spend that keeps the 24 h sum at the budget after the first dollar left the window pushes the hold further.
    now += HOUR;
    spend(running(shop), 1);
    expect(monitor.holdUntil(project(shop))).not.toBeNull();
    expect(budgetItems().filter((i) => i.status === 'open')).toHaveLength(1);
  });

  it('raising the budget ends the hold', () => {
    setBudget({ daily_usd: 1 }, shop);
    spend(running(shop), 1.2);
    expect(monitor.holdUntil(project(shop))).not.toBeNull();
    setBudget({ daily_usd: 10 }, shop);
    expect(monitor.holdUntil(project(shop))).toBeNull();
    // The hold item does not keep saying runs are held (task 318).
    expect(budgetItems().map((i) => i.status)).toEqual(['resolved']);
  });

  /** The owner saves the budget: the bus tells the monitor at once, as in app.ts. */
  function saveBudget(daily_usd: number | null, layer: 'project' | 'global'): void {
    setBudget({ daily_usd }, layer === 'project' ? shop : undefined);
    monitor.onEvent({
      type: 'config.changed',
      ...(layer === 'project' ? { project_id: shop.id } : {}),
      data: { layer, paths: ['budget.daily_usd'] },
    });
  }

  it.each([
    ['project', 20],
    ['project', null],
    ['global', 20],
  ] as const)('%s budget 10, then %s, then 10 again: held again with a new item (VM-2428)', (layer, raised) => {
    saveBudget(10, layer);
    spend(running(shop), 12);
    saveBudget(raised, layer);
    expect(monitor.holdUntil(project(shop))).toBeNull();
    expect(budgetItems().map((i) => i.status)).toEqual(['resolved']);

    now += 10 * 60_000;
    saveBudget(10, layer);
    const run = running(shop);
    spend(run, 9);
    expect(stops.map((s) => s.run)).toContain(run.id);
    expect(monitor.holdUntil(project(shop))).not.toBeNull();
    const open = budgetItems().filter((i) => i.status === 'open');
    expect(open).toHaveLength(1);
    // One item for the renewed hold; dismissing it lifts that one.
    monitor.holdUntil(project(shop));
    expect(budgetItems()).toHaveLength(2);
    inbox.resolve(open[0]!, { kind: 'owner', actor: 'owner' });
    expect(monitor.holdUntil(project(shop))).toBeNull();
  });

  it('a hold the owner dismissed stays lifted when the budget was higher for a while (VM-2428)', () => {
    saveBudget(10, 'project');
    spend(running(shop), 12);
    inbox.resolve(budgetItems()[0]!, { kind: 'owner', actor: 'owner' });
    saveBudget(20, 'project');
    saveBudget(10, 'project');
    expect(monitor.holdUntil(project(shop))).toBeNull();
  });

  it('a budget change lifts the hold item at once, without a scheduler pass (task 327)', () => {
    setBudget({ daily_usd: 0.002 }, shop);
    spend(running(shop), 0.003);
    expect(budgetItems().map((i) => i.status)).toEqual(['open']);
    setBudget({ daily_usd: null }, shop);
    // Changes of other keys do not touch budget items.
    monitor.onEvent({ type: 'config.changed', project_id: shop.id, data: { layer: 'project', paths: ['gates'] } });
    expect(budgetItems().map((i) => i.status)).toEqual(['open']);
    monitor.onEvent({
      type: 'config.changed',
      project_id: shop.id,
      data: { layer: 'project', paths: ['budget.daily_usd'] },
    });
    expect(budgetItems().map((i) => i.status)).toEqual(['resolved']);
  });

  it('the global layer daily_usd caps all projects together and stops every active run', () => {
    setBudget({ daily_usd: 4 });
    // The project overrides its own budget (higher); the global cap still applies to the sum.
    setBudget({ daily_usd: 100 }, shop);
    const a = running(shop);
    const b = running(blog);
    spend(a, 2);
    spend(b, 1);
    expect(stops).toEqual([]);
    spend(b, 1.5);
    expect(stops.map((s) => s.run).sort()).toEqual([a.id, b.id].sort());
    expect(stops[0]!.reason).toBe('budget: all projects spent $4.50 in 24 h, global budget.daily_usd $4.00');
    expect(monitor.holdUntil(project(shop))).not.toBeNull();
    expect(monitor.holdUntil(project(blog))).not.toBeNull();
    // Blog also exceeds the inherited per-project daily_usd 4? No: 2.5 < 4. One cluster item, without a project.
    const items = budgetItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ project_id: null, title: 'All projects: daily budget reached ($4.50 of $4.00)' });
    // Removing the global budget lifts the hold and resolves the cluster item (task 318).
    setBudget({ daily_usd: null });
    expect(monitor.holdUntil(project(blog))).toBeNull();
    expect(budgetItems()[0]?.status).toBe('resolved');
  });

  it('a budget only inherited from the global layer opens one item (the global one), not a project item too (task 320)', () => {
    setBudget({ daily_usd: 0.001 });
    const a = running(shop);
    spend(a, 0.003);
    const items = budgetItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      project_id: null,
      title: 'All projects: daily budget reached ($0.003 of $0.001)',
    });
    expect(items[0]!.context).toContain('`vibem config set --global budget.daily_usd <usd>`');
    expect(monitor.holdMessage(project(shop))).toMatch(
      /^daily budget reached: all projects spent \$0\.003 of \$0\.001/,
    );
  });

  it('money: cents, and sub-cent amounts with two significant digits (task 320)', () => {
    expect(usd(0)).toBe('$0.00');
    expect(usd(4.5)).toBe('$4.50');
    expect(usd(0.003)).toBe('$0.003');
    expect(usd(0.00123)).toBe('$0.0012');
    expect(usd(0.01)).toBe('$0.01');
    expect(usd(12.345)).toBe('$12.35');
  });
});
