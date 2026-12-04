// Node resource history (task VM-310): heartbeats folded into 1m/15m buckets, read back by range, pruned by gc, and
// recorded from the node channel's heartbeats.
import { PROTOCOL_VERSION, nodeHistoryResolutionFor } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { gcRunner } from '../jobs/gc.js';
import { memoryDb } from '../../test/db.js';
import { NodeResourceHistory, bucketStart, sampleOf } from './resource-history.js';
import { NodeService, type NodeSocket } from './service.js';

const T0 = Date.parse('2026-12-02T10:00:00.000Z');
const MIN = 60_000;
let clock = T0;
let mdb: MasterDatabase;
let history: NodeResourceHistory;

const hb = (at: number, cpu: number, extra: object = {}) => ({
  at: new Date(at).toISOString(),
  cpu,
  load: [cpu / 50, 0.5, 0.4],
  ram: { total_mb: 8000, free_mb: 8000 - cpu * 40 },
  disk: { total_mb: 100_000, free_mb: 60_000 },
  temperature: 40 + cpu / 10,
  ...extra,
});

beforeEach(() => {
  clock = T0;
  mdb = memoryDb();
  history = new NodeResourceHistory({ repo: mdb.repos.nodeSamples, now: () => clock });
});
afterEach(() => mdb.close());

