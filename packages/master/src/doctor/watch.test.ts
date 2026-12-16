// Health watch (task VM-142): cheap checks on a short tick; an item opens after `fail_after` bad ticks and resolves
// after `recover_after` good ones (flap damping), fail = urgent, warn = normal; fake checks and a fake clock.
import type { DoctorStatus } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { HealthItems } from '../inbox/health.js';
import { nodeConnection, type DoctorCheckDef } from './checks.js';
import { HealthWatch, WATCH_CHECKS, WATCH_DEFAULTS, type WatchConfig } from './watch.js';

let db: MasterDatabase;
let events: EventBus;
let now: number;
let status: Record<string, DoctorStatus>;

beforeEach(() => {
  db = memoryDb();
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
  now = Date.parse('2026-11-30T10:00:00.000Z');
  status = { disk: 'ok', 'node.connection': 'ok' };
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
});

const check = (id: string, nodeId?: string): DoctorCheckDef => ({
  id: id.split('.')[0]!,
  title: id,
  run: () =>
    status[id] === undefined
      ? []
      : [
          {
            id,
            title: id === 'disk' ? 'Data disk' : 'Node connection',
            status: status[id]!,
            detail: `${id} is ${status[id]}`,
            fix: status[id] === 'ok' ? null : 'fix it',
            ...(nodeId ? { scope: 'node' as const, node_id: nodeId, node_name: 'pi' } : {}),
          },
        ],
});

const watch = (config: WatchConfig = WATCH_DEFAULTS) =>
  new HealthWatch({
    deps: { now: () => now, version: 't', dataDir: null },
    repos: db.repos,
    events,
    config: () => config,
    checks: [check('disk'), check('node.connection', 'N1')],
  });
const open = () => db.repos.inbox.list({ status: 'open', type: 'health' });

describe('HealthWatch (task VM-142)', () => {
  it('watches only the cheap checks (the job queue since VM-164)', () => {
    expect(WATCH_CHECKS.map((c) => c.id).sort()).toEqual(
      ['account', 'automations', 'backups', 'disk', 'git', 'jobs', 'node', 'outbox'].sort(),
    );
  });

  it('opens an item after fail_after bad ticks (fail = urgent) and resolves it after recover_after good ones', async () => {
    const w = watch();
    status['node.connection'] = 'fail';
    expect((await w.tick()).raised).toEqual([]);
    const [item] = (await w.tick()).raised;
    expect(item).toMatchObject({
      type: 'health',
      urgency: 'urgent',
      dedup_key: 'doctor:node.connection@N1',
      node_id: 'N1',
      title: 'Node connection (pi): failing',
    });
    expect((await w.tick()).raised).toEqual([]); // still failing: no second item
    status['node.connection'] = 'ok';
    now += 120_000;
    expect((await w.tick()).resolved).toEqual([]);
    expect((await w.tick()).resolved).toEqual([]);
    const [done] = (await w.tick()).resolved;
    expect(done).toMatchObject({ id: item!.id, status: 'resolved' });
    expect(done!.context).toMatch(/Recovered after .*: the check passed 3 times in a row\./);
    expect(open()).toEqual([]);
  });

  it('a check that keeps failing with the same facts updates its item at most every HEALTH_SEEN_EVERY_MS (VM-2062)', async () => {
    db.close();
    db = memoryDb(now); // created_at on the watch's clock
    events = new EventBus({ repos: db.repos, transaction: db.transaction });
    const w = watch();
    status['node.connection'] = 'fail';
    await w.tick();
    const [item] = (await w.tick()).raised;
    const stored = () => db.repos.inbox.get(item!.id)!;
    const first = stored();
    for (let i = 0; i < 4; i++) {
      now += 120_000; // 2-minute ticks, 8 min in all: the facts stay the same, the item is not rewritten
      await w.tick();
    }
    expect(stored()).toMatchObject({ context: first.context, version: first.version });
    now += 2 * 120_000; // past 10 min: one quiet last-seen refresh
    await w.tick();
    expect(stored().version).toBe(first.version + 1);
    now += 120_000;
    await w.tick();
    expect(stored().version).toBe(first.version + 1);
  });

  it('damps flapping: a single bad tick between good ones never opens an item; a blip does not resolve one', async () => {
    const w = watch();
    for (const s of ['fail', 'ok', 'fail', 'ok', 'warn', 'ok'] as DoctorStatus[]) {
      status.disk = s;
      await w.tick();
    }
    expect(open()).toEqual([]);
    status.disk = 'warn';
    await w.tick();
    await w.tick();
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ urgency: 'normal', title: 'Data disk: warning' });
    for (const s of ['ok', 'ok', 'warn', 'ok', 'ok'] as DoctorStatus[]) {
      status.disk = s;
      await w.tick();
    }
    expect(open()).toHaveLength(1);
    // A warning that turns into a failure becomes urgent.
    status.disk = 'fail';
    await w.tick();
    await w.tick();
    expect(open()[0]!.urgency).toBe('urgent');
  });

  it('a check that disappears (node removed) counts as good; daily-only items are left alone', async () => {
    const w = watch({ tick_minutes: 2, fail_after: 1, recover_after: 1 });
    status['node.connection'] = 'fail';
    await w.tick();
    db.repos.inbox.create({ type: 'health', title: 'tools', dedup_key: 'doctor:node.tools@N1', created_by: 'system' });
    delete status['node.connection'];
    const { resolved } = await w.tick();
    expect(resolved.map((i) => i.dedup_key)).toEqual(['doctor:node.connection@N1']);
    expect(open().map((i) => i.dedup_key)).toEqual(['doctor:node.tools@N1']);
  });

  it('ticks on the configured interval; 0 minutes pauses', async () => {
    vi.useFakeTimers();
    let ticks = 0;
    let config: WatchConfig = { tick_minutes: 2, fail_after: 2, recover_after: 3 };
    const w = new HealthWatch({
      deps: { now: () => now, version: 't', dataDir: null },
      repos: db.repos,
      config: () => config,
      checks: [{ id: 'disk', title: 'd', run: () => (ticks++, []) }],
    });
    w.start();
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 10);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(ticks).toBe(2);
    config = { ...config, tick_minutes: 0 };
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(ticks).toBe(2);
    w.stop();
  });

  it('an item opened while a tick ran is not counted good by that tick (VM-352)', async () => {
    // Inbox timestamps on the watch's clock, so "opened after the tick started" is comparable.
    db.close();
    db = memoryDb(now);
    const health = new HealthItems({ repos: db.repos, now: () => now });
    // The node check reads "ok"; meanwhile (same tick) the node event opens the offline item.
    const node: DoctorCheckDef = {
      id: 'node',
      title: 'Nodes',
      run: async () => {
        health.raise({
          key: 'doctor:node.connection@N1',
          title: 'Node pi is offline',
          context: 'offline',
          urgency: 'urgent',
        });
        return [{ ...nodeConnection({ id: 'N1', name: 'pi', status: 'ready', last_heartbeat: null } as never) }];
      },
    };
    const w = new HealthWatch({
      deps: { now: () => now, version: 't', dataDir: null },
      repos: db.repos,
      config: () => ({ ...WATCH_DEFAULTS, recover_after: 1 }),
      checks: [node],
    });
    expect((await w.tick()).resolved).toEqual([]);
    expect(open()).toHaveLength(1);
  });
});
