// VM-2222: the CPU use a node reports covers only the moment since the last look of the load shedder, not the time since
// the previous heartbeat. Both read `MetricsCollector`'s one pair of counters, both every 10 s and started together
// (main.ts starts the shedder, then connects): the heartbeat always follows the shedder by the same fraction of a
// second. Expected (metrics.ts cpuPercent: "Busy share of all cores since the previous heartbeat (0–100)").
import { NODE_HEARTBEAT_INTERVAL_MS } from '../../../../packages/shared/src/index.js';
import { expect, it } from 'vitest';
import { MetricsCollector, type CpuTimes, type MetricsProbe } from '../../../../packages/node/src/metrics.js';
import { LoadShedder, SHED_INTERVAL_MS } from '../../../../packages/node/src/shedding.js';

/** Time between the shedder's look and the heartbeat: how long the connection to the master took at the start. */
const CONNECT_MS = 200;

/**
 * A 4-core node through one minute of heartbeats. It is busy (or idle) all the time but for the last 200 ms of each
 * interval, which are the opposite. Returns the CPU use of the heartbeats, wired like `vibem-node run`.
 */
async function minute(busy: boolean, withShedder: boolean): Promise<number[]> {
  const cpu: CpuTimes = { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
  const run = (ms: number, works: boolean) => (works ? (cpu.user += ms) : (cpu.idle += ms));
  const no = () => Promise.reject(new Error('not there'));
  const probe: MetricsProbe = {
    cpuTimes: () => [1, 2, 3, 4].map(() => ({ ...cpu })),
    loadavg: () => [2, 2, 2],
    memory: () => ({ total: 8e9, free: 4e9 }),
    disk: () => Promise.resolve({ total: 1e11, free: 5e10 }),
    readFile: no,
    readdir: no,
    exec: no,
    dockerPing: () => Promise.resolve(true),
  };
  let now = 0;
  const metrics = new MetricsCollector({ probe, accountsDir: '/nonexistent', now: () => now });
  // main.ts: `sample` of the load shedder reads the quick heartbeat of the same collector.
  const shedder = new LoadShedder({
    target: { sheddable: () => [], shed: () => Promise.resolve(), unshed: () => Promise.resolve() },
    sample: () => {
      const q = metrics.quick();
      return q.load?.[0] !== undefined && q.cpus ? { load: q.load[0], cores: q.cpus } : null;
    },
    now: () => now,
  });
  const seen: number[] = [];
  for (let i = 0; i < 6; i++) {
    run(SHED_INTERVAL_MS - CONNECT_MS, busy);
    now += SHED_INTERVAL_MS - CONNECT_MS;
    if (withShedder) await shedder.tick();
    run(CONNECT_MS, !busy);
    now += CONNECT_MS;
    seen.push((await metrics.collect()).cpu);
  }
  return seen;
}

it('the shedder and the heartbeat have the same period, so their distance never changes', () => {
  expect(SHED_INTERVAL_MS).toBe(NODE_HEARTBEAT_INTERVAL_MS);
});

it.each([
  ['control, no shedder: busy 98 % of the time', true, false, 98],
  ['control, no shedder: idle 98 % of the time', false, false, 2],
  ['busy 98 % of the time', true, true, 98],
  ['idle 98 % of the time', false, true, 2],
])('%s', async (_name, busy, withShedder, cpu) => {
  expect(await minute(busy, withShedder)).toEqual(Array(6).fill(cpu));
});