describe('NodeResourceHistory', () => {
  it('folds heartbeats into 1m and 15m buckets: averages, maxima, last totals', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    // Three heartbeats in the minute 10:00, one in 10:01, one in 10:16.
    history.record(node.id, hb(T0 + 5_000, 10));
    history.record(node.id, hb(T0 + 15_000, 30));
    history.record(node.id, hb(T0 + 25_000, 50, { ram: { total_mb: 8192, free_mb: 6192 }, temperature: null }));
    history.record(node.id, hb(T0 + MIN + 1, 20));
    history.record(node.id, hb(T0 + 16 * MIN, 80));
    clock = T0 + 20 * MIN;

    const minute = history.list(node.id, { since: new Date(T0).toISOString(), by: '1m' });
    expect(minute).toMatchObject({ node_id: node.id, by: '1m', step_s: 60, since: new Date(T0).toISOString() });
    expect(minute.samples.map((s) => s.at)).toEqual([
      '2026-12-02T10:00:00.000Z',
      '2026-12-02T10:01:00.000Z',
      '2026-12-02T10:16:00.000Z',
    ]);
    expect(minute.samples[0]).toEqual({
      at: '2026-12-02T10:00:00.000Z',
      heartbeats: 3,
      cpu_pct: 30,
      cpu_max_pct: 50,
      load1: 0.6,
      // used = 400, 1200, 2000 MB
      memory_used_mb: 1200,
      memory_max_mb: 2000,
      memory_total_mb: 8192,
      disk_used_mb: 40_000,
      disk_total_mb: 100_000,
      // 41, 43 and one heartbeat without a temperature
      temperature_max: 43,
      // No agent_memory in these heartbeats (older nodes).
      agent_rss_mb: null,
      agent_rss_max_mb: null,
      agent_heap_used_mb: null,
      agent_heap_max_mb: null,
      agent_heap_limit_mb: null,
      agent_heap_live_mb: null,
      agent_used_mb: null,
      agent_used_max_mb: null,
      agent_file_mb: null,
      agent_limit_mb: null,
      agent_with_master: false,
    });

    const quarter = history.list(node.id, { since: new Date(T0).toISOString(), by: '15m' });
    expect(quarter.step_s).toBe(900);
    expect(quarter.samples.map((s) => [s.at, s.heartbeats, s.cpu_pct, s.cpu_max_pct])).toEqual([
      ['2026-12-02T10:00:00.000Z', 4, 27.5, 50],
      ['2026-12-02T10:15:00.000Z', 1, 80, 80],
    ]);
  });

  it('stores the live heap after the last major GC beside the heap in use (VM-726)', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const mem = (heap: number, live?: number) => ({
      agent_memory: {
        rss_mb: 200,
        heap_used_mb: heap,
        heap_limit_mb: 387,
        ...(live !== undefined ? { heap_live_mb: live } : {}),
        used_mb: 250,
        peak_mb: 300,
        limit_mb: 512,
      },
    });
    history.record(node.id, hb(T0 + 5_000, 10, mem(320, 90)));
    history.record(node.id, hb(T0 + 15_000, 10, mem(150, 110)));
    // Before the agent's first major GC: no live heap, the average is not diluted.
    history.record(node.id, hb(T0 + 25_000, 10, mem(200)));
    const [s] = history.list(node.id, { since: new Date(T0).toISOString(), by: '1m' }).samples;
    expect(s).toMatchObject({ agent_heap_used_mb: 670 / 3, agent_heap_live_mb: 100 });
  });

  it("folds the agent's own memory: RSS, heap, working set and file cache, limits as last reported (VM-687)", () => {
    const node = mdb.repos.nodes.create({ name: 'master', arch: 'arm64' });
    const mem = (rss: number, heap: number, used: number | null, file: number | null, limit: number | null) => ({
      agent_memory: {
        rss_mb: rss,
        heap_used_mb: heap,
        heap_limit_mb: 384 + heap / 10,
        used_mb: used,
        file_mb: file,
        peak_mb: 700,
        limit_mb: limit,
        with_master: true,
      },
    });
    history.record(node.id, hb(T0 + 5_000, 10, mem(300, 200, 280, 380, 768)));
    history.record(node.id, hb(T0 + 15_000, 10, mem(320, 240, 300, 400, 768)));
    // An older node (no agent_memory) does not count, nor dilute the averages.
    history.record(node.id, hb(T0 + 25_000, 10));
    // Without cgroup v2: no working set, file cache or limit; the last limit reported in the bucket wins.
    history.record(node.id, hb(T0 + 35_000, 10, mem(340, 280, null, null, null)));
    const [s] = history.list(node.id, { since: new Date(T0).toISOString(), by: '1m' }).samples;
    expect(s).toMatchObject({
      heartbeats: 4,
      agent_rss_mb: 320,
      agent_rss_max_mb: 340,
      agent_heap_used_mb: 240,
      agent_heap_max_mb: 280,
      agent_heap_limit_mb: 412,
      agent_heap_live_mb: null,
      agent_used_mb: 290,
      agent_used_max_mb: 300,
      agent_file_mb: 390,
      agent_limit_mb: null,
      agent_with_master: true,
    });
    // A node of its own (no with_master) with an older heartbeat format (no heap, no file cache).
    const deck = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    history.record(deck.id, hb(T0, 5, { agent_memory: { rss_mb: 90, used_mb: 120, peak_mb: 200, limit_mb: 1024 } }));
    const [d] = history.list(deck.id, { since: new Date(T0).toISOString(), by: '15m' }).samples;
    expect(d).toMatchObject({
      agent_rss_mb: 90,
      agent_heap_used_mb: null,
      agent_heap_live_mb: null,
      agent_heap_limit_mb: null,
      agent_used_mb: 120,
      agent_file_mb: null,
      agent_limit_mb: 1024,
      agent_with_master: false,
    });
  });

  it('a heartbeat without values counts as a heartbeat only', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    history.record(node.id, { at: new Date(T0).toISOString() });
    history.record(node.id, { at: new Date(T0 + 1000).toISOString(), cpu: 12 });
    const [s] = history.list(node.id, { since: new Date(T0).toISOString(), by: '1m' }).samples;
    expect(s).toMatchObject({
      heartbeats: 2,
      cpu_pct: 12,
      load1: null,
      memory_used_mb: null,
      memory_total_mb: null,
      disk_used_mb: null,
      temperature_max: null,
    });
    expect(sampleOf({ ram: { total_mb: 100, free_mb: 120 } }).mem_used_mb).toBe(0);
  });

  it('range defaults: last 24 h at 1m; an older since switches to 15m; the bucket holding since is included', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    history.record(node.id, hb(T0 - 2 * 24 * 60 * MIN, 5)); // two days ago
    history.record(node.id, hb(T0 - 30 * MIN, 15));
    history.record(node.id, hb(T0 - 7 * MIN + 10_000, 25)); // 09:53:10
    const def = history.list(node.id, {});
    expect(def.by).toBe('1m');
    expect(def.since).toBe(new Date(T0 - 24 * 60 * MIN).toISOString());
    expect(def.samples.map((s) => s.cpu_pct)).toEqual([15, 25]);
    // since 09:53:30 still returns the 09:53 bucket
    expect(history.list(node.id, { since: new Date(T0 - 7 * MIN + 30_000).toISOString() }).samples).toHaveLength(1);
    const week = history.list(node.id, { since: new Date(T0 - 7 * 24 * 60 * MIN).toISOString() });
    expect(week.by).toBe('15m');
    expect(week.samples.map((s) => s.cpu_pct)).toEqual([5, 15, 25]);
    expect(nodeHistoryResolutionFor(T0 - 24 * 60 * MIN, T0)).toBe('1m');
    expect(nodeHistoryResolutionFor(T0 - 24 * 60 * MIN - 1, T0)).toBe('15m');
    expect(bucketStart(T0 + 14 * MIN + 59_999, '15m')).toBe('2026-12-02T10:00:00.000Z');
  });

  it('gc keeps 1m buckets 24 h and 15m buckets 30 days; other nodes and a deleted node', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const other = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const DAY = 24 * 60 * MIN;
    history.record(node.id, hb(T0 - 31 * DAY, 1));
    history.record(node.id, hb(T0 - 2 * DAY, 2));
    history.record(node.id, hb(T0 - MIN, 3));
    history.record(other.id, hb(T0 - MIN, 9));
    const logs: string[] = [];
    const out = await gcRunner(
      mdb.repos,
      () => clock,
      undefined,
      undefined,
      history,
    )({
      progress: () => {},
      log: (l: string) => logs.push(l),
      signal: new AbortController().signal,
    } as never);
    expect(out).toMatchObject({ node_history_purged: { '1m': 2, '15m': 1 } });
    expect(logs).toContain('node resource history buckets removed: 1m 2, 15m 1');
    const since = new Date(T0 - 40 * DAY).toISOString();
    expect(history.list(node.id, { since, by: '1m' }).samples.map((s) => s.cpu_pct)).toEqual([3]);
    expect(history.list(node.id, { since, by: '15m' }).samples.map((s) => s.cpu_pct)).toEqual([2, 3]);
    expect(history.list(other.id, { since, by: '1m' }).samples.map((s) => s.cpu_pct)).toEqual([9]);
    mdb.repos.nodes.delete(node.id);
    expect(history.list(node.id, { since, by: '15m' }).samples).toEqual([]);
  });
});

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {}
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

describe('node channel heartbeats', () => {
  it('each heartbeat lands in the history at the master receive time', async () => {
    const svc = new NodeService({
      db: mdb,
      tokens: new TokenService({ repos: mdb.repos }),
      helloTimeoutMs: 60_000,
      now: () => clock,
    });
    svc.history = history;
    try {
      const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
      const sock = new FakeSocket();
      svc.attach(node.id, sock);
      sock.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'arm64' });
      await flush();
      // The node's clock is an hour off: the bucket follows the master's clock.
      sock.emit({ type: 'heartbeat', heartbeat: hb(T0 + 3_600_000, 42) });
      clock = T0 + 10_000;
      sock.emit({ type: 'heartbeat', heartbeat: hb(T0 + 3_600_000, 58) });
      await flush();
      const h = history.list(node.id, { since: new Date(T0).toISOString(), by: '1m' });
      expect(h.samples.map((s) => [s.at, s.heartbeats, s.cpu_pct])).toEqual([['2026-12-02T10:00:00.000Z', 2, 50]]);
    } finally {
      svc.stop();
    }
  });
});
