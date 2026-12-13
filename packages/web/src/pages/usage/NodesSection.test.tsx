// Usage page node section (task VM-1011): per node CPU, memory used vs reserved, disk and run count charts over the
// range, and the runs active in a hovered bucket — rendered from a fixture report.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NodeUsageReport, NodeUsageRun, NodeUsageSample } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { activeRuns, linePaths, mb, nodeUsageKey, NodesSection, RunsPanel, slotsOf } from './NodesSection.js';

const STEP = 900;
const T0 = Date.parse('2026-11-25T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const sample = (i: number, over: Partial<NodeUsageSample> = {}): NodeUsageSample => ({
  at: iso(T0 + i * STEP * 1000),
  cpu_pct: 40,
  cpu_max_pct: 80,
  memory_used_mb: 3000,
  memory_max_mb: 3500,
  memory_total_mb: 8000,
  reserved_mb: 6000,
  reserved_max_mb: 6144,
  disk_used_mb: 50_000,
  disk_total_mb: 100_000,
  runs: 2,
  runs_max: 2,
  ...over,
});
const run = (over: Partial<NodeUsageRun>): NodeUsageRun => ({
  id: '01JRUN0000000000000000000A',
  node_id: '01JNODE000000000000000000A',
  project_id: '01JPROJ000000000000000000A',
  mode: 'dev',
  status: 'succeeded',
  task_key: 'VM-1',
  task_count: 1,
  started_at: iso(T0),
  ended_at: iso(T0 + 600_000),
  memory_mb: 3072,
  ...over,
});

function render(report: NodeUsageReport | undefined) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (report) qc.setQueryData(nodeUsageKey({ range: '24h' }), report);
  return renderToString(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <NodesSection query={{ range: '24h' }} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const report = (over: Partial<NodeUsageReport> = {}): NodeUsageReport => ({
  range: '24h',
  since: iso(T0),
  until: iso(T0 + 3 * STEP * 1000),
  step_s: STEP,
  nodes: [
    {
      id: '01JNODE000000000000000000A',
      name: 'steamdeck',
      status: 'ready',
      samples: [sample(0), sample(1, { cpu_pct: null, memory_used_mb: null }), sample(3, { runs_max: 1, runs: 1 })],
    },
    { id: '01JNODE000000000000000000B', name: 'spare', status: 'unreachable', samples: [] },
  ],
  runs: [run({})],
  runs_truncated: false,
  ...over,
});

describe('Usage page nodes (VM-1011)', () => {
  it('renders CPU, memory used vs reserved, disk and run charts per node', () => {
    const html = render(report());
    expect(html.match(/data-testid="usage-node"/g)).toHaveLength(2);
    for (const l of ['CPU', 'Memory', 'Disk', 'Runs']) expect(html).toContain(`>${l}</span>`);
    expect(html).toContain('steamdeck: CPU use over the range');
    expect(html).toContain('steamdeck: memory used and reserved by runs over the range');
    // Latest values without a hover: the newest bucket with the value.
    expect(html).toContain('40% now');
    expect(html).toContain('2.9 GB used · 5.9 GB reserved');
    expect(html).toContain('50% · 49 GB of 98 GB');
    expect(html).toContain('peak 2 at once');
    expect(html).toContain('reserved by runs');
    expect(html.match(/data-runs="/g)).toHaveLength(3);
    // A node without data says so; its status shows.
    expect(html).toContain('No heartbeats or runs in this range.');
    expect(html).toContain('unreachable');
  });

  it('shows loading, empty and error states', () => {
    expect(render(undefined)).toContain('Loading…');
    expect(render(report({ nodes: [] }))).toContain('No nodes yet.');
  });

  it('fills the range with slots and breaks lines at gaps', () => {
    const slots = slotsOf(report().nodes[0]!.samples, iso(T0), iso(T0 + 3 * STEP * 1000), STEP);
    expect(slots.map((s) => s.s !== null)).toEqual([true, true, false, true]);
    expect(linePaths([10, 20, null, 30], 100)).toHaveLength(2);
    expect(linePaths([10, 20, null, 30], 100)[1]).toMatch(/^M\d+(\.\d)?,[\d.]+ L/);
    expect(mb(512)).toBe('512 MB');
    expect(mb(null)).toBe('—');
  });

  it('lists the runs of the node active in a bucket', () => {
    const nodeId = '01JNODE000000000000000000A';
    const runs = [
      run({ id: '01JRUN0000000000000000000A' }),
      run({ id: '01JRUN0000000000000000000B', started_at: iso(T0 + 1000_000), ended_at: null }),
      run({ id: '01JRUN0000000000000000000C', node_id: '01JNODE000000000000000000B' }),
      // Ended exactly when the bucket starts: not active in it.
      run({ id: '01JRUN0000000000000000000D', started_at: iso(T0 - 600_000), ended_at: iso(T0) }),
    ];
    expect(activeRuns(runs, nodeId, T0, STEP, T0 + 3_600_000).map((r) => r.id.slice(-1))).toEqual(['A']);
    expect(activeRuns(runs, nodeId, T0 + STEP * 1000, STEP, T0 + 3_600_000).map((r) => r.id.slice(-1))).toEqual(['B']);
  });

  // VM-1741: the hovered bucket's runs took room under the charts, so the node card grew and the cards below jumped.
  it("a hovered bucket's runs float under the node card with a Hide button for touch", () => {
    const html = renderToString(
      <RunsPanel title="Runs active 10:15" onHide={() => {}}>
        <ul />
      </RunsPanel>,
    );
    expect(html).toMatch(/class="[^"]*\babsolute\b[^"]*\btop-full\b[^"]*" data-testid="node-usage-runs"/);
    expect(html).toContain('Runs active 10:15');
    expect(html).toContain('>Hide</button>');
    expect(render(report())).toMatch(/<section[^>]*data-testid="usage-node" class="relative /);
  });
});
