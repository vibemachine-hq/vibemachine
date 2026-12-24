// Nodes (task 71): list table/cards, unreachable after 2 min, detail with resources, runs, placement and devices.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Node, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import { GLOBAL_EFFECTIVE_KEY, RUNS_OVERVIEW_KEY } from '../ui/slots.js';
import {
  NODES_KEYS,
  NODE_ACTIONS_OFFERED,
  NODE_DRAIN_OFFERED,
  cordonReasonText,
  NodesPage,
  amount,
  deviceIdentity,
  deviceProjectsText,
  gpuBlocker,
  gpuUsageOf,
  gpuUsageText,
  parseResourceCell,
  resourceCellKey,
  storedResourceValue,
  isThrottled,
  labelsToList,
  listToLabels,
  nodeState,
  resourceRows,
  validateLabel,
  validateTaint,
  validateWindow,
  nodeTab,
  nodeTiles,
  removalEnds,
  removeBlocked,
  nodeRunCounts,
  nodeRunsText,
  memoryCountedText,
  heldCordon,
} from './NodesPage.js';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const node = (over: Partial<Node> = {}): Node =>
  ({
    id: '01N1',
    version: 4,
    name: 'pi5',
    arch: 'arm64',
    status: 'ready',
    labels: { role: 'master', gpu: 'none' },
    taints: ['slow=true:PreferNoSchedule'],
    capacity: { max_runs: 2, min_free_ram_mb: 1024, max_temp_c: 80 },
    work_windows: ['Mon-Fri 09:00-18:00'],
    vibem_version: '0.9.1',
    last_heartbeat: {
      at: iso(5000),
      cpu: 50,
      cpus: 4,
      ram: { total_mb: 8192, free_mb: 4096 },
      temperature: 71,
      throttling: '0x50005',
      disk_usage: {
        measured_at: iso(30_000),
        images_mb: 4096,
        caches_mb: 1024,
        workspaces_mb: 2048,
        total_mb: 7168,
      },
    },
    resources: {},
    effective_resources: {
      totals: { cpus: 4, memory_mb: 8192, disk_gb: 238, pids: null },
      reserve: { cpus: 1, memory_mb: 2048, disk_gb: 20 },
      allocatable: { cpus: 3, memory_mb: 6144, disk_gb: 218, pids: 8192 },
      limits_per_run_max: { cpus: 3, memory_mb: 6144, disk_gb: 218 },
      warnings: ['reserve.cpus (4) is not below the node total (4)'],
      disk: {
        used_mb: 7168,
        budget_mb: 223_232,
        used_pct: 3.2,
        host_free_pct: 61,
        pressure: false,
        below_floor: false,
        accepting_runs: true,
      },
    },
    devices: [
      {
        id: '01D1',
        version: 1,
        node_id: '01N1',
        kind: 'usb',
        match: { vendor: '0403', product: '6001', serial: 'A1' },
        label: 'FTDI serial',
        connected: true,
        expose: true,
        exclusive: false,
        protect: 'none',
        allowed_projects: [],
        all_projects: true,
        lock_run_id: null,
      },
      {
        id: '01D2',
        version: 1,
        node_id: '01N1',
        kind: 'gpu',
        match: { vendor: '10de', product: '2786', path: '0000:01:00.0' },
        label: '',
        name: 'NVIDIA 0x2786 (nvidia)',
        dev_path: '/dev/dri/renderD128',
        connected: true,
        expose: false,
        exclusive: false,
        protect: 'none',
        allowed_projects: [],
        all_projects: false,
        lock_run_id: null,
        gpu: {
          vendor: 'nvidia',
          model: 'NVIDIA GeForce RTX 4060 Ti',
          vram_mb: 16380,
          driver: 'nvidia 550.54.14',
          index: 0,
          unavailable: 'Docker has no nvidia runtime: install nvidia-container-toolkit',
        },
      },
    ],
    runs_resources: {
      active_runs: 1,
      requested: { cpus: 2, memory_mb: 3072, pids: 1024, disk_gb: 10 },
      runs: [
        {
          run_id: '01RUN0000000000000000ABCD',
          project_id: 'P1',
          status: 'running',
          requests: { cpus: 2, memory_mb: 3072, pids: 1024, disk_gb: 10 },
          limits: { cpus: 3, memory_mb: 4096, pids: 2048, disk_gb: 20 },
          usage: { cpu_pct: 120, memory_mb: 1500, disk_mb: 800 },
        },
      ],
    },
    ...over,
  }) as Node;

