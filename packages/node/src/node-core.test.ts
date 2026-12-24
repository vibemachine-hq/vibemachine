import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE_HEARTBEAT_INTERVAL_MS } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { NodeDataDir } from './data-dir.js';
import type { CpuTimes, MetricsProbe } from './metrics.js';
import { nodeCore } from './node-core.js';
import { SHED_INTERVAL_MS } from './shedding.js';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.useRealTimers();
});

/** Time between the load check and the heartbeat: how long the connection to the master took at the start. */
const CONNECT_MS = 200;

// The load check once read the CPU through the heartbeat's counters, so a heartbeat covered only the CONNECT_MS since.
it.each([
  ['busy', true, 98],
  ['idle', false, 2],
])(
  'a heartbeat reports the CPU use since the previous one, not since the load check: %s (VM-2460)',
  async (_name, busy, expected) => {
    expect(SHED_INTERVAL_MS).toBe(NODE_HEARTBEAT_INTERVAL_MS);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const tmp = await mkdtemp(join(tmpdir(), 'node-core-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));

    const cpu: CpuTimes = { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
    const absent = () => Promise.reject(new Error('not there'));
    const loadavg = vi.fn(() => [2, 2, 2]);
    const probe: MetricsProbe = {
      cpuTimes: () => Array.from({ length: 4 }, () => ({ ...cpu })),
      loadavg,
      memory: () => ({ total: 8e9, free: 4e9 }),
      disk: () => Promise.resolve({ total: 1e11, free: 5e10 }),
      readFile: absent,
      readdir: absent,
      exec: absent,
      dockerPing: () => Promise.resolve(true),
    };
    const core = nodeCore({
      capabilities: {
        nodeId: 'n1',
        dataDir: new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] }),
        env: {},
        runtime: new FakeRuntime(),
        hostRuntime: null,
        selfContainer: null,
      },
      masterUrl: 'http://127.0.0.1:1',
      hostInspection: false,
      probe,
      diskUsage: absent,
      runStats: () => Promise.resolve({}),
      gpuUsage: absent,
      devices: () => Promise.resolve([]),
      system: absent,
    });
    cleanups.push(core.startShedding());

    /** The machine does the opposite of its usual only between the load check and the heartbeat. */
    const pass = async (ms: number, works: boolean) => {
      if (works) cpu.user += ms;
      else cpu.idle += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };
    const seen: (number | undefined)[] = [];
    await pass(CONNECT_MS, !busy);
    await core.agent.heartbeat();
    for (let i = 0; i < 3; i++) {
      loadavg.mockClear();
      await pass(SHED_INTERVAL_MS - CONNECT_MS, busy);
      expect(loadavg, 'the load check ran').toHaveBeenCalledOnce();
      await pass(CONNECT_MS, !busy);
      seen.push((await core.agent.heartbeat()).cpu);
    }
    expect(seen).toEqual([expected, expected, expected]);
  },
);
