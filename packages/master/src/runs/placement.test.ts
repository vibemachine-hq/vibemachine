// Placement engine (SPEC §8, task 91): filters with a reason per node, scoring, explanation.
import type { Node, Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { explainPlacement, nodeLabels, parseTaint, placeRun, throttledNow, type PlacementInput } from './placement.js';

function node(name: string, extra: Partial<Node> = {}, hb: Record<string, unknown> = {}): Node {
  return {
    id: `id-${name}`,
    version: 1,
    name,
    arch: 'arm64',
    status: 'ready',
    labels: {},
    taints: [],
    capacity: { max_runs: 2, min_free_ram_mb: 512, max_temp_c: 80 },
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
  it('a node without Docker takes host runs only (VM-2705); one whose Docker is just down is judged as before', () => {
    const mac = node('mac', {}, { docker_ok: false, runtimes: ['docker', 'host'] });
    const r = placeRun(base([mac]));
    expect(r.chosen).toBeNull();
    expect(explainPlacement(r)).toEqual(['mac: has no Docker (it takes host runtime runs only)']);
    expect(placeRun(base([mac], { runtime: 'host' })).chosen?.node.name).toBe('mac');
    const down = node(
      'pi',
      {},
      { docker_ok: false, docker_last_ok_at: '2026-12-02T12:00:00.000Z', runtimes: ['docker', 'host'] },
    );
    expect(placeRun(base([down])).chosen?.node.name).toBe('pi');
  });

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

  it('a Mac node (VM-2167): os and xcode labels come from its system facts; owner labels win', () => {
    const system = (platform: string, xcode?: string) => ({
      system: {
        os: { name: null, kernel: '24.2.0', arch: 'arm64', platform },
        ...(xcode
          ? { macos: { version: '15.2', xcode, xcode_build: null, xcrun: true, sdks: [], simulators: 3 } }
          : {}),
      },
    });
    const pi = node('pi', {}, system('linux'));
    const mac = node('mac', {}, system('darwin', '16.2'));
    const old = node('old');
    const r = placeRun(base([pi, mac, old], { require: { os: 'darwin', xcode: '16.2' } }));
    expect(r.chosen?.node.name).toBe('mac');
    expect(explainPlacement(r)).toEqual([
      'pi: labels: needs os=darwin, xcode=16.2',
      'mac: chosen, score 0',
      'old: labels: needs os=darwin, xcode=16.2',
    ]);
    const owner = node('mac2', { labels: { os: 'macos' } }, system('darwin'));
    expect(placeRun(base([owner], { require: { os: 'macos' } })).chosen?.node.name).toBe('mac2');
  });

  it('overload (VM-1042): load over cores × max_load_per_core and a stale heartbeat refuse; 0 turns the load check off', () => {
    const now = Date.parse('2026-12-06T18:33:00Z');
    const at = (sAgo: number) => new Date(now - sAgo * 1000).toISOString();
    const nodes = [
      node('a-loaded', {}, { cpus: 8, load: [70.4, 60, 40], ram: { total_mb: 14834, free_mb: 1100 }, at: at(5) }),
      node('b-busy-ok', {}, { cpus: 8, load: [11.9, 9, 8], at: at(5) }),
      node('c-starved', {}, { at: at(95) }),
      node('d-off', { settings: { max_load_per_core: 0 } } as Partial<Node>, {
        cpus: 4,
        load: [40, 40, 40],
        at: at(1),
      }),
      node('e-strict', { settings: { max_load_per_core: 0.5 } } as Partial<Node>, {
        cpus: 4,
        load: [2.5, 1, 1],
        at: at(1),
      }),
    ];
    const r = placeRun(base(nodes, { now }));
    const refused = Object.fromEntries(r.candidates.map((c) => [c.node.name, c.refused]));
    expect(refused).toEqual({
      'a-loaded': 'overloaded: load 70.4/12, 1100 MB free (max_load_per_core 1.5 × 8 cores)',
      'b-busy-ok': null,
      'c-starved': 'no heartbeat for 95 s (overloaded?)',
      'd-off': null,
      'e-strict': 'overloaded: load 2.5/2, 4000 MB free (max_load_per_core 0.5 × 4 cores)',
    });
    // Without `now` the heartbeat age is not checked (callers that do not pass it).
    expect(placeRun(base([nodes[2]!])).chosen?.node.name).toBe('c-starved');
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

  it("a run's test machine node (task VM-535) takes no runs, even one that requires its label", () => {
    const tm = node('tm-x', {
      labels: { 'vibem.test-machine': 'abcd1234-1', 'vibem.test-run': 'r' },
      taints: ['vibem.test-machine:NoSchedule'],
    });
    const res = placeRun(base([tm], { require: { 'vibem.test-machine': 'abcd1234-1' } }));
    expect(res.chosen).toBeNull();
    expect(explainPlacement(res)).toEqual(["tm-x: a run's test machine (taint vibem.test-machine)"]);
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

describe('node settings in placement (task VM-134)', () => {
  const run = (mode: Run['mode']) => ({ mode }) as Run;
  it('allowed runtimes and modes refuse with the setting name; per-mode limits count active runs of the mode', () => {
    const pi = node('pi', { settings: { 'runtime.allowed_modes': ['dev', 'chat'], 'max_runs_per_mode.dev': 1 } });
    expect(explainPlacement(placeRun(base([pi], { mode: 'test' })))).toEqual([
      'pi: test runs not allowed (node setting runtime.allowed_modes)',
    ]);
    expect(placeRun(base([pi], { mode: 'dev' })).chosen?.node.name).toBe('pi');
    const busy = placeRun(base([pi], { mode: 'dev', active: () => [run('dev')] }));
    expect(explainPlacement(busy)).toEqual(['pi: at its dev run limit (max_runs_per_mode.dev 1)']);
    // A chat beside the dev run is not counted against the dev limit.
    expect(placeRun(base([pi], { mode: 'chat', active: () => [run('dev')] })).chosen?.node.name).toBe('pi');
    const dockerOnly = node(
      'd',
      { settings: { 'runtime.allowed_runtimes': ['docker'] } },
      { runtimes: ['docker', 'host'] },
    );
    expect(explainPlacement(placeRun(base([dockerOnly], { runtime: 'host' })))).toEqual([
      'd: runtime host not allowed (node setting runtime.allowed_runtimes)',
    ]);
    // Host runs cannot keep a narrower network ceiling.
    const narrow = node(
      'n',
      { settings: { 'runtime.network_ceiling': 'allowlist' } },
      { runtimes: ['docker', 'host'] },
    );
    expect(explainPlacement(placeRun(base([narrow], { runtime: 'host' })))).toEqual([
      'n: host runs cannot keep its network ceiling allowlist',
    ]);
  });

  it('thermal policy off ignores heat and throttling; preferred projects score +8', () => {
    const hot = node('hot', { settings: { thermal_policy: 'off' } }, { temperature: 90, throttling: '0x4' });
    expect(placeRun(base([hot])).chosen?.node.name).toBe('hot');
    const refuse = node('r', { settings: { thermal_policy: 'refuse' } }, { temperature: 90 });
    expect(explainPlacement(placeRun(base([refuse])))).toEqual(['r: too hot (90 °C ≥ 80 °C)']);
    const a = node('a');
    const b = node('b', { settings: { preferred_projects: ['shop'] } });
    const placed = placeRun(base([a, b], { projectSlug: 'shop' }));
    expect(placed.chosen?.node.name).toBe('b');
    expect(explainPlacement(placed)).toContain('b: chosen, score 8 (preferred project +8)');
    expect(placeRun(base([a, b], { projectSlug: 'other' })).chosen?.node.name).toBe('a');
  });
});

describe('full machine access (task VM-36)', () => {
  it('a full-access run only goes to a node with runtime.allow_full_access; other runs ignore the setting', () => {
    const pi = node('pi');
    const box = node('box', { settings: { 'runtime.allow_full_access': true } } as never);
    const full = placeRun(base([pi, box], { fullAccess: true }));
    expect(full.chosen?.node.name).toBe('box');
    expect(explainPlacement(full)).toContain(
      'pi: full machine access not allowed (node setting runtime.allow_full_access)',
    );
    expect(placeRun(base([pi], { fullAccess: true })).chosen).toBeNull();
    expect(placeRun(base([pi, box])).chosen?.node.name).toBe('box');
    expect(placeRun(base([pi])).chosen?.node.name).toBe('pi');
  });
});

describe('nodeLabels with partial system facts (VM-2171)', () => {
  const base = { labels: {}, arch: 'arm64', name: 'n1' };
  it('tolerates a heartbeat whose system facts lack os or macos', () => {
    const hb = (system: unknown) => ({ ...base, last_heartbeat: { system } as unknown as Node['last_heartbeat'] });
    expect(nodeLabels(hb({ swap: null }))).toEqual({ arch: 'arm64', name: 'n1' });
    expect(nodeLabels(hb(null))).toEqual({ arch: 'arm64', name: 'n1' });
    expect(nodeLabels(hb({ os: null, macos: null }))).toEqual({ arch: 'arm64', name: 'n1' });
    expect(nodeLabels(hb({ os: { platform: 'darwin' }, macos: { xcode: '16.2' } }))).toEqual({
      arch: 'arm64',
      name: 'n1',
      os: 'darwin',
      xcode: '16.2',
    });
  });
});
