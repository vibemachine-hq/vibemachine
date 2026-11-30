// Placement engine (SPEC §8, task 91): filters with a reason per node, scoring, explanation.
import type { Node, Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { explainPlacement, parseTaint, placeRun, throttledNow, type PlacementInput } from './placement.js';

function node(name: string, extra: Partial<Node> = {}, hb: Record<string, unknown> = {}): Node {
  return {
    id: `id-${name}`,
    version: 1,
    name,
    arch: 'arm64',
    status: 'ready',
    labels: {},
    taints: [],
    capacity: { max_runs: 2, min_free_ram_mb: 512, max_temp_c: 80, cpu_limit: 4, mem_limit_mb: 4096 },
    work_windows: [],
    last_heartbeat: { cpus: 4, load: [0, 0, 0], ram: { total_mb: 8000, free_mb: 4000 }, temperature: 50, ...hb },
    vibem_version: '0.4.0',
    resources: {},
    effective_resources: { totals: { cpus: 4 }, disk: { accepting_runs: true } },
    devices: [],
    ...extra,
  } as unknown as Node;
}

const base = (nodes: Node[], extra: Partial<PlacementInput<string>> = {}): PlacementInput<string> => ({
  nodes,
  connected: new Set(nodes.map((n) => n.id)),
  runtime: 'docker',
  require: {},
  prefer: {},
  active: () => [],
  resourceRefusal: () => null,
  ...extra,
});

describe('placement engine (task 91)', () => {
  it('test runs only on x86, dev prefers the fast node; the explanation names every node', () => {
    const pi = node('pi', { labels: { speed: 'slow' } });
    const x86 = node('x86', { arch: 'amd64', labels: { speed: 'fast' } });
    const test = placeRun(base([pi, x86], { require: { arch: 'amd64' } }));
    expect(test.chosen?.node.name).toBe('x86');
    expect(explainPlacement(test)).toEqual(['pi: labels: needs arch=amd64', 'x86: chosen, score 0']);
    const dev = placeRun(base([pi, x86], { prefer: { speed: 'fast' } }));
    expect(dev.chosen?.node.name).toBe('x86');
    expect(explainPlacement(dev)).toEqual(['pi: eligible, score 0', 'x86: chosen, score 10 (prefer speed=fast +10)']);
    // Without preferences: ties go by name.
    expect(placeRun(base([x86, pi])).chosen?.node.name).toBe('pi');
  });

  it('filters: status, connection, runtime, disk, run limit, RAM, heat, throttling, resources, account', () => {
    const nodes = [
      node('a-cordoned', { status: 'cordoned' }),
      node('b-offline'),
      node('c-docker-only'),
      node('d-disk', { effective_resources: { totals: { cpus: 4 }, disk: { accepting_runs: false } } as never }),
      node('e-busy'),
      node('f-ram', {}, { ram: { total_mb: 8000, free_mb: 100 } }),
      node('g-hot', {}, { temperature: 85 }),
      node('h-throttled', {}, { throttling: '0x4' }),
      node('i-full'),
      node('j-noacct'),
      node('k-ok'),
    ];
    const run = { mode: 'dev' } as Run;
    const result = placeRun(
      base(nodes, {
        connected: new Set(nodes.filter((n) => n.name !== 'b-offline').map((n) => n.id)),
        runtime: 'host',
        active: (id) => (id === 'id-e-busy' ? [run, run] : []),
        countsTowardLimit: () => true,
        resourceRefusal: (n) => (n.name === 'i-full' ? 'memory: requests 2048 MB > 1024 MB free' : null),
        account: (n) => (n.name === 'j-noacct' ? null : 'acc'),
        provider: 'claude',
      }),
    );
    // Only k-ok offers host... none do: every node lacks the runtime → refused before anything else.
    expect(result.chosen).toBeNull();
    const withHost = nodes.map((n) =>
      n.name === 'c-docker-only' ? n : { ...n, last_heartbeat: { ...n.last_heartbeat, runtimes: ['docker', 'host'] } },
    ) as Node[];
    const r2 = placeRun(
      base(withHost, {
        connected: new Set(withHost.filter((n) => n.name !== 'b-offline').map((n) => n.id)),
        runtime: 'host',
        active: (id) => (id === 'id-e-busy' ? [run, run] : []),
        countsTowardLimit: () => true,
        resourceRefusal: (n) => (n.name === 'i-full' ? 'memory: requests 2048 MB > 1024 MB free' : null),
        account: (n) => (n.name === 'j-noacct' ? null : 'acc'),
        provider: 'claude',
      }),
    );
    expect(r2.chosen).toEqual({ node: withHost[10], account: 'acc' });
    expect(explainPlacement(r2)).toEqual([
      'a-cordoned: cordoned',
      'b-offline: not connected',
      'c-docker-only: no host runtime',
      'd-disk: not accepting runs (disk)',
      'e-busy: at its run limit (capacity.max_runs 2)',
      'f-ram: free RAM 100 MB < 512 MB',
      'g-hot: too hot (85 °C ≥ 80 °C)',
      'h-throttled: throttled (0x4)',
      'i-full: memory: requests 2048 MB > 1024 MB free',
      'j-noacct: no usable claude account',
      'k-ok: chosen, score 0',
    ]);
  });

  it('taints: NoSchedule refuses unless required; PreferNoSchedule lowers the score', () => {
    const gpu = node('gpu', { labels: { gpu: 'yes' }, taints: ['gpu=yes:NoSchedule'] });
    const spare = node('spare', { taints: ['spare:PreferNoSchedule'] });
    const plain = node('plain');
    const any = placeRun(base([gpu, spare, plain]));
    expect(any.chosen?.node.name).toBe('plain');
    expect(explainPlacement(any)).toEqual([
      'gpu: tainted gpu=yes:NoSchedule',
      'spare: eligible, score -5 (PreferNoSchedule taint −5)',
      'plain: chosen, score 0',
    ]);
    expect(placeRun(base([gpu, plain], { require: { gpu: 'yes' } })).chosen?.node.name).toBe('gpu');
    expect(parseTaint('dedicated=ci:NoExecute')).toEqual({ key: 'dedicated', value: 'ci', effect: 'NoExecute' });
    expect(parseTaint('bogus')).toBeNull();
  });

  it('score: load per core, active runs, locality; unknown telemetry does not refuse', () => {
    const busy = node('busy', {}, { load: [4, 4, 4] });
    const idle = node('idle', {}, { load: [0.4, 0, 0] });
    const fresh = node('fresh', { last_heartbeat: null });
    const r = placeRun(
      base([busy, idle, fresh], {
        active: (id) => (id === 'id-idle' ? ([{}] as Run[]) : []),
        recentNodes: new Set(['id-busy']),
      }),
    );
    expect(explainPlacement(r)).toEqual([
      'busy: chosen, score 0 (ran this project recently +5, load 4.00/4 cores −5)',
      'idle: eligible, score -3.5 (1 active run(s) −3, load 0.40/4 cores −0.5)',
      'fresh: eligible, score 0',
    ]);
  });

  it('throttling flags: only "throttled now" and "soft temperature limit" count', () => {
    expect(throttledNow('0x0')).toBe(false);
    expect(throttledNow('0x50005')).toBe(true);
    expect(throttledNow('0x50000')).toBe(false);
    expect(throttledNow('0x8')).toBe(true);
    expect(throttledNow(null)).toBe(false);
  });
});

describe('node work windows (task VM-3)', () => {
  // 2026-11-30 10:00 UTC, a Monday.
  const at = Date.UTC(2026, 10, 30, 10, 0);
  it('work runs go to a node only inside its windows (owner time zone); no windows = any time', () => {
    const office = node('office', { work_windows: ['Mon-Fri 09:00-18:00'] });
    const night = node('night', { work_windows: ['22:00-06:00'] });
    const any = node('z-any');
    const res = placeRun(base([office, night, any], { workWindows: { now: at, timeZone: 'UTC' } }));
    expect(explainPlacement(res)).toEqual([
      'office: chosen, score 0',
      'night: outside its work windows (22:00-06:00)',
      'z-any: eligible, score 0',
    ]);
    // In Tokyo it is 19:00: the office node is closed too.
    const tokyo = placeRun(base([office, night], { workWindows: { now: at, timeZone: 'Asia/Tokyo' } }));
    expect(tokyo.chosen).toBeNull();
    expect(explainPlacement(tokyo)[0]).toBe('office: outside its work windows (Mon-Fri 09:00-18:00)');
    // Without the input (controller and chat sessions) windows are not checked.
    expect(placeRun(base([night])).chosen?.node.name).toBe('night');
  });
});
