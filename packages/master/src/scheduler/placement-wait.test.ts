// Stuck placement (task VM-948): ready work no node takes for `cluster.placement_wait_minutes` raises one health item
// per mode/lane with each node's reason and fixes; it resolves itself when a run starts. Real RunService placement over
// node records (like service.test.ts), the item helper like app.ts.
import { randomBytes } from 'node:crypto';
import { resolveConfig, type ConfigOverrides, type InboxItem, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { EventBus } from '../events/bus.js';
import { HealthItems } from '../inbox/health.js';
import { LaneService } from '../lanes/index.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { PlacementWaitFixes } from './placement-wait-fixes.js';
import { nodeRefusals, placementWaitItem, placementWaitKey, PLACEMENT_WAIT_PREFIX } from './placement-wait.js';
import { Scheduler, type SchedulerOptions } from './service.js';

let mdb: MasterDatabase;
let runs: RunService;
let connected: Set<string>;
let now: number;
const MIN = 60_000;

const node = (name: string, over: Record<string, unknown> = {}) => {
  const n = mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 4 }, ...over } as never);
  connected.add(n.id);
  return mdb.repos.nodes.get(n.id)!;
};
const project = (slug: string): Project => mdb.repos.projects.create({ slug, name: slug } as never);
const health = () => new HealthItems({ repos: mdb.repos, now: () => now });
const items = () =>
  mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key?.startsWith(PLACEMENT_WAIT_PREFIX));
const open = () => items().filter((i) => i.status === 'open');

/** The `placementWait` hooks as app.ts wires them (without the RAM facts and waiting tasks). */
const waitHooks: NonNullable<SchedulerOptions['placementWait']> = {
  raise: (p, stream, reason, since, forceNode) =>
    void health().raise({
      ...placementWaitItem({
        project: p,
        stream,
        reason,
        since,
        forceNode,
        nodeIds: new Map(mdb.repos.nodes.list().map((n) => [n.name, n.id])),
      }),
      project_id: p.id,
      urgency: 'urgent',
    }),
  resolve: (p, stream, why) => void health().resolve(placementWaitKey(p.id, stream), why),
  sweep: (live) => {
    for (const i of health().episodesWith(PLACEMENT_WAIT_PREFIX)) {
      if (!live.has(i.dedup_key!)) health().resolve(i.dedup_key!, 'the work no longer waits for a node');
    }
  },
};

const scheduler = (over: Partial<SchedulerOptions> = {}) =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
    placementWait: waitHooks,
    now: () => now,
    ...over,
  });

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  connected = new Set();
  now = Date.now();
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
  });
});
afterEach(() => mdb.close());

const answer = (item: InboxItem, option: string, by = 'owner') =>
  mdb.repos.inbox.update(item.id, {
    status: 'answered',
    answer: { option, text: null, by, at: new Date().toISOString() },
  })!;

