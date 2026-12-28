// Live runs on a node that stopped reporting (VM-683): the shared rules behind the Board, Runs tab and header notes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Node, Run, SchedulerStatus } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { LiveMark } from '../pages/board/BoardPage.js';
import { liveRunIndex } from '../pages/board/Lanes.js';
import { shortRun } from '../pages/runs/model.js';
import { NodeDownPill } from '../pages/runs/RunsPage.js';
import { nodeDownText, runNodeDown, runsOnDownNodes } from './nodeDown.js';
import { ProjectSchedulerLine, SCHEDULER_KEY } from './scheduler.js';
import { RUNS_OVERVIEW_KEY } from './slots.js';
import { useRunNames } from '../pages/runs/runNames.js';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const node = (over: Partial<Node> = {}) =>
  ({ id: 'N1', name: 'pi5-master', status: 'ready', last_heartbeat: { at: iso(5_000) }, ...over }) as unknown as Node;
const down = node({ status: 'unreachable', last_heartbeat: { at: iso(7 * 60_000) } as Node['last_heartbeat'] });
const run = (over: Partial<Run> = {}) =>
  ({
    id: '01KRUNX8D0XZRT00000000000A',
    project_id: 'P1',
    mode: 'test',
    status: 'running',
    node_id: 'N1',
    task_ids: ['T1'],
    ...over,
  }) as Run;

function render(el: React.ReactNode, fill: (c: QueryClient) => void = () => undefined) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('runs on an unreachable node (VM-683)', () => {
  it('names the node and when it was last seen; only active runs of the project on a silent node count', () => {
    expect(nodeDownText(down)).toBe('node pi5-master unreachable · last seen 7 min ago');
    expect(nodeDownText(node({ last_heartbeat: null }))).toBe('node pi5-master unreachable');
    const runs = [
      run(),
      run({ id: 'R2', status: 'succeeded' }),
      run({ id: 'R3', project_id: 'P2' }),
      run({ id: 'R4', node_id: null }),
    ];
    expect(runsOnDownNodes(runs, [down], 'P1').map((d) => d.run.id)).toEqual([runs[0]!.id]);
    expect(runsOnDownNodes(runs, [node()], 'P1')).toEqual([]);
    // A heartbeat older than 2 min counts even before the master marks the node unreachable.
    const stale = node({ last_heartbeat: { at: new Date(NOW - 3 * 60_000).toISOString() } as Node['last_heartbeat'] });
    expect(runNodeDown(run(), stale, NOW)).toBe(true);
  });

  it('Board: the live mark turns red with "offline" and a still dot; healthy keeps the accent and the pulse', () => {
    const [live] = liveRunIndex(
      [run()],
      () => 'pi5-master',
      () => down,
    ).values();
    expect(live!.down).toBe(down);
    const html = render(<LiveMark live={live!} />);
    // The run label is an element of its own (a link on a project's board, VM-2158): compare the text.
    expect(html.replace(/<[^>]+>/g, '')).toContain(`node offline · test ${shortRun(live!.run.id)}`);
    const onBoard = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/projects/shop/board']}>
          <Routes>
            <Route path="/projects/:slug/board" element={<LiveMark live={live!} />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(onBoard).toMatch(
      new RegExp(
        `node offline · <a [^>]*href="/projects/shop/runs/${live!.run.id}"[^>]*>test ${shortRun(live!.run.id)}</a>`,
      ),
    );
    expect(html).toContain('text-red');
    expect(html).toContain('data-node-down');
    expect(html).not.toContain('animate-pulse');
    expect(html).toContain('but its node pi5-master unreachable · last seen 7 min ago');
    const ok = render(<LiveMark live={{ ...live!, down: null }} />);
    expect(ok).toContain('text-ac');
    expect(ok).toContain('animate-pulse');
    expect(ok).not.toContain('offline');
    // Without a node lookup nothing is down (older callers).
    expect([...liveRunIndex([run()], () => 'pi5-master').values()][0]!.down).toBeNull();
  });

  it('Runs tab: a "node offline" pill from the run names; none for a healthy node or an ended run', () => {
    function Row({ r }: { r: Run }) {
      const names = useRunNames();
      return <NodeDownPill node={names.nodeDown(r)} />;
    }
    const withNodes = (n: Node) => (c: QueryClient) => c.setQueryData(['nodes', 'list'], [n]);
    const html = render(<Row r={run()} />, withNodes(down));
    expect(html).toContain('node offline');
    expect(html).toContain('title="node pi5-master unreachable · last seen 7 min ago"');
    expect(render(<Row r={run()} />, withNodes(node()))).toBe('');
    expect(render(<Row r={run({ status: 'failed' })} />, withNodes(down))).toBe('');
  });

  it('project header: "Running: …" says the node is unreachable in red', () => {
    const status: SchedulerStatus = {
      enabled: true,
      setting: 'on',
      locked_by: null,
      reason: null,
      projects: [{ project_id: 'P1', slug: 'demo', state: 'running', reason: 'test run running' }],
    };
    const fill = (n: Node) => (c: QueryClient) => {
      c.setQueryData(SCHEDULER_KEY, status);
      c.setQueryData(RUNS_OVERVIEW_KEY, [run()]);
      c.setQueryData(['nodes', 'list'], [n]);
    };
    const html = render(<ProjectSchedulerLine projectId="P1" />, fill(down));
    expect(html).toMatch(/test run running[\s\S]*data-testid="project-node-down"/);
    expect(html).toContain('node pi5-master unreachable · last seen 7 min ago');
    expect(render(<ProjectSchedulerLine projectId="P1" />, fill(node()))).not.toContain('project-node-down');
  });
});