function render(location: string, fill: (c: QueryClient) => void) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={location}>
        <Routes>
          <Route path="/nodes/*" element={<NodesPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('nodes helpers', () => {
  it('a heartbeat older than 2 min shows as unreachable', () => {
    expect(nodeState(node(), NOW)).toBe('ready');
    expect(nodeState(node({ status: 'cordoned' }), NOW)).toBe('cordoned');
    expect(nodeState(node({ last_heartbeat: { at: iso(3 * 60_000) } }), NOW)).toBe('unreachable');
    expect(nodeState(node({ last_heartbeat: null }), NOW)).toBe('unreachable');
  });

  it('throttling flags', () => {
    expect(isThrottled('0x0')).toBe(false);
    expect(isThrottled(null)).toBe(false);
    expect(isThrottled('0x50005')).toBe(true);
  });

  it('labels round-trip and validation of labels, taints and windows', () => {
    expect(labelsToList({ a: '1', b: 'x' })).toEqual(['a=1', 'b=x']);
    expect(listToLabels(['a=1', 'b=x=y'])).toEqual({ a: '1', b: 'x=y' });
    expect(validateLabel('gpu=nvidia', [])).toBeNull();
    expect(validateLabel('gpu', [])).toMatch(/key=value/);
    expect(validateLabel('gpu=amd', ['gpu=nvidia'])).toMatch(/already exists/);
    expect(validateTaint('gpu=true:NoSchedule', [])).toBeNull();
    expect(validateTaint('dedicated:NoExecute', [])).toBeNull();
    expect(validateTaint('gpu=true', [])).toMatch(/effect/);
    expect(validateWindow('Sat 10:00-14:00', [])).toBeNull();
    expect(validateWindow('weekends', [])).not.toBeNull();
  });

  it('resource rows: totals, allocatable, requested, used and per-run max', () => {
    const [cpu, mem, disk, pids] = resourceRows(node());
    expect(cpu).toMatchObject({ total: 4, allocatable: 3, requested: 2, used: 2, perRunMax: 3 });
    expect(mem).toMatchObject({ total: 8192, allocatable: 6144, requested: 3072, used: 4096 });
    expect(disk).toMatchObject({ total: 238, requested: 10, used: 7 });
    expect(pids).toMatchObject({ allocatable: 8192, requested: 1024, used: null });
    expect(amount('memory', 6144)).toBe('6.0 GB');
    expect(amount('memory', 512)).toBe('512 MB');
    expect(amount('memory', 0)).toBe('0 GB');
    expect(amount('memory', 459571)).toBe('449 GB');
    expect(amount('disk', 218)).toBe('218 GB');
    expect(amount('cpus', 2.25)).toBe('2.3');
    expect(amount('pids', null)).toBe('—');
  });

  it('says how placement counts the run memory (VM-1311)', () => {
    const rr = (memory: NonNullable<Node['runs_resources']>['memory'], active_runs = 4) =>
      ({ runs_resources: { active_runs, requested: {}, runs: [], memory } }) as unknown as Node;
    const used = {
      mode: 'used',
      fallback: null,
      reserved_mb: 12288,
      counted_mb: 2048,
      used_mb: 864,
      measured: 4,
    } as const;
    expect(memoryCountedText(rr({ ...used, headroom_pct: 30 }))).toBe(
      'Placement counts 2048 MB of 12288 MB reserved · used mode: peak 864 MB + 30 %',
    );
    expect(
      memoryCountedText(
        rr({ ...used, mode: 'reserved', fallback: 'OOM kill of run R', counted_mb: 12288, headroom_pct: null }),
      ),
    ).toBe('Placement counts 12288 MB of 12288 MB reserved · reserved mode for now: OOM kill of run R');
    expect(memoryCountedText(rr({ ...used, headroom_pct: 30 }, 0))).toBeNull();
    expect(memoryCountedText(rr(undefined))).toBeNull();
  });
});

describe('NodesPage (task 71)', () => {
  it('lists nodes as a table and phone cards', () => {
    const html = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, [
        node({ role: 'master+node' }),
        node({ id: '01N2', name: 'nuc', last_heartbeat: { at: iso(600_000) } }),
      ]);
    });
    expect(html).toContain('<table');
    // The hardware line under the name (VM-794); the role only as a pill on the master, in the row and on the card, the
    // temperature under CPU (VM-2788).
    expect(html).not.toMatch(/>(Role|Temp)<\/th>/);
    expect(html.match(/title="Role: master\+node"/g)).toHaveLength(2);
    expect(html).toContain('arm64 · 4c · 8.0 GB');
    expect(html).toContain('href="/nodes/01N1"');
    expect(html).toContain('pi5');
    expect(html).toContain('master');
    expect(html).toContain('50%');
    expect(html).toContain('4.0/8.0 GB');
    expect(html).toContain('71°C');
    expect(html).toContain('throttled 0x50005');
    expect(html).toContain('role=master');
    expect(html).toContain('slow=true:PreferNoSchedule');
    expect(html).toContain('0.9.1');
    expect(html).toContain('>unreachable<');
    // The unreachable node's last values are greyed with when they were reported (task 327).
    expect(html).toContain('grayscale');
    expect(html).not.toContain('opacity-45');
    expect(html).toMatch(/last seen|no heartbeat yet/);
  });

  it('cards below a 1100 px window or 900 px of list width, else the table; no labels say nothing (VM-2788)', () => {
    const html = render('/nodes', (c) =>
      c.setQueryData(NODES_KEYS.list, [node({ role: 'node', labels: {}, taints: [] })]),
    );
    expect(html).toMatch(/class="[^"]*max-\[1100px\]:hidden @max-\[900px\]:hidden/);
    expect(html).toMatch(/<ul class="[^"]*md:grid-cols-2 min-\[1100px\]:@min-\[900px\]:hidden/);
    expect(html).not.toContain('no labels');
    expect(html).not.toContain('title="Role:');
  });

  it("a run's test machine node is hidden by default, shown with ?test=1 with a test machine pill (VM-535, VM-667)", () => {
    const fill = (c: QueryClient) =>
      c.setQueryData(NODES_KEYS.list, [
        node(),
        node({
          id: '01N3',
          name: 'tm-abcd1234-1',
          labels: { 'vibem.test-machine': 'abcd1234-1', 'vibem.test-run': '01RUN' },
          taints: ['vibem.test-machine:NoSchedule'],
        }),
      ]);
    const hidden = render('/nodes', fill);
    expect(hidden).not.toContain('tm-abcd1234-1');
    expect(hidden).not.toContain('>test machine<');
    expect(hidden).toContain('Show test machines (1)');
    expect(hidden).toContain('aria-pressed="false"');
    const html = render('/nodes?test=1', (c) => {
      c.setQueryData(NODES_KEYS.list, [
        node(),
        node({
          id: '01N3',
          name: 'tm-abcd1234-1',
          labels: { 'vibem.test-machine': 'abcd1234-1', 'vibem.test-run': '01RUN' },
          taints: ['vibem.test-machine:NoSchedule'],
        }),
      ]);
    });
    // Table and phone card, once each; the plain node has none.
    expect(html.match(/>test machine</g)).toHaveLength(2);
    expect(html).toContain('Test machine abcd1234-1 of run 01RUN');
  });

  it('cluster summary without a ready node shows no 2/0 slot count (task 410)', () => {
    const html = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, [node({ last_heartbeat: { at: iso(600_000) } } as Partial<Node>)]);
      c.setQueryData(RUNS_OVERVIEW_KEY, []);
    });
    expect(html).toContain('no run slots while no node is ready');
    expect(html).not.toContain('run slots in use');
  });

  it('cluster summary counts work runs against work slots, the controller session apart (VM-358)', () => {
    const html = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, [node({ last_heartbeat: { at: iso(1_000) } } as Partial<Node>)]);
      c.setQueryData(GLOBAL_EFFECTIVE_KEY, { cluster: { max_parallel_runs: 8 } });
      c.setQueryData(RUNS_OVERVIEW_KEY, [
        { mode: 'dev', status: 'running' },
        { mode: 'test', status: 'running' },
        { mode: 'controller', status: 'running' },
      ]);
    });
    // max_runs 2: the old count (every active run) read 3/2.
    expect(html).toContain('>2/2</b> run slots in use · 1 session');
  });

  it('empty list explains how to join a node', () => {
    const html = render('/nodes', (c) => c.setQueryData(NODES_KEYS.list, []));
    expect(html).toContain('No node has joined yet');
  });

  it('renders the detail as tabs (VM-221): header facts, Overview, Resources, Runs, Devices, Settings', () => {
    const at = (path: string) =>
      render(path, (c) => {
        c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
        c.setQueryData(NODES_KEYS.detail('01N1'), node());
      });
    const html = at('/nodes/01N1');
    // Cordon/drain buttons appear once the master has the routes; until then nothing (no developer hint, task 349).
    if (NODE_ACTIONS_OFFERED) expect(html).toContain('Cordon');
    // Drain only once the master has it (VM-5).
    expect(html.includes('Drain')).toBe(NODE_DRAIN_OFFERED);
    expect(html).not.toContain('task 96');
    expect(html).not.toContain('Uncordon');
    // Tabs, deep-linkable; Overview is current at /nodes/:id.
    expect(html).toContain('aria-label="Node sections"');
    for (const [path, label] of [
      ['resources', 'Resources'],
      ['runs', 'Runs'],
      ['devices', 'Devices &amp; GPUs'],
      ['settings', 'Settings'],
      ['system', 'System'],
    ]) {
      expect(html).toContain(`href="/nodes/01N1/${path}"`);
      expect(html).toContain(label);
    }
    expect(html).toMatch(/aria-current="page"[^>]*>Overview/);
    // Header facts: the GPU and the runtimes.
    expect(html).toContain('data-testid="node-facts"');
    expect(html).toContain('runtimes');
    // Overview: warnings, tiles, the active run with its link.
    expect(html).toContain('reserve.cpus (4) is not below the node total (4)');
    expect(html).toContain('data-testid="node-tiles"');
    expect(html).toContain('href="/projects/shop/runs/01RUN0000000000000000ABCD"');
    expect(html).toMatch(/cpu(<!-- -->)? (<!-- -->)?120%/);
    expect(html).not.toContain('data-testid="node-settings"');

    const res = at('/nodes/01N1/resources');
    expect(res).toContain('Allocatable');
    expect(res).toContain('6.0 GB');
    expect(res).toContain('Per-run max');
    expect(res).toContain('Workspaces');
    expect(res).toMatch(/aria-current="page"[^>]*>Resources/);

    // Node settings (task VM-134): one section at a time (VM-2787).
    expect(at('/nodes/01N1/settings')).toContain('data-key="reserve.cpus"');
    const settings = at('/nodes/01N1/settings?section=per_run');
    expect(settings).toContain('data-testid="node-settings"');
    expect(settings).toContain('data-key="runs.oom_score_adj"');

    const devices = at('/nodes/01N1/devices');
    expect(devices).toContain('FTDI serial');
    // GPU facts and why runs cannot use it (task VM-189).
    expect(devices).toContain('NVIDIA GeForce RTX 4060 Ti');
    expect(devices).toContain('16 GB VRAM · nvidia 550.54.14 · #0');
    expect(devices).toContain('Docker has no nvidia runtime: install nvidia-container-toolkit');
    expect(devices).toContain('>exposed<');
    expect(devices).toContain('0403:6001:A1');
    expect(devices).toContain('>all projects<');
    // An unknown tab shows the Overview.
    expect(at('/nodes/01N1/nope')).toContain('data-testid="node-tiles"');
  });

  it('Remove node is blocked with the reason on an online node with active runs (VM-610)', () => {
    const n = node({ name: 'audit-live' });
    const busy = { ...n, runs_resources: { ...n.runs_resources!, active_runs: 2, work_runs: 1 } };
    expect(removeBlocked(busy, true)).toBe(
      'audit-live has 1 run and 1 session active: the master refuses to remove an online node with active runs. ' +
        'Drain it (it takes no new runs and is cordoned once they end) or stop them, then remove it.',
    );
    // No Drain on the page: never points at an action it lacks.
    expect(removeBlocked(busy, false)).toMatch(/Cordon it and let them finish, or drain it with vibem node drain/);
    expect(removeBlocked({ ...busy, status: 'draining' }, true)).toMatch(/It is draining: remove it once/);
    // Idle or offline: removing goes through.
    expect(removeBlocked({ ...n, runs_resources: { ...n.runs_resources!, active_runs: 0, work_runs: 0 } })).toBeNull();
    const offline = { ...busy, last_heartbeat: { ...busy.last_heartbeat!, at: '2020-01-01T00:00:00.000Z' } };
    expect(removeBlocked(offline as typeof busy)).toBeNull();
  });

  it('Remove node names the runs that end with an unreachable node (VM-2887)', () => {
    const run = (mode: string, status: string, takeover = false) => ({ mode, status, takeover }) as Run;
    expect(removalEnds([])).toBeNull();
    // Sleeping sessions wake elsewhere, ended runs are history.
    expect(
      removalEnds([run('controller', 'idle'), run('chat', 'idle'), run('dev', 'idle', true), run('dev', 'succeeded')]),
    ).toBeNull();
    expect(removalEnds([run('dev', 'running')])).toBe(
      '1 run on it ends as lost; its unfinished tasks go back to ready.',
    );
    expect(
      removalEnds([run('dev', 'running'), run('test', 'starting'), run('dev', 'idle'), run('controller', 'running')]),
    ).toBe(
      '3 runs on it (1 waiting for a usage limit) end as lost; their unfinished tasks go back to ready. ' +
        '1 active session (controller or chat) ends too; the next message starts a fresh one.',
    );
  });

  it('the Remove node dialog shows them (VM-2887)', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const n = node({ status: 'unreachable' });
    qc.setQueryData(NODES_KEYS.detail(n.id), n);
    qc.setQueryData(['runs', 'node-removal', n.id], [{ mode: 'dev', status: 'running' }]);
    const html = renderToString(
      <QueryClientProvider client={qc}>
        <StaticRouter location={`/nodes/${n.id}?remove=1`}>
          <Routes>
            <Route path="/nodes/*" element={<NodesPage />} />
          </Routes>
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('1 run on it ends as lost; its unfinished tasks go back to ready.');
  });

  it('nodeTab and the Overview tiles (VM-221)', () => {
    expect(nodeTab(undefined)).toBe('overview');
    expect(nodeTab('settings')).toBe('settings');
    expect(nodeTab('terminals')).toBe('overview');
    const n = node();
    const tiles = nodeTiles(n, [{ status: 'ok' }, { status: 'warn' }]);
    expect(tiles.map((t) => t.label)).toEqual(['Health', 'Load', 'Runs', 'Updates']);
    expect(tiles[0]).toMatchObject({ value: 'warnings', tone: 'yellow' });
    expect(nodeTiles(n, null)[0]).toMatchObject({ value: '–', sub: 'no self-test yet' });
    const stale = { ...n, last_heartbeat: { ...n.last_heartbeat, at: new Date(Date.now() - 600_000).toISOString() } };
    expect(nodeTiles(stale as typeof n, [])[0]).toMatchObject({ value: 'unreachable', tone: 'red' });
    // A node with an error problem is never a green Health tile, even after an ok self-test (VM-605).
    const docker = {
      code: 'docker_unavailable',
      severity: 'error',
      title: 'Docker unavailable',
      message: 'm',
      since: null,
      fix: null,
    } as const;
    expect(nodeTiles({ ...n, problems: [docker] }, [{ status: 'ok' }])[0]).toMatchObject({
      value: 'failing',
      sub: 'Docker unavailable',
      tone: 'red',
    });
    expect(nodeTiles({ ...n, problems: [docker] }, null)[0]).toMatchObject({ value: 'failing', tone: 'red' });
    expect(nodeTiles({ ...n, problems: [docker] }, [{ status: 'fail' }])[0]).toMatchObject({
      value: 'failing',
      sub: '1 check · 1 failing',
    });
    const cordoned = { ...docker, code: 'cordoned', severity: 'warning', title: 'Cordoned' } as const;
    expect(nodeTiles({ ...n, problems: [cordoned] }, [{ status: 'ok' }])[0]).toMatchObject({
      value: 'warnings',
      sub: 'Cordoned',
      tone: 'yellow',
    });
    // A failed update check is not "0 · checked" (VM-607).
    const failed = {
      ...n,
      last_heartbeat: {
        ...n.last_heartbeat,
        system: {
          updates: {
            checked_at: new Date(Date.now() - 120_000).toISOString(),
            manager: null,
            source: 'unavailable',
            count: 0,
            security: 0,
            packages: [],
            reboot_required: null,
            error: 'the check failed: no host access',
          },
        },
      },
    } as unknown as typeof n;
    expect(nodeTiles(failed, [])[3]).toEqual({
      label: 'Updates',
      value: '–',
      sub: 'check failed 2 min ago',
      title: 'Not checked: the check failed: no host access',
      tone: 'yellow',
    });
    // Sessions do not take a run slot (VM-490): 1 work run + 3 sessions on a node with max_runs 2.
    const mixed = { ...n, runs_resources: { ...n.runs_resources!, active_runs: 4, work_runs: 1 } };
    expect(nodeRunCounts(mixed)).toEqual({ work: 1, sessions: 3 });
    expect(nodeRunsText(mixed)).toBe('1 · 3 sessions');
    expect(nodeRunsText(mixed, true)).toBe('1 run · 3 sessions');
    expect(nodeTiles(mixed, [])[2]).toMatchObject({ value: '1 / 2', sub: '1 active run · 3 sessions', tone: null });
    const full = { ...mixed, runs_resources: { ...mixed.runs_resources, work_runs: 2 } };
    expect(nodeTiles(full, [])[2]).toMatchObject({
      value: '2 / 2',
      sub: 'full: the next run goes elsewhere · 2 sessions',
    });
    // An older master without work_runs: every run counts.
    const old = { ...n, runs_resources: { ...n.runs_resources!, active_runs: 3, work_runs: undefined } };
    expect(nodeRunCounts(old)).toEqual({ work: 3, sessions: 0 });
  });

  it('an unreachable node shows the banner on every tab', () => {
    const stale = node();
    const html = render('/nodes/01N1/settings', (c) =>
      c.setQueryData(NODES_KEYS.detail('01N1'), {
        ...stale,
        last_heartbeat: { ...stale.last_heartbeat, at: new Date(Date.now() - 600_000).toISOString() },
      }),
    );
    expect(html).toContain('Unreachable — last heartbeat');
    expect(html).toContain('Values below are the last known ones');
  });

  describe('an unreachable node (VM-2786)', () => {
    const offline = (over: Partial<Node> = {}) => {
      const n = node(over);
      return {
        ...n,
        status: 'unreachable',
        last_heartbeat: { ...n.last_heartbeat, at: new Date(Date.now() - 600_000).toISOString() },
      } as Node;
    };
    const lost = { code: 'unreachable', severity: 'error', title: 'Offline — no heartbeat', message: 'm' };
    const page = (n: Node) => render('/nodes/01N1', (c) => c.setQueryData(NODES_KEYS.detail('01N1'), n));

    it('a cordon held until it is back shows its pill and Uncordon', () => {
      const held = page(offline({ cordon_reason: 'owner' }));
      expect(held).toMatch(/>unreachable<[^]*>cordoned</);
      expect(held).toContain('>Uncordon<');
      expect(held).toContain('Cordoned: it takes no new runs when it is back either.');
      const free = page(offline({ cordon_reason: null }));
      expect(free).not.toContain('>cordoned<');
      expect(free).toContain('>Cordon<');
      // Online the state pill says it already.
      expect(heldCordon(node({ status: 'cordoned', cordon_reason: 'owner' }))).toBe(false);
    });

    it('the lost connection alone is only in the banner; another problem brings the card back', () => {
      const alone = page(offline({ problems: [lost] as Node['problems'] }));
      expect(alone).toContain('Check that the machine is on');
      expect(alone).not.toContain('aria-label="Problems"');
      const more = { code: 'disk_low', severity: 'warning', title: 'Disk almost full', message: 'm' };
      expect(page(offline({ problems: [lost, more] as Node['problems'] }))).toContain('aria-label="Problems"');
    });
  });

  it('header: Drain… and a ⋮ menu, no Remove button; no Tools card, Placement only when set (VM-2786)', () => {
    const page = (n: Node) => render('/nodes/01N1', (c) => c.setQueryData(NODES_KEYS.detail('01N1'), n));
    const bare = page(node({ labels: {}, taints: [], work_windows: [] }));
    expect(bare).toContain('>Drain…<');
    expect(bare).toMatch(
      /aria-label="More for [^"]*: rename, set status, delete logins, remove" [^>]*aria-haspopup="menu"/,
    );
    expect(bare).not.toContain('Remove node…');
    expect(bare).not.toContain('Tool versions, Nix profiles');
    expect(bare).not.toContain('>Placement<');
    const set = page(node({ labels: { gpu: 'yes' }, taints: [], work_windows: [] }));
    expect(set).toContain('>Placement<');
    expect(set).not.toContain('>taints<');
  });

  it('shows a device path once (task 522)', () => {
    expect(deviceIdentity({ match: { path: '/dev/kvm' }, dev_path: '/dev/kvm' })).toBe('');
    expect(deviceIdentity({ match: { vendor: '0403', product: '6001', path: '1-2' }, dev_path: '/dev/ttyUSB0' })).toBe(
      '0403:6001 @1-2',
    );
    expect(deviceIdentity({ match: { vendor: '0403', product: '6001', serial: 'A1' } })).toBe('0403:6001:A1');
  });

  it('shows a GPU’s live use from the last heartbeat, matched by PCI address (task VM-191)', () => {
    const use = {
      pci: '0000:01:00.0',
      vendor: 'nvidia' as const,
      index: 0,
      utilization_pct: 64.4,
      vram_used_mb: 6144,
      vram_total_mb: 8192,
    };
    const n = { last_heartbeat: { gpu_usage: [use] } } as unknown as Node;
    expect(gpuUsageOf(n, { match: { vendor: '10de', path: '0000:01:00.0' } })).toBe(use);
    expect(gpuUsageOf(n, { match: { vendor: '10de', path: '0000:02:00.0' } })).toBeUndefined();
    expect(gpuUsageOf({ last_heartbeat: null } as Node, { match: { path: '0000:01:00.0' } })).toBeUndefined();
    expect(gpuUsageText(use)).toBe('in use 64% · 6.0 GB / 8.0 GB VRAM');
    expect(gpuUsageText({ ...use, utilization_pct: null, vram_total_mb: null, vram_used_mb: 512 })).toBe(
      'in use 512 MB VRAM used',
    );
    expect(gpuUsageText({ ...use, utilization_pct: null, vram_used_mb: null })).toBeNull();
    expect(gpuUsageText(undefined)).toBeNull();
  });

  it('says which projects may use a device (task 521)', () => {
    expect(deviceProjectsText({ all_projects: true, allowed_projects: [] })).toBe('all projects');
    expect(deviceProjectsText({ all_projects: false, allowed_projects: [] })).toBe('no project yet');
    expect(deviceProjectsText({ all_projects: false, allowed_projects: ['P1'] })).toBe('1 project');
    expect(deviceProjectsText({ all_projects: false, allowed_projects: ['P1', 'P2'] })).toBe('2 projects');
  });

  it('the list shows the main problem; the overview lists every problem with its fix (VM-469)', () => {
    const problems = [
      {
        code: 'protocol_mismatch',
        severity: 'error',
        title: 'Protocol mismatch — update needed',
        message: 'deck runs VibeMachine 0.3.9 …',
        since: '2026-12-02T09:00:00.000Z',
        fix: { action: 'uncordon', label: 'Uncordon' },
      },
      {
        code: 'node_image_outdated',
        severity: 'info',
        title: 'Update available',
        message: '0.4.1',
        since: null,
        fix: null,
      },
    ] as Node['problems'];
    const list = render('/nodes', (c) =>
      c.setQueryData(NODES_KEYS.list, [node({ status: 'cordoned', cordon_reason: 'protocol_mismatch', problems })]),
    );
    expect(list).toContain('Protocol mismatch — update needed');
    expect(list).toContain('+1 more');
    const detail = render('/nodes/01N1', (c) =>
      c.setQueryData(NODES_KEYS.detail('01N1'), node({ status: 'cordoned', problems })),
    );
    expect(detail).toContain('aria-label="Problems"');
    expect(detail).toContain('Update available');
    expect(detail).toContain('deck runs VibeMachine 0.3.9');
    const healthy = render('/nodes/01N1', (c) => c.setQueryData(NODES_KEYS.detail('01N1'), node({ problems: [] })));
    expect(healthy).not.toContain('aria-label="Problems"');
  });

  it('a nearly full disk leads to Free disk space; a node that is not connected says why it cannot (VM-2822)', () => {
    const problems = [
      { code: 'disk_low', severity: 'warning', title: 'Disk almost full', message: '', since: null, fix: null },
    ] as Node['problems'];
    const href = 'href="/nodes/01N1/resources?free=disk"';
    const list = (over: Partial<Node>) =>
      render('/nodes', (c) => c.setQueryData(NODES_KEYS.list, [node({ problems, ...over })]));
    expect(list({})).toContain(href);
    expect(list({ status: 'unreachable' })).not.toContain(href);
    expect(list({ problems: [] })).not.toContain(href);
    const disk = (over: Partial<Node>) =>
      render('/nodes/01N1/resources', (c) => c.setQueryData(NODES_KEYS.detail('01N1'), node(over)));
    expect(disk({})).toMatch(/<button(?![^>]*disabled=)[^>]*>Free disk space…/);
    const offline = disk({ status: 'unreachable' });
    expect(offline).toMatch(/<button[^>]*disabled=[^>]*>Free disk space…/);
    expect(offline).toContain('pi5 is not connected');
  });

  it('a cordoned node offers Uncordon and says why it is cordoned (VM-450)', () => {
    expect(NODE_ACTIONS_OFFERED).toBe(true);
    const html = render('/nodes/01N1', (c) =>
      c.setQueryData(NODES_KEYS.detail('01N1'), node({ status: 'cordoned', cordon_reason: 'protocol_mismatch' })),
    );
    expect(html).toContain('Uncordon');
    expect(html).toContain('Its protocol does not match this master');
    expect(cordonReasonText('owner')).toBe('Cordoned by the owner: it stays cordoned until uncordoned.');
    expect(cordonReasonText(null)).toBeNull();
  });

  it('maps Resources cells to node settings and parses them (VM-19)', () => {
    expect(resourceCellKey('allocatable', 'memory')).toBe('allocatable.memory_mb');
    expect(resourceCellKey('reserve', 'disk')).toBe('reserve.disk_gb');
    expect(resourceCellKey('per_run_max', 'cpus')).toBe('per_run_max.cpus');
    expect(resourceCellKey('allocatable', 'pids')).toBe('allocatable.pids');
    expect(resourceCellKey('reserve', 'pids')).toBeNull();
    expect(resourceCellKey('per_run_max', 'pids')).toBeNull();
    expect(storedResourceValue({ allocatable: { cpus: 3 } }, 'allocatable.cpus')).toBe(3);
    expect(storedResourceValue({ limits_per_run_max: { memory_mb: 4096 } }, 'per_run_max.memory_mb')).toBe(4096);
    expect(storedResourceValue({}, 'reserve.cpus')).toBeUndefined();
    expect(parseResourceCell('allocatable.cpus', ' 2.5 ')).toEqual({ value: 2.5 });
    expect(parseResourceCell('allocatable.cpus', '')).toEqual({ value: null });
    expect(parseResourceCell('allocatable.cpus', 'abc')).toEqual({ error: 'abc is not a number' });
    expect(parseResourceCell('allocatable.memory_mb', '12')).toHaveProperty('error');
    expect(parseResourceCell('reserve.memory_mb', '1.5')).toHaveProperty('error');
  });

  it('renders editable resource cells and the GPU table with schedulability (VM-19)', () => {
    const n = node({ resources: { allocatable: { cpus: 3 } } });
    const html = render('/nodes/01N1/resources', (c) => c.setQueryData(NODES_KEYS.detail('01N1'), n));
    expect(html).toContain('aria-label="CPU allocatable (CPU)"');
    expect(html).toContain('aria-label="Memory per-run max (MB)"');
    expect(html).toContain('aria-label="PIDs allocatable"');
    expect(html).not.toContain('aria-label="PIDs reserve');
    expect(html).toMatch(/id="res-allocatable.cpus"[^>]*value="3"/);
    // GPU table: not exposed, an expose switch, share and the VRAM note.
    expect(html).toContain('aria-label="GPUs"');
    expect(html).toContain('0/1 schedulable');
    expect(html).toContain('aria-label="Expose NVIDIA GeForce RTX 4060 Ti"');
    expect(html).toContain('aria-label="NVIDIA GeForce RTX 4060 Ti share"');
    expect(html).toContain('data-testid="vram-note"');
    const gpu = n.devices.find((d) => d.kind === 'gpu')!;
    expect(gpuBlocker(gpu, true)).toBe('not exposed');
    const usable = { ...gpu, expose: true, all_projects: true, gpu: { ...gpu.gpu!, unavailable: null } };
    expect(gpuBlocker(usable, true)).toBeNull();
    expect(gpuBlocker(usable, false)).toBe('GPUs off in node settings');
    expect(gpuBlocker({ ...usable, all_projects: false }, true)).toBe('no project allowed');
    expect(gpuBlocker({ ...usable, connected: false }, true)).toBe('not plugged in');
    expect(gpuBlocker({ ...usable, gpu: gpu.gpu }, true)).toBe('unusable here');
  });
});

