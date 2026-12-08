// Run resources per node (task VM-130): automatic limits take the node's per-run max, explicit ones cap the run and
// are capped at the max with a note (never a refusal), automatic memory is shared with the other active runs.
import { DEFAULT_CONFIG, effectiveNodeResources, type Config, type Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  effectiveMemory,
  IDLE_SESSION_BASELINE_MB,
  memoryAccount,
  memoryFitNote,
  noNodeFits,
  nodeRunResources,
  requestShare,
  resolveRunResources,
  resourceRefusal,
  runResources,
  type LiveMemory,
  type MemoryCounting,
} from './resources.js';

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

describe('run resources (task VM-130)', () => {
  it('defaults: CPU and memory limits are automatic (null)', () => {
    expect(DEFAULT_CONFIG.resources.limits).toMatchObject({ cpus: null, memory_mb: null });
    expect(runResources(DEFAULT_CONFIG)).toEqual({
      limits: { cpus: null, memory_mb: null, pids: 4096, disk_gb: 20 },
      requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
    });
  });

  it('a Pi 5 with the adaptive reserve gives a run without explicit limits all 4 CPUs and ~7.2 GB', () => {
    expect(pi.effective_resources.reserve).toMatchObject({ cpus: 0, memory_mb: 806 });
    const r = resolveRunResources(pi, runResources(DEFAULT_CONFIG));
    expect(r).toEqual({
      limits: { cpus: 4, memory_mb: 7256, pids: 4096, disk_gb: 20 },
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

  it('automatic memory is the per-run max next to any active runs; only requests reserve (VM-303)', () => {
    const wanted = runResources(DEFAULT_CONFIG);
    // Three runs one after another on the same node: each gets the per-run max (limits may overcommit).
    const held: Pick<Run, 'resources'>[] = [];
    for (let i = 0; i < 3; i++) {
      expect(resourceRefusal(pi, wanted, held)).toBeNull();
      const r = resolveRunResources(pi, wanted);
      expect(r.limits).toMatchObject({ memory_mb: 7256, cpus: 4 });
      expect(r.requests.memory_mb).toBe(2048);
      expect(r.notes).toBeUndefined();
      held.push({ resources: r });
    }
    // Placement refuses only when the requests do not fit: 3 × 2048 MB + 2048 MB > 7256 MB.
    expect(resourceRefusal(pi, wanted, held)).toMatch(
      /not enough allocatable resources \(memory: 6144 MB requested by 3 active runs \+ 2048 MB > 7256 MB\)/,
    );
    // An explicit limit stays as configured.
    expect(resolveRunResources(pi, runResources(withLimits({ memory_mb: 5000 }))).limits.memory_mb).toBe(5000);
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

describe('nodeRunResources (VM-490)', () => {
  it('counts work runs apart from sessions and gives each run its mode', () => {
    const run = (id: string, mode: Run['mode']) =>
      ({ id, mode, project_id: 'P', status: 'running', resources: null }) as unknown as Run;
    const r = nodeRunResources({ last_heartbeat: null }, [
      run('a', 'dev'),
      run('b', 'controller'),
      run('c', 'chat'),
      run('d', 'test'),
    ]);
    expect(r.active_runs).toBe(4);
    expect(r.work_runs).toBe(2);
    expect(r.runs.map((x) => x.mode)).toEqual(['dev', 'controller', 'chat', 'test']);
  });
});

describe('live memory in placement (VM-973, VM-947)', () => {
  // The owner's master of 2026-12-06: 6200 MB allocatable; the global controller (2048 MB requested, 231 MB used) and
  // the project controller (3072 MB, 196 MB) are idle between turns; a design run asks for 3072 MB.
  const master = {
    name: 'master',
    effective_resources: {
      ...pi.effective_resources,
      allocatable: { ...pi.effective_resources.allocatable, memory_mb: 6200 },
    },
  };
  const run = (id: string, mode: Run['mode'], memory_mb: number) =>
    ({ id, mode, resources: { requests: { cpus: 0.5, memory_mb, pids: 256, disk_gb: 1 } } }) as Pick<
      Run,
      'id' | 'mode' | 'resources'
    >;
  const wanted = runResources(withLimits({ memory_mb: 6000 }, { memory_mb: 3072 }));
  const view = (used: Record<string, number>, idle: string[], freeMb: number | null = 5000): LiveMemory => ({
    usedMb: (id) => used[id] ?? null,
    idle: (r) => idle.includes(r.id),
    freeMb,
    minFreeMb: 1024,
  });
  const ctl = [run('G', 'controller', 2048), run('P', 'controller', 3072)];

  it('idle sessions hold their baseline (or their use), not their request: the design run fits', () => {
    // Without live data: requests only, as before.
    expect(resourceRefusal(master, wanted, ctl)).toMatch(
      /memory: 5120 MB requested by 2 active runs \+ 3072 MB > 6200 MB/,
    );
    const live = view({ G: 231, P: 196 }, ['G', 'P']);
    expect(effectiveMemory(ctl[0]!, live)).toBe(IDLE_SESSION_BASELINE_MB);
    expect(resourceRefusal(master, wanted, ctl, false, live)).toBeNull();
    // The fit score counts the held memory too.
    expect(requestShare(master, resolveRunResources(master, wanted), ctl, live)).toBeCloseTo(3072 / (6200 - 1024), 2);
  });

  it('a session in a turn holds its request; a run above its request holds its use; refusals say reserved / used', () => {
    // P is working (a turn runs): 2048 → 512 for G, 3072 for P = 3584 + 3072 > 6200.
    const busy = view({ G: 231, P: 196 }, ['G']);
    expect(resourceRefusal(master, wanted, ctl, false, busy)).toBe(
      'not enough allocatable resources (memory: 3584 MB held by 2 active runs (reserved 5120 / used 427 MB) + 3072 MB > 6200 MB)',
    );
    // Two dev runs requesting 1536 MB each but using 2800 and 1200: 2800 + 1536 = 4336 + 3072 > 6200.
    const devs = [run('A', 'dev', 1536), run('B', 'dev', 1536)];
    expect(resourceRefusal(master, wanted, devs)).toBeNull(); // requests alone would let it in
    expect(resourceRefusal(master, wanted, devs, false, view({ A: 2800, B: 1200 }, []))).toMatch(
      /memory: 4336 MB held by 2 active runs \(reserved 3072 \/ used 4000 MB\)/,
    );
    // Nothing measured: the requests are what counts, said as before VM-973.
    expect(resourceRefusal(master, wanted, ctl, false, view({}, []))).toMatch(
      /memory: 5120 MB requested by 2 active runs \+ 3072 MB > 6200 MB/,
    );
  });

  it('tight live memory refuses even when the reservations fit; no live free RAM = no such check', () => {
    const live = view({ G: 231, P: 196 }, ['G', 'P'], 3500);
    expect(resourceRefusal(master, wanted, ctl, false, live)).toBe(
      'not enough free memory now (free 3500 MB − 3072 MB < capacity.min_free_ram_mb 1024 MB)',
    );
    expect(resourceRefusal(master, wanted, ctl, false, view({ G: 231, P: 196 }, ['G', 'P'], null))).toBeNull();
    // The owner's forced start skips the fit (task VM-177).
    expect(resourceRefusal(master, wanted, ctl, true, live)).toBeNull();
  });
});

describe('placement memory mode used (VM-1311)', () => {
  // steamdeck on 2026-12-08: 14066 MB allocatable, 4 dev runs requesting 3072 MB each and using ~864 MB in total.
  const deck = {
    name: 'steamdeck',
    effective_resources: {
      ...pi.effective_resources,
      allocatable: { ...pi.effective_resources.allocatable, memory_mb: 14066 },
    },
  };
  const dev = (id: string) =>
    ({ id, mode: 'dev', resources: { requests: { cpus: 0.5, memory_mb: 3072, pids: 1024, disk_gb: 1 } } }) as Pick<
      Run,
      'id' | 'mode' | 'resources'
    >;
  const four = ['A', 'B', 'C', 'D'].map(dev);
  const peaks: Record<string, number> = { A: 300, B: 250, C: 200, D: 114 };
  const wanted = runResources(withLimits({ memory_mb: 6000 }, { memory_mb: 3072, cpus: 0.5 }));
  const counting = (over: Partial<MemoryCounting> = {}): MemoryCounting => ({
    mode: 'used',
    headroomPct: 30,
    floorMb: 512,
    windowMin: 10,
    peakMb: (id) => peaks[id] ?? null,
    fallback: null,
    pressure: null,
    ...over,
  });
  const view = (c: MemoryCounting | undefined, freeMb: number | null = 12000): LiveMemory => ({
    usedMb: (id) => (id in peaks ? peaks[id]! / 2 : null),
    idle: () => false,
    freeMb,
    minFreeMb: 1024,
    counting: c,
  });

  it('a 5th run fits by use; reserved refuses it as today', () => {
    expect(resourceRefusal(deck, wanted, four, false, view(counting({ mode: 'reserved' })))).toBe(
      'not enough allocatable resources (memory: 12288 MB held by 4 active runs (reserved 12288 / used 432 MB) + 3072 MB > 14066 MB)',
    );
    expect(resourceRefusal(deck, wanted, four, false, view(undefined))).toMatch(/12288 MB held by 4 active runs/);
    expect(resourceRefusal(deck, wanted, four, false, view(counting()))).toBeNull();
    // Each run: max(peak × 1.3, 512 floor) = 512 each (peaks are small) → 2048 held.
    expect(effectiveMemory(four[0]!, view(counting()))).toBe(512);
    expect(effectiveMemory(four[0]!, view(counting({ peakMb: () => 1000 })))).toBe(1300);
    expect(memoryFitNote(deck, resolveRunResources(deck, wanted), four, view(counting()))).toBe(
      'memory on steamdeck, used mode: held 2 GB by 4 active runs (peak 864 MB + 30 %, reserved 12 GB) + 3 GB ≤ 13.7 GB',
    );
    expect(memoryFitNote(deck, resolveRunResources(deck, wanted), four, view(counting({ mode: 'reserved' })))).toBe(
      null,
    );
  });

  it('unmeasured runs count their full request; the live free RAM still has to cover the new run', () => {
    const one = [...four, dev('E')];
    const live = view(counting());
    expect(effectiveMemory(one[4]!, live)).toBe(3072);
    expect(memoryAccount(one, live)).toEqual({
      mode: 'used',
      fallback: null,
      reserved_mb: 15360,
      counted_mb: 2048 + 3072,
      used_mb: 864,
      measured: 4,
      headroom_pct: 30,
    });
    expect(resourceRefusal(deck, wanted, four, false, view(counting(), 3500))).toBe(
      'not enough free memory now (free 3500 MB − 3072 MB < capacity.min_free_ram_mb 1024 MB)',
    );
    // Big peaks refuse in used mode too, and the refusal says how it counted.
    const big = view(counting({ peakMb: () => 2600 }));
    expect(resourceRefusal(deck, wanted, four, false, big)).toBe(
      'not enough allocatable resources (memory, used mode: held 13.2 GB by 4 active runs (peak 10400 MB + 30 %, reserved 12 GB) + 3 GB > 13.7 GB)',
    );
  });

  it('after an OOM kill the node counts reserved and says why; swap pressure refuses in used mode', () => {
    const why = 'OOM kill of run R on steamdeck at 09:40 UTC (placement.memory_oom_fallback_min 30: until 10:10 UTC)';
    const fallback = view(counting({ fallback: why }));
    expect(resourceRefusal(deck, wanted, four, false, fallback)).toBe(
      `not enough allocatable resources (memory: 12288 MB held by 4 active runs (reserved 12288 / used 432 MB; reserved mode: ${why}) + 3072 MB > 14066 MB)`,
    );
    expect(memoryAccount(four, fallback)).toMatchObject({ mode: 'reserved', fallback: why, counted_mb: 12288 });
    expect(memoryFitNote(deck, resolveRunResources(deck, wanted), [], fallback)).toBe(
      `memory on steamdeck counted as reserved: ${why}`,
    );
    const pressure = 'swap 80 % used > placement.memory_swap_max_pct 50 %';
    expect(resourceRefusal(deck, wanted, four, false, view(counting({ pressure })))).toBe(
      `memory pressure (used mode): ${pressure}`,
    );
    // Reserved mode keeps today's rules: swap does not refuse.
    expect(resourceRefusal(deck, wanted, [], false, view(counting({ mode: 'reserved', pressure })))).toBeNull();
  });
});

describe('test services in the requests (VM-860)', () => {
  it('are added after the requests are capped at the limits, and recorded apart', () => {
    const wanted = { ...runResources(DEFAULT_CONFIG), services: { cpus: 0, memory_mb: 6144, pids: 4096 } };
    const r = resolveRunResources(pi, wanted);
    expect(r.limits).toMatchObject({ memory_mb: 7256, pids: 4096 });
    expect(r.requests).toEqual({ cpus: 1, memory_mb: 2048 + 6144, pids: 1024 + 4096, disk_gb: 20 });
    expect(r.services).toEqual({ cpus: 0, memory_mb: 6144, pids: 4096 });
  });

  it('an idle session keeps its services share on top of the baseline', () => {
    const live: LiveMemory = { usedMb: () => 100, idle: () => true, freeMb: null, minFreeMb: 0 };
    const run = {
      id: 'R',
      mode: 'chat' as const,
      resources: {
        limits: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 1 },
        requests: { cpus: 1, memory_mb: 2048 + 6144, pids: 5120, disk_gb: 1 },
        services: { cpus: 0, memory_mb: 6144, pids: 4096 },
      },
    };
    expect(effectiveMemory(run, live)).toBe(IDLE_SESSION_BASELINE_MB + 6144);
  });
});
