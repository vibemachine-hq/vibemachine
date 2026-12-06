import { describe, expect, it } from 'vitest';
import {
  LoadShedder,
  RESTORE_AFTER_MS,
  SHED_AFTER_MS,
  shedCpus,
  type SheddableRun,
  type ShedTarget,
} from './shedding.js';

/** A fake run executor: runs with CPU limits, recording every shed/unshed. */
function fakeTarget(runs: SheddableRun[]) {
  const calls: string[] = [];
  const base = new Map(runs.map((r) => [r.runId, r.cpus]));
  const target: ShedTarget = {
    sheddable: () => runs.map((r) => ({ ...r })),
    shed: (id, cpus, text) => {
      calls.push(`shed ${id} ${cpus}: ${text}`);
      const r = runs.find((x) => x.runId === id)!;
      Object.assign(r, { cpus, shed: true });
      return Promise.resolve();
    },
    unshed: (id, text) => {
      calls.push(`unshed ${id}: ${text}`);
      const r = runs.find((x) => x.runId === id)!;
      Object.assign(r, { cpus: base.get(id)!, shed: false });
      return Promise.resolve();
    },
  };
  return { target, calls, runs };
}

const run = (runId: string, startedAt: number, extra: Partial<SheddableRun> = {}): SheddableRun => ({
  runId,
  startedAt,
  cpus: 8,
  shed: false,
  pinned: false,
  ...extra,
});

function setup(runs: SheddableRun[]) {
  let now = 1_000_000;
  let load = 0;
  const logs: string[] = [];
  const fake = fakeTarget(runs);
  const shedder = new LoadShedder({
    target: fake.target,
    sample: () => ({ load, cores: 8 }),
    now: () => now,
    log: (m) => logs.push(m),
  });
  /** Ticks every 10 s for `ms` at the given load. */
  const hold = async (l: number, ms: number) => {
    load = l;
    for (let t = 0; t <= ms; t += 10_000) {
      await shedder.tick();
      now += 10_000;
    }
  };
  return { ...fake, shedder, hold, logs };
}

describe('LoadShedder (VM-1048)', () => {
  it('halves the newest run after a sustained overload, the next newest after another window, and says why', async () => {
    const s = setup([run('old', 1), run('new', 2)]);
    await s.hold(98, SHED_AFTER_MS - 20_000);
    expect(s.calls).toEqual([]);
    await s.hold(98, 20_000);
    expect(s.calls).toEqual([
      'shed new 4: CPU limit 8 → 4: the node is overloaded (load 98/8 cores, threshold 12, for 2 min); restored when the load drops',
    ]);
    await s.hold(98, SHED_AFTER_MS);
    expect(s.calls.map((c) => c.split(':')[0])).toEqual(['shed new 4', 'shed old 4']);
  });

  it('ignores short spikes', async () => {
    const s = setup([run('a', 1)]);
    for (let i = 0; i < 5; i++) {
      await s.hold(98, 60_000);
      await s.hold(2, 10_000);
    }
    expect(s.calls).toEqual([]);
  });

  it('restores after the load stayed below the threshold, the most recently shed first, one per window', async () => {
    const s = setup([run('old', 1), run('new', 2)]);
    await s.hold(98, 2 * SHED_AFTER_MS + 10_000);
    expect(s.runs.map((r) => r.shed)).toEqual([true, true]);
    await s.hold(5, RESTORE_AFTER_MS - 20_000);
    expect(s.calls.filter((c) => c.startsWith('unshed'))).toEqual([]);
    await s.hold(5, 20_000);
    expect(s.calls.filter((c) => c.startsWith('unshed'))).toEqual([
      'unshed new: CPU limit restored: the load dropped (load 5/8 cores, threshold 12)',
    ]);
    await s.hold(5, RESTORE_AFTER_MS);
    expect(s.runs.map((r) => r.shed)).toEqual([false, false]);
    expect(s.runs.map((r) => r.cpus)).toEqual([8, 8]);
  });

  it('leaves pinned runs and runs at the minimum alone; never kills', async () => {
    const s = setup([run('pinned', 2, { pinned: true }), run('tiny', 1, { cpus: 0.5 })]);
    await s.hold(98, 3 * SHED_AFTER_MS);
    expect(s.calls).toEqual([]);
  });

  it('max_load_per_core 0 turns it off and gives back what was taken', async () => {
    const s = setup([run('a', 1, { cpus: 4, shed: true, maxLoadPerCore: 0 })]);
    await s.hold(98, 10_000);
    expect(s.calls).toEqual(['unshed a: CPU limit restored: load shedding is off']);
  });

  it('uses the newest run’s setting as the threshold', async () => {
    const s = setup([run('a', 1, { maxLoadPerCore: 1.5 }), run('b', 2, { maxLoadPerCore: 20 })]);
    await s.hold(98, 2 * SHED_AFTER_MS);
    expect(s.calls).toEqual([]);
  });

  it('a failing update is logged, not thrown', async () => {
    const s = setup([run('a', 1)]);
    s.target.shed = () => Promise.reject(new Error('the run container does not exist on this node'));
    await s.hold(98, SHED_AFTER_MS);
    expect(s.logs).toEqual(['load shedding of run a failed: the run container does not exist on this node']);
  });

  it('shedCpus halves to 0.1 steps, at least 0.5', () => {
    expect([8, 3, 1.5, 1, 0.6].map(shedCpus)).toEqual([4, 1.5, 0.8, 0.5, 0.5]);
  });
});