describe('stuck placement items (VM-948)', () => {
  it('a ready design task (dev work, VM-1839) no node takes for 15 min raises one item with per-node reasons; a start resolves it', async () => {
    // The 2026-12-06 case: master has no room (here: cordoned), steamdeck does not allow dev runs. Not every node
    // refuses the mode, so the VM-770 item stays quiet — this one reports it.
    const master = node('master', { status: 'cordoned' });
    const deck = node('steamdeck', { settings: { 'runtime.allowed_modes': ['test', 'merge'] } });
    const a = project('a');
    const t = mdb.repos.tasks.create({ project_id: a.id, title: 'Page', type: 'design', status: 'ready' } as never);
    const side: string[] = [];
    const s = scheduler({ sideStuck: { raise: (_p, m) => side.push(m), resolve: () => undefined } });
    await s.tick();
    now += 14 * MIN;
    await s.tick();
    expect(items()).toEqual([]);
    now += 2 * MIN;
    await s.tick();
    await s.tick();
    expect(open()).toHaveLength(1); // one per episode, not one per pass
    expect(side).toEqual([]);
    const item = open()[0]!;
    expect(item.dedup_key).toBe(placementWaitKey(a.id, { mode: 'dev' }));
    expect(item.urgency).toBe('urgent');
    expect(item.title).toBe('Dev runs wait for a node in a');
    expect(item.context).toContain('- **master** (cordoned): cordoned');
    expect(item.context).toContain(
      '- **steamdeck** (mode not allowed): dev runs not allowed (node setting runtime.allowed_modes)',
    );
    expect(item.context).toContain('allow dev runs on a node');
    expect(item.context).toContain('uncordon a node');
    expect(item.options.map((o) => o.key)).toEqual([`allow:${deck.id}`]);
    expect(item.options[0]!.label).toBe('Allow dev runs on steamdeck');

    // The master comes back: the run starts there and the item resolves itself.
    mdb.repos.nodes.update(master.id, { status: 'ready' } as never);
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['dev']);
    expect(open()).toEqual([]);
    expect(items()[0]!.context).toMatch(/Recovered after .+: a dev run started\./);

    // A new episode that ends because the work is gone resolves too.
    for (const r of mdb.repos.runs.list({ project_id: a.id })) runs.end(r as Run, 'succeeded', 'done', 'test');
    mdb.repos.nodes.update(master.id, { status: 'cordoned' } as never);
    await s.tick();
    now += 16 * MIN;
    await s.tick();
    expect(open()).toHaveLength(1);
    mdb.repos.tasks.update(t.id, { status: 'cancelled' } as never);
    await s.tick();
    expect(open()).toEqual([]);
    expect(items().find((i) => i.status === 'resolved' && /no longer waits/.test(i.context))).toBeDefined();
  });

  it('the threshold is config cluster.placement_wait_minutes; owner-fixable refusals stay with their own item', async () => {
    node('pi', { status: 'draining' });
    node('box', { settings: { 'runtime.allowed_modes': ['chat'] } });
    const a = project('a');
    mdb.repos.projects.update(a.id, { config_overrides: { cluster: { placement_wait_minutes: 5 } } } as never);
    mdb.repos.tasks.create({ project_id: a.id, title: 'work', status: 'ready' } as never);
    const s = scheduler();
    await s.tick();
    now += 4 * MIN;
    await s.tick();
    expect(open()).toEqual([]);
    now += 2 * MIN;
    await s.tick();
    expect(open().map((i) => i.dedup_key)).toEqual([placementWaitKey(a.id, { mode: 'dev' })]);
    expect(open()[0]!.title).toBe('Dev runs wait for a node in a');

    // A refusal only the owner fixes (VM-117 reports it at 10 min): no item of this kind beside it.
    const b = project('b');
    mdb.repos.tasks.create({ project_id: b.id, title: 'work', status: 'ready' } as never);
    const fake = Object.create(runs) as RunService;
    fake.start = () =>
      Promise.reject(new Error("no node can take the run: pi: run limits above the node's per-run max (cpus 4 > 3)"));
    const stuck: string[] = [];
    const s2 = scheduler({ runs: fake, stuck: { raise: (p) => stuck.push(p.slug), resolve: () => undefined } });
    const before = open().length;
    await s2.tick();
    now += 20 * MIN;
    await s2.tick();
    expect(stuck).toContain('b');
    // A fresh scheduler (a master restart): its first pass swept a's item, whose start is now refused the same way.
    expect(open()).toHaveLength(before - 1);
    expect(open().some((i) => i.dedup_key === placementWaitKey(b.id, { mode: 'dev' }))).toBe(false);
  });

  it('one item per lane: each stream that waits for a node gets its own', async () => {
    node('pi', { settings: { 'runtime.allowed_modes': ['test', 'merge'] } });
    node('box', { status: 'cordoned' });
    mdb.repos.config.put({ cluster: { max_parallel_runs: 8 } } as never);
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const lanes = new LaneService({
      db: mdb,
      events,
      config: (pr) =>
        resolveConfig({
          global: (mdb.repos.config.get()?.data ?? {}) as ConfigOverrides,
          project: (mdb.repos.projects.get(pr.id)?.config_overrides ?? {}) as ConfigOverrides,
        }).config,
    });
    (runs as unknown as { opts: Record<string, unknown> }).opts.lanes = {
      load: (pr: Project, ref: string) => lanes.load(pr, ref),
      ofTask: (t: never) => lanes.laneOfTask(t),
    };
    let p = project('l');
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } } } as never);
    p = mdb.repos.projects.get(p.id)!;
    const web = mdb.repos.tasks.create({ project_id: p.id, title: 'web', status: 'ready' } as never);
    mdb.repos.tasks.create({ project_id: p.id, title: 'main work', status: 'ready' } as never);
    const lane = lanes.open(
      p,
      { name: 'Web', tasks: [web.id], owned_paths: ['packages/web/**'], justification: 'disjoint files' },
      { actor: 'owner', kind: 'owner' },
    );
    const laneScope = (projectId: string, l: string | null) => lanes.scope(projectId, l);
    const s = scheduler({
      lanes: {
        open: (id) => lanes.openLanes(id),
        hasDevWork: (id, l) => new TaskService({ db: mdb, laneScope }).next(id, 'dev', { lane: l }).task !== null,
      },
    });
    await s.tick();
    now += 16 * MIN;
    await s.tick();
    const keys = open()
      .map((i) => i.dedup_key)
      .sort();
    expect(keys).toEqual(
      [placementWaitKey(p.id, { mode: 'dev' }), placementWaitKey(p.id, { mode: 'dev', lane })].sort(),
    );
    expect(open().map((i) => i.title)).toContain(`Dev runs of lane ${lane.key} wait for a node in l`);
  });

  it('a master restart: open items of episodes no longer waiting are swept once', async () => {
    node('pi');
    const a = project('a');
    health().raise({ key: placementWaitKey(a.id, { mode: 'research' }), title: 'old', context: 'old' });
    const s = scheduler();
    await s.tick();
    expect(open()).toEqual([]);
  });
});