/** The query's last refetch failed: TanStack keeps `data` and sets the error. */
function failRefresh(c: QueryClient, key: readonly unknown[], error: Error = new Error('master away')) {
  c.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error });
}

describe('a failed background refresh (VM-2568)', () => {
  it('the list stays, with a line that says it could not refresh', () => {
    const html = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, [node()]);
      failRefresh(c, NODES_KEYS.list);
    });
    expect(html).toContain('Could not refresh the nodes: ');
    expect(html).toContain('Cluster summary');
    expect(html).toContain('Add node');
  });

  it('the node page stays, with its settings', () => {
    const html = render('/nodes/01N1/settings', (c) => {
      c.setQueryData(NODES_KEYS.detail('01N1'), node());
      failRefresh(c, NODES_KEYS.detail('01N1'));
    });
    expect(html).toContain('Could not refresh this node: ');
    expect(html).toContain('data-key="reserve.cpus"');
    expect(html).not.toContain('Node not loaded');
  });

  it('a node opened from the list stays when its own first request fails', () => {
    const html = render('/nodes/01N1/settings', (c) => {
      c.setDefaultOptions({ queries: { retryOnMount: false } });
      c.setQueryData(NODES_KEYS.list, [node()]);
      c.getQueryCache().build(c, { queryKey: NODES_KEYS.detail('01N1') });
      failRefresh(c, NODES_KEYS.detail('01N1'));
    });
    expect(html).toContain('Could not refresh this node: ');
    expect(html).toContain('data-key="reserve.cpus"');
  });

  it('without any data the error is the page; a removed node (404) is not kept', () => {
    const failed = render('/nodes/01N1', (c) => {
      c.setDefaultOptions({ queries: { retryOnMount: false } });
      c.getQueryCache().build(c, { queryKey: NODES_KEYS.detail('01N1') });
      failRefresh(c, NODES_KEYS.detail('01N1'));
    });
    expect(failed).toContain('Node not loaded');
    const gone = render('/nodes/01N1', (c) => {
      c.setQueryData(NODES_KEYS.detail('01N1'), node());
      failRefresh(c, NODES_KEYS.detail('01N1'), new ApiError(404, 'not_found', 'gone'));
    });
    expect(gone).toContain('Node not found');
    expect(gone).not.toContain('Could not refresh');
  });
});
