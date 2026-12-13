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
    for (const i of health().openWith(PLACEMENT_WAIT_PREFIX)) {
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
    sideWork: (p, mode) => new TaskService({ db: mdb }).next(p.id, mode).task !== null,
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

describe('stuck placement items (VM-948)', () => {
  it('a ready design task no node takes for 15 min raises one item with per-node reasons; a start resolves it', async () => {
    // The 2026-12-06 case: master has no room (here: cordoned), steamdeck does not allow design runs. Not every node
    // refuses the mode, so the VM-770 item stays quiet — this one reports it.
    const master = node('master', { status: 'cordoned' });
    const deck = node('steamdeck', { settings: { 'runtime.allowed_modes': ['dev', 'test', 'merge'] } });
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
    expect(item.dedup_key).toBe(placementWaitKey(a.id, { mode: 'design' }));
    expect(item.urgency).toBe('urgent');
    expect(item.title).toBe('Design runs wait for a node in a');
    expect(item.context).toContain('- **master** (cordoned): cordoned');
    expect(item.context).toContain(
      '- **steamdeck** (mode not allowed): design runs not allowed (node setting runtime.allowed_modes)',
    );
    expect(item.context).toContain('allow design runs on a node');
    expect(item.context).toContain('uncordon a node');
    expect(item.options.map((o) => o.key)).toEqual([`allow:${deck.id}`]);
    expect(item.options[0]!.label).toBe('Allow design runs on steamdeck');

    // The master comes back: the run starts there and the item resolves itself.
    mdb.repos.nodes.update(master.id, { status: 'ready' } as never);
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['design']);
    expect(open()).toEqual([]);
    expect(items()[0]!.context).toMatch(/Recovered after .+: a design run started\./);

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

describe('stuck placement fixes (VM-948)', () => {
  const answer = (item: InboxItem, option: string, by = 'owner') =>
    mdb.repos.inbox.update(item.id, {
      status: 'answered',
      answer: { option, text: null, by, at: new Date().toISOString() },
    })!;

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
    expect(item.options[0]!.label).toBe('Start a design run now on master');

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
    expect(calls.at(-1)).toEqual({ mode: 'design', node: master.id, force: true });
    const after = mdb.repos.inbox.get(item.id)!;
    expect(after.status).toBe('resolved');
    expect(after.context).toMatch(/Fixed: Started design run \S+ on master\.$/);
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
        options: [{ key: `allow:${deck.id}`, label: 'Allow design runs on steamdeck' }],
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
    expect(allowed).toEqual(['steamdeck:design']);
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('resolved');
    // Other items and "Got it" are not touched.
    expect(await fixes.onAnswered(answer(raise(), 'acknowledged'))).toBe('ignored');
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