describe('other projects take the last slot (VM-2309): the episode of work the pass did not try goes on', () => {
  /** A controller session holds most of the node's memory (no cluster slot): runs of `heavy` do not fit beside it, small
   * ones of `other`, which goes first and has no work yet, do. */
  const world = () => {
    mdb.repos.config.put({ cluster: { max_parallel_runs: 1 } } as never);
    const pi = node('pi', { resources: { allocatable: { memory_mb: 32_768 } } });
    mdb.repos.runs.create({
      project_id: project('holder').id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: pi.id,
      resources: { requests: { cpus: 1, memory_mb: 20_480, disk_gb: 1, pids: 64 }, limits: {} },
    } as never);
    const memory = { memory_mb: 16_384 };
    const heavy: Project = mdb.repos.projects.create({
      slug: 'heavy',
      name: 'heavy',
      priority: 5,
      config_overrides: { resources: { requests: memory, limits: memory } },
    } as never);
    const other: Project = mdb.repos.projects.create({ slug: 'other', name: 'other', priority: 1 } as never);
    const task = work(heavy, 'train the model');
    return { heavy, other, task };
  };
  const work = (p: Project, title: string) =>
    mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready' } as never);
  const endRuns = (p: Project) => {
    for (const r of mdb.repos.runs.list({ project_id: p.id })) {
      if (r.status === 'queued') runs.end(r as Run, 'succeeded', 'done', 'test');
    }
    for (const t of mdb.repos.tasks.list(p.id)) mdb.repos.tasks.update(t.id, { status: 'done' } as never);
  };

  it('an open item stays until its work is gone', async () => {
    const { other, task } = world();
    const s = scheduler();
    await s.tick();
    now += 16 * MIN;
    await s.tick();
    expect(open()).toHaveLength(1);
    work(other, 'small fix');
    now += MIN;
    expect((await s.tick()).started.map((r) => r.project)).toEqual(['other']);
    expect(items().map((i) => i.status)).toEqual(['open']);
    expect(items()[0]!.context).not.toContain('Recovered');
    // A slot is free again and the work is gone: now it resolves.
    endRuns(other);
    mdb.repos.tasks.update(task.id, { status: 'done' } as never);
    now += MIN;
    await s.tick();
    expect(open()).toEqual([]);
  });

  it('the item is raised although other projects took the slot in between', async () => {
    const { other } = world();
    const s = scheduler();
    for (let i = 0; i < 3; i++) {
      await s.tick();
      now += 5 * MIN;
      work(other, `fix ${i}`);
      expect((await s.tick()).started.map((r) => r.project)).toEqual(['other']);
      now += 5 * MIN;
      endRuns(other);
    }
    expect(items().map((i) => i.title)).toEqual(['Dev runs wait for a node in heavy']);
  });

  it('after a master restart the sweep waits for a pass that tried every stream', async () => {
    const { heavy, other } = world();
    health().raise({ key: placementWaitKey(heavy.id, { mode: 'dev' }), title: 'waits', context: 'waits' });
    health().raise({ key: placementWaitKey(heavy.id, { mode: 'merge' }), title: 'old', context: 'old' });
    work(other, 'small fix');
    const s = scheduler();
    expect((await s.tick()).started.map((r) => r.project)).toEqual(['other']);
    expect(open()).toHaveLength(2);
    endRuns(other);
    now += MIN;
    await s.tick();
    expect(open().map((i) => i.title)).toEqual(['waits']);
  });
});

