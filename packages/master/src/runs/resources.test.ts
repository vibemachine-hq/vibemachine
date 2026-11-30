// Run resources per node (task VM-130): automatic limits take the node's per-run max, explicit ones cap the run and
// are capped at the max with a note (never a refusal), automatic memory is shared with the other active runs.
import { DEFAULT_CONFIG, effectiveNodeResources, type Config, type Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { noNodeFits, resolveRunResources, resourceRefusal, runResources } from './resources.js';

/** Raspberry Pi 5, 8 GB: 4 cores, 8062 MB RAM. */
const PI5 = { cpus: 4, ram: { total_mb: 8062 }, disk: { total_mb: 467968 } };
const pi = { name: 'pi', effective_resources: effectiveNodeResources({}, PI5) };
const withLimits = (
  limits: Partial<Config['resources']['limits']>,
  requests: Partial<Config['resources']['requests']> = {},
) => ({
  resources: {
    limits: { ...DEFAULT_CONFIG.resources.limits, ...limits },
    requests: { ...DEFAULT_CONFIG.resources.requests, ...requests },
  },
});
const activeRun = (limitMb: number, requestMb = 2048): Pick<Run, 'resources'> => ({
  resources: {
    limits: { cpus: 4, memory_mb: limitMb, pids: 1024, disk_gb: 20 },
    requests: { cpus: 1, memory_mb: requestMb, pids: 1024, disk_gb: 20 },
  },
});

describe('run resources (task VM-130)', () => {
  it('defaults: CPU and memory limits are automatic (null)', () => {
    expect(DEFAULT_CONFIG.resources.limits).toMatchObject({ cpus: null, memory_mb: null });
    expect(runResources(DEFAULT_CONFIG)).toEqual({
      limits: { cpus: null, memory_mb: null, pids: 1024, disk_gb: 20 },
      requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
    });
  });

  it('a Pi 5 with the adaptive reserve gives a run without explicit limits all 4 CPUs and ~7.2 GB', () => {
    expect(pi.effective_resources.reserve).toMatchObject({ cpus: 0, memory_mb: 806 });
    const r = resolveRunResources(pi, runResources(DEFAULT_CONFIG));
    expect(r).toEqual({
      limits: { cpus: 4, memory_mb: 7256, pids: 1024, disk_gb: 20 },
      requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
      auto: ['cpus', 'memory_mb'],
    });
  });

  it('an explicit number in a layer caps the run; requests above it are capped too', () => {
    const r = resolveRunResources(pi, runResources(withLimits({ cpus: 2, memory_mb: 1024 })));
    expect(r.limits).toMatchObject({ cpus: 2, memory_mb: 1024 });
    expect(r.requests).toMatchObject({ cpus: 1, memory_mb: 1024 });
    expect(r.auto).toBeUndefined();
    expect(r.notes).toBeUndefined();
    // One key explicit, the other automatic.
    expect(resolveRunResources(pi, runResources(withLimits({ memory_mb: 4096 }))).auto).toEqual(['cpus']);
  });

  it('a limit above the per-run max is capped with a note and never refuses the node', () => {
    const wanted = runResources(withLimits({ cpus: 6, memory_mb: 9000 }));
    const r = resolveRunResources(pi, wanted);
    expect(r.limits).toMatchObject({ cpus: 4, memory_mb: 7256 });
    expect(r.notes).toEqual([
      "cpus limit 6 CPUs capped at pi's per-run max 4 CPUs",
      "memory limit 9000 MB capped at pi's per-run max 7256 MB",
    ]);
    expect(resourceRefusal(pi, wanted, [])).toBeNull();
  });

  it('automatic memory next to active runs: allocatable minus their limits, the request as a floor', () => {
    const wanted = runResources(DEFAULT_CONFIG);
    const one = resolveRunResources(pi, wanted, [activeRun(3000)]);
    expect(one.limits.memory_mb).toBe(4256);
    expect(one.limits.cpus).toBe(4); // CPU only throttles: no sharing
    expect(one.notes).toEqual(["memory 4256 MB: pi's allocatable 7256 MB minus 3000 MB held by 1 active run"]);
    const floor = resolveRunResources(pi, wanted, [activeRun(4000, 1024), activeRun(3000, 1024)]);
    expect(floor.limits.memory_mb).toBe(2048);
    expect(floor.notes![0]).toMatch(/the request as a floor/);
    // An explicit limit is not shared.
    expect(
      resolveRunResources(pi, runResources(withLimits({ memory_mb: 5000 })), [activeRun(4000)]).limits.memory_mb,
    ).toBe(5000);
    // Placement still packs by requests.
    expect(resourceRefusal(pi, wanted, [activeRun(3000, 3000), activeRun(1000, 3000)])).toMatch(
      /not enough allocatable resources \(memory: 6000 MB requested by 2 active runs \+ 2048 MB > 7256 MB\)/,
    );
  });

  it('a node without a heartbeat gets the old fixed limits for automatic ones', () => {
    const unknown = { name: 'new', effective_resources: effectiveNodeResources({}, null) };
    const r = resolveRunResources(unknown, runResources(DEFAULT_CONFIG));
    expect(r.limits).toMatchObject({ cpus: 2, memory_mb: 3072 });
    expect(r.notes).toHaveLength(2);
  });

  it('noNodeFits judges only explicit limits', () => {
    expect(noNodeFits([pi], runResources(DEFAULT_CONFIG))).toBeNull();
    expect(noNodeFits([pi], runResources(withLimits({ memory_mb: 9000 })))).toMatch(
      /memory 9000 MB, disk 20 GB\): per-run max of pi \(max 4 CPUs, 7256 MB, 437 GB\); runs get at most/,
    );
  });
});

describe('per-run default of the node (task VM-134)', () => {
  it('automatic limits take the node default, never above its per-run max; explicit limits ignore it', () => {
    const node = { ...pi, settings: { 'per_run_default.cpus': 1, 'per_run_default.memory_mb': 2048 } };
    expect(resolveRunResources(node, runResources(DEFAULT_CONFIG)).limits).toMatchObject({ cpus: 1, memory_mb: 2048 });
    const shrunk = {
      name: 'pi',
      effective_resources: effectiveNodeResources({ limits_per_run_max: { memory_mb: 1024 } }, PI5),
      settings: { 'per_run_default.memory_mb': 2048 },
    };
    expect(resolveRunResources(shrunk, runResources(DEFAULT_CONFIG)).limits.memory_mb).toBe(1024);
    expect(resolveRunResources(node, runResources(withLimits({ memory_mb: 3072 }))).limits.memory_mb).toBe(3072);
  });
});
