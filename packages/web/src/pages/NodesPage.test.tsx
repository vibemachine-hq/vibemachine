// Nodes (task 71): list table/cards, unreachable after 2 min, detail with resources, runs, placement and devices.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import {
  NODES_KEYS,
  NODE_ACTIONS_OFFERED,
  NodesPage,
  amount,
  deviceIdentity,
  deviceProjectsText,
  isThrottled,
  labelsToList,
  listToLabels,
  nodeState,
  resourceRows,
  validateLabel,
  validateTaint,
  validateWindow,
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
    capacity: { max_runs: 2, min_free_ram_mb: 1024, max_temp_c: 80, cpu_limit: 3, mem_limit_mb: 6144 },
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
});

describe('NodesPage (task 71)', () => {
  it('lists nodes as a table and phone cards', () => {
    const html = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, [
        node(),
        node({ id: '01N2', name: 'nuc', last_heartbeat: { at: iso(600_000) } }),
      ]);
    });
    expect(html).toContain('<table');
    expect(html).toContain('href="/nodes/01N1"');
    expect(html).toContain('pi5');
    expect(html).toContain('master');
    expect(html).toContain('50%');
    expect(html).toContain('4.0/8 GB');
    expect(html).toContain('71°C');
    expect(html).toContain('throttled 0x50005');
    expect(html).toContain('role=master');
    expect(html).toContain('slow=true:PreferNoSchedule');
    expect(html).toContain('0.9.1');
    expect(html).toContain('>unreachable<');
    // The unreachable node's last values are greyed with when they were reported (task 327).
    expect(html).toContain('opacity-45 grayscale');
    expect(html).toMatch(/last seen|no heartbeat yet/);
    expect(html).toContain('md:hidden');
  });

  it('cluster summary without a ready node shows no 2/0 slot count (task 410)', () => {
    const html = render('/nodes', (c) =>
      c.setQueryData(NODES_KEYS.list, [node({ last_heartbeat: { at: iso(600_000) } } as Partial<Node>)]),
    );
    expect(html).toContain('no run slots while no node is ready');
    expect(html).not.toContain('run slots in use');
  });

  it('empty list explains how to join a node', () => {
    const html = render('/nodes', (c) => c.setQueryData(NODES_KEYS.list, []));
    expect(html).toContain('No node has joined yet');
  });

  it('renders the detail: actions, resources, runs, placement, disk and devices', () => {
    const html = render('/nodes/01N1', (c) => {
      c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
      c.setQueryData(NODES_KEYS.detail('01N1'), node());
    });
    // Cordon/drain buttons appear once the master has the routes; until then nothing (no developer hint, task 349).
    if (NODE_ACTIONS_OFFERED) {
      expect(html).toContain('Cordon');
      expect(html).toContain('Drain');
    }
    expect(html).not.toContain('task 96');
    expect(html).not.toContain('Uncordon');
    expect(html).toContain('reserve.cpus (4) is not below the node total (4)');
    expect(html).toContain('Allocatable');
    expect(html).toContain('6.0 GB');
    expect(html).toContain('Per-run max');
    expect(html).toContain('href="/projects/shop/runs/01RUN0000000000000000ABCD"');
    expect(html).toMatch(/cpu(<!-- -->)? (<!-- -->)?120%/);
    // Node settings (task VM-134): the Resources group first; labels and windows are in Scheduling.
    expect(html).toContain('data-testid="node-settings"');
    expect(html).toContain('Max runs');
    expect(html).toContain('runs.oom_score_adj');
    expect(html).toContain('Workspaces');
    expect(html).toContain('FTDI serial');
    // GPU facts and why runs cannot use it (task VM-189).
    expect(html).toContain('NVIDIA GeForce RTX 4060 Ti');
    expect(html).toContain('16 GB VRAM · nvidia 550.54.14 · #0');
    expect(html).toContain('Docker has no nvidia runtime: install nvidia-container-toolkit');
    expect(html).toContain('>exposed<');
    expect(html).toContain('0403:6001:A1');
    expect(html).toContain('>all projects<');
  });

  it('shows a device path once (task 522)', () => {
    expect(deviceIdentity({ match: { path: '/dev/kvm' }, dev_path: '/dev/kvm' })).toBe('');
    expect(deviceIdentity({ match: { vendor: '0403', product: '6001', path: '1-2' }, dev_path: '/dev/ttyUSB0' })).toBe(
      '0403:6001 @1-2',
    );
    expect(deviceIdentity({ match: { vendor: '0403', product: '6001', serial: 'A1' } })).toBe('0403:6001:A1');
  });

  it('says which projects may use a device (task 521)', () => {
    expect(deviceProjectsText({ all_projects: true, allowed_projects: [] })).toBe('all projects');
    expect(deviceProjectsText({ all_projects: false, allowed_projects: [] })).toBe('no project yet');
    expect(deviceProjectsText({ all_projects: false, allowed_projects: ['P1'] })).toBe('1 project');
    expect(deviceProjectsText({ all_projects: false, allowed_projects: ['P1', 'P2'] })).toBe('2 projects');
  });

  it.runIf(NODE_ACTIONS_OFFERED)('a cordoned node offers Uncordon', () => {
    const html = render('/nodes/01N1', (c) => c.setQueryData(NODES_KEYS.detail('01N1'), node({ status: 'cordoned' })));
    expect(html).toContain('Uncordon');
  });
});