describe('stuck placement fixes (VM-948)', () => {
  it('reserved resources offer "start now" on the forceable node; the owner\'s click starts it forced and resolves', async () => {
    const master = node('master');
    const a = project('a');
    mdb.repos.tasks.create({ project_id: a.id, title: 'Page', type: 'design', status: 'ready' } as never);
    const refusal =
      'no node can take the run: master: not enough allocatable resources (memory: 6.0 GB requested by 3 runs + 2.0 GB > 7.0 GB)';
    let refuse = true;
    const calls: unknown[] = [];
    const fake = Object.create(runs) as RunService;
    fake.start = (...args: Parameters<RunService['start']>) => {
      calls.push(args[1]);
      return refuse
        ? Promise.reject(
            new HttpError(409, 'conflict', refusal, { reason: 'no_placement', forceable: true, force_node: 'master' }),
          )
        : runs.start(...args);
    };
    const s = scheduler({ runs: fake });
    await s.tick();
    now += 16 * MIN;
    await s.tick();
    const item = open()[0]!;
    expect(item.context).toContain('- **master** (resources): not enough allocatable resources');
    expect(item.options.map((o) => o.key)).toEqual([`start:${master.id}`]);
    expect(item.options[0]!.label).toBe('Start a dev run now on master');

    refuse = false;
    const forgotten: string[] = [];
    const fixes = new PlacementWaitFixes({
      repos: mdb.repos,
      allowMode: () => undefined,
      start: (p, body) => fake.start(p, body, 'owner'),
      note: () => undefined,
      forget: (k) => forgotten.push(k),
    });
    expect(await fixes.onAnswered(answer(item, `start:${master.id}`))).toBe('applied');
    expect(calls.at(-1)).toEqual({ mode: 'dev', node: master.id, force: true });
    const after = mdb.repos.inbox.get(item.id)!;
    expect(after.status).toBe('resolved');
    expect(after.context).toMatch(/Fixed: Started dev run \S+ on master\.$/);
    expect(forgotten).toEqual([item.dedup_key]);
  });

  it('"allow" adds the mode to the node; a controller\'s answer or a failed fix reopens the item with why', async () => {
    const deck = node('steamdeck', { settings: { 'runtime.allowed_modes': ['dev', 'test'] } });
    const a = project('a');
    const key = placementWaitKey(a.id, { mode: 'design' });
    const raise = () =>
      health().raise({
        key,
        title: 't',
        context: 'c',
        options: [{ key: `allow:${deck.id}`, label: 'Allow dev runs on steamdeck' }],
      }).item;
    const notes: string[] = [];
    const allowed: string[] = [];
    let fail = false;
    const fixes = new PlacementWaitFixes({
      repos: mdb.repos,
      allowMode: (n, mode) => {
        if (fail) throw new Error('node is gone offline');
        allowed.push(`${n.name}:${mode}`);
      },
      start: () => Promise.reject(new Error('unused')),
      note: (_i, text) => notes.push(text),
    });
    const item = raise();
    expect(item.options).toHaveLength(1);
    expect(await fixes.onAnswered(answer(item, `allow:${deck.id}`, 'controller:a'))).toBe('failed');
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('open');
    expect(notes.at(-1)).toMatch(/only the owner/);
    fail = true;
    expect(await fixes.onAnswered(answer(item, `allow:${deck.id}`))).toBe('failed');
    expect(notes.at(-1)).toBe('The fix was not applied: node is gone offline');
    fail = false;
    expect(await fixes.onAnswered(answer(item, `allow:${deck.id}`))).toBe('applied');
    expect(allowed).toEqual(['steamdeck:dev']);
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('resolved');
    // Other items and "Got it" are not touched.
    expect(await fixes.onAnswered(answer(raise(), 'acknowledged'))).toBe('ignored');
  });
});

