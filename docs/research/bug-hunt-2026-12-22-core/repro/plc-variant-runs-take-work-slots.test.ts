// VM-2222: active design-variant runs take the slots of the normal work. Since VM-1839 they are dev runs, and the
// scheduler's work pass (free slots, one work run per project, `workflow.max_dev_runs`) and the mode choice
// (runs/mode.ts, directRuns) count every active dev run: two variants fill the default `cluster.max_parallel_runs` for
// all projects, and their own project gets no dev or test run until the drawings are done.
// Expected: header of scheduler/service.ts and SPEC §6.2.1 "Slot": variant runs keep a slot of their own, "do not count
// against `cluster.max_parallel_runs`, do not make the project busy for its work run (a dev or test run starts beside one)".
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { Scheduler, type SchedulerOptions } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { isVariant } from '../../../../packages/master/src/tasks/design-variants.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 8 } } as never);
  now = Date.now();
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
  });
});
afterEach(() => mdb.close());

/** The scheduler as app.ts wires its design variants. */
const scheduler = () =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
    variantRuns: (p) =>
      (['queued', 'starting', 'running', 'idle'] as const)
        .flatMap((status) => mdb.repos.runs.list({ project_id: p.id, status, mode: 'dev' }))
        .filter((r) => r.task_ids.some((id) => isVariant(mdb.repos.tasks.get(id)!))).length,
    designVariants: (p, preview) =>
      new TaskService({ db: mdb }).variantWork(p.id, preview).map(({ task, variant }) => ({ task: task.key, variant })),
    now: () => now,
  } satisfies SchedulerOptions);

const project = (slug: string, config_overrides: object = {}) =>
  mdb.repos.projects.create({ slug, name: slug, config_overrides } as never) as Project;
const task = (p: Project, over: object) => mdb.repos.tasks.create({ project_id: p.id, title: 'x', ...over } as never);

/** The variants of one design run in `p`: two at once, or `count` as its concurrency allows. */
async function drawVariants(s: Scheduler, p: Project, count = 2) {
  task(p, { title: 'Settings page', type: 'design' });
  const pass = await s.tick();
  expect(pass.started).toHaveLength(count);
  const drawing = mdb.repos.runs.list({ project_id: p.id }) as Run[];
  for (const r of drawing) mdb.repos.runs.update(r.id, { status: 'running' });
  return drawing;
}
const variants = { task_types: { design: { concurrency: 2, variants: [{ provider: 'claude' }, { provider: 'claude', effort: 'max' }] } } };

describe('active design variant runs', () => {
  it('take no cluster slot: another project still starts its work run', async () => {
    mdb.repos.config.put({ cluster: { max_parallel_runs: 2 } } as never);
    const a = project('a', variants);
    const s = scheduler();
    await drawVariants(s, a);
    const b = project('b');
    task(b, { title: 'work' });
    const pass = await s.tick();
    expect({ skipped: pass.skipped ?? null, started: pass.started.map((r) => r.project) }).toEqual({
      skipped: null,
      started: ['b'],
    });
  });

  it.each(['direct', 'parallel'] as const)('do not make their project busy: its work run starts beside them (%s)', async (mode) => {
    mdb.repos.config.put({ cluster: { max_parallel_runs: 8 } } as never);
    const a = project('a', { ...variants, workflow: { mode, max_dev_runs: 1 } });
    const s = scheduler();
    await drawVariants(s, a);
    const work = task(a, { title: 'work' });
    expect(new TaskService({ db: mdb }).next(a.id, 'dev').task?.id).toBe(work.id);
    const pass = await s.tick();
    expect(pass.started.map((r) => r.mode)).toEqual(['dev']);
  });

  it('do not make their project busy with the default settings: one variant at a time, direct mode, max_dev_runs 8', async () => {
    const a = project('a', { task_types: { design: { variants: variants.task_types.design.variants } } });
    const s = scheduler();
    await drawVariants(s, a, 1);
    task(a, { title: 'work' });
    const pass = await s.tick();
    expect(pass.started.map((r) => r.mode)).toEqual(['dev']);
  });

  it('control: the same work starts in the same pass order once the variant runs ended', async () => {
    mdb.repos.config.put({ cluster: { max_parallel_runs: 2 } } as never);
    const a = project('a', { ...variants, workflow: { mode: 'direct', max_dev_runs: 1 } });
    const s = scheduler();
    const drawing = await drawVariants(s, a);
    for (const r of drawing) {
      mdb.repos.runs.update(r.id, { status: 'completed', ended_at: new Date(now).toISOString() });
      for (const id of r.task_ids) mdb.repos.tasks.update(id, { status: 'done' });
    }
    task(a, { title: 'work' });
    const b = project('b');
    task(b, { title: 'work' });
    const pass = await s.tick();
    expect(pass.started.map((r) => r.project).sort()).toEqual(['a', 'b']);
  });

  it('do not make their project busy: a due test starts beside them (direct)', async () => {
    mdb.repos.config.put({ cluster: { max_parallel_runs: 8 } } as never);
    const a = project('a', variants);
    const s = scheduler();
    await drawVariants(s, a);
    task(a, { title: 'done work', status: 'review' });
    const pass = await s.tick();
    expect(pass.started.map((r) => r.mode)).toEqual(['test']);
  });
});