describe('design variant items (VM-2041): the side stream waits for dev runs of its variant', () => {
  it('the start-up sweep keeps the item of a variant that still waits for a node', async () => {
    const p = project('p');
    const variant = mdb.repos.tasks.create({ project_id: p.id, title: 'variant A', status: 'ready' } as never);
    const key = placementWaitKey(p.id, { mode: 'design' });
    // Raised before the restart; the variant waits for a node then and now.
    const before = health().raise({ key, title: 't', context: 'c', project_id: p.id }).item;
    const s = scheduler({
      runs: {
        start: () =>
          Promise.reject(new Error('no node can take the run: pi: not enough allocatable resources (memory 4096 MB)')),
      } as never,
      // No work-slot work: the only waiting work is the design variant of the side slot.
      selectMode: () => ({ mode: null, reason: 'no work in any mode' }),
      designVariants: () => [{ task: variant.key, variant: null }],
      variantRuns: () => 0,
    });
    const pass = await s.tick();
    expect(pass.refused.some((r) => /design variant run/.test(r.reason))).toBe(true);
    expect(mdb.repos.inbox.get(before.id)!.status).toBe('open');
    // An item of a stream that no longer waits is still swept.
    const gone = health().raise({ key: placementWaitKey(p.id, { mode: 'merge' }), title: 'm', context: 'c' }).item;
    expect(mdb.repos.inbox.get(gone.id)!.status).toBe('open');
    const fresh = scheduler({
      runs: { start: () => Promise.reject(new Error('unused')) } as never,
      selectMode: () => ({ mode: null, reason: 'no work in any mode' }),
      designVariants: () => [{ task: variant.key, variant: null }],
      variantRuns: () => 0,
    });
    await fresh.tick();
    expect(mdb.repos.inbox.get(gone.id)!.status).toBe('resolved');
  });

  it('its fixes allow dev runs and start a dev run for the variant that waits, with its profile', async () => {
    const p = project('p');
    const variant = mdb.repos.tasks.create({ project_id: p.id, title: 'Page — variant A', status: 'ready' } as never);
    const pi = node('pi');
    const built = placementWaitItem({
      project: p,
      stream: { mode: 'design' },
      reason:
        'no node can take the run: pi: dev runs not allowed (node setting runtime.allowed_modes); ' +
        'deck: not enough allocatable resources (memory 4096 MB)',
      since: now - 20 * MIN,
      nodeIds: new Map([['pi', pi.id]]),
      forceNode: 'pi',
      waiting: [variant.key],
    });
    expect(built.title).toBe('Design variant runs wait for a node in p');
    expect(built.options.map((o) => o.label)).toEqual(['Allow dev runs on pi', 'Start a design variant run now on pi']);
    expect(built.context).toContain('allow dev runs on a node');
    const item = health().raise({ ...built, project_id: p.id, urgency: 'urgent' }).item;
    const allowed: string[] = [];
    const started: unknown[] = [];
    const profile = { name: 'A', provider: 'claude' as const, effort: 'max' as const, accounts: [] };
    let waiting: { task: string; variant: typeof profile } | null = { task: variant.key, variant: profile };
    const fixes = new PlacementWaitFixes({
      repos: mdb.repos,
      allowMode: (_n, mode) => void allowed.push(mode),
      start: (_p, body, v) => {
        started.push({ body, variant: v ?? null });
        return Promise.resolve({ id: 'r1', status: 'queued' } as never);
      },
      sideWork: (_p, mode) => (mode === 'design' ? waiting : null),
      note: () => undefined,
    });
    expect(await fixes.onAnswered(answer(item, `allow:${pi.id}`))).toBe('applied');
    expect(allowed).toEqual(['dev']);
    mdb.repos.inbox.update(item.id, { status: 'open', answer: null });
    expect(await fixes.onAnswered(answer(item, `start:${pi.id}`))).toBe('applied');
    expect(started).toEqual([{ body: { mode: 'dev', node: pi.id, force: true, task: variant.key }, variant: profile }]);
    expect(mdb.repos.inbox.get(item.id)!.context).toMatch(
      new RegExp(`Started dev run r1 for ${variant.key} on pi\\.$`),
    );
    // No variant waits any more: the start fails (the item reopens) instead of starting a plain dev run.
    waiting = null;
    mdb.repos.inbox.update(item.id, { status: 'open', answer: null });
    expect(await fixes.onAnswered(answer(item, `start:${pi.id}`))).toBe('failed');
    expect(started).toHaveLength(1);
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('open');
  });
});

describe('nodeRefusals (VM-948)', () => {
  it('splits a placement refusal per node and classifies each reason', () => {
    expect(
      nodeRefusals(
        'no node can take the run: a: cordoned; b: design runs not allowed (node setting runtime.allowed_modes); ' +
          'c: at its run limit (capacity.max_runs 2); d: no usable claude account (x logged out, y limited until 5); ' +
          'e: not connected; f: free RAM 300 MB < 512 MB; g: too hot (90 °C ≥ 80 °C)',
      ).map((r) => `${r.node}=${r.block}`),
    ).toEqual(['a=cordoned', 'b=mode_not_allowed', 'c=run_limit', 'd=accounts', 'e=offline', 'f=resources', 'g=other']);
    expect(nodeRefusals('the project is paused')).toEqual([]);
  });
});
