// Parallel lanes on the Board (task 476, SPEC §17.35): limit chip, lane cards, swimlane view, runs by lane, badges.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LaneView, Project, Run, Task } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { milestonesKey } from '../ProjectsPage.js';
import { BoardPage } from './BoardPage.js';
import { laneColor, lanesKey } from './Lanes.js';
import { boardKey } from './model.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  key_prefix: 'SH',
  status: 'active',
  version: 1,
} as unknown as Project;

const task = (n: number, over: Partial<Task> = {}) =>
  ({
    id: `01JTASK${String(n).padStart(19, '0')}`,
    key: `SH-${n}`,
    project_id: P,
    title: `Task ${n}`,
    status: 'ready',
    source: 'owner',
    priority: 2,
    milestone_id: null,
    depends_on: [],
    labels: [],
    mode: 'any',
    type: 'feature',
    attempts: 0,
    max_attempts: 3,
    owner_review: false,
    updated_at: now,
    created_at: now,
    ...over,
  }) as unknown as Task;

const tasks = [
  task(1, { title: 'Web: cart badge' }),
  task(2, { title: 'Web: checkout page', status: 'in_progress' }),
  task(3, { title: 'Node: retry pushes' }),
  task(4, { title: 'Docs for main stream' }),
];

const lane = (key: string, name: string, ts: Task[], over: Partial<LaneView> = {}) =>
  ({
    id: `01JLANE${key.padStart(19, '0')}`,
    key,
    name,
    status: 'open',
    owned_paths: [`packages/${name.toLowerCase()}/**`],
    justification: `${name} touches only its own package`,
    paused: null,
    tasks: ts.map((t) => ({ id: t.id, key: t.key, title: t.title, status: t.status, priority: t.priority })),
    progress: { total: ts.length, done: 0, open: ts.length },
    ...over,
  }) as unknown as LaneView;

const lanes = [
  lane('A', 'Web', [tasks[0]!, tasks[1]!]),
  lane('B', 'Node', [tasks[2]!], { paused: { reason: 'merge conflict: SH-9', task_id: null, at: now } }),
];

const run = (id: string, over: Partial<Run>) =>
  ({ id, mode: 'dev', status: 'running', lane_id: null, task_ids: [], started_at: now, ...over }) as unknown as Run;

function render(path: string, opts: { lanes?: LaneView[]; max?: number; runs?: Run[] } = {}) {
  const c = new QueryClient();
  c.setQueryData(boardKey(P), tasks);
  c.setQueryData(milestonesKey(P), []);
  c.setQueryData(lanesKey(P), opts.lanes ?? []);
  c.setQueryData(['config', 'project', P, 'effective'], { parallel: { max_lanes: opts.max ?? 1 } });
  c.setQueryData(['runs', 'project', P, 'lanes'], opts.runs ?? []);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <BoardPage project={project} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('lanes on the board (task 476)', () => {
  it('one stream by default: no lanes panel, no Lanes view', () => {
    const html = render('/projects/shop/board');
    expect(html).not.toContain('parallel lanes');
    expect(html).not.toContain('>Lanes<');
  });

  it('lanes allowed but none open: the limit chip, + Lane and a hint', () => {
    const html = render('/projects/shop/board', { max: 2 });
    expect(html).toContain('0 of 2');
    expect(html).toContain('(owner-set)');
    expect(html).toContain('+ Lane</button>');
    expect(html).toContain('the project works in one stream');
    expect(html).toContain('href="/projects/shop/settings?section=models"');
  });

  it('open lanes: cards with colour, badge, live run, paused state, owned paths, justification; limit reached', () => {
    const html = render('/projects/shop/board', {
      lanes,
      max: 2,
      runs: [run('01JRUN00000000000000000001', { lane_id: lanes[0]!.id, task_ids: [tasks[1]!.id] })],
    });
    expect(html).toContain('2 of 2');
    expect(html).toContain('+ Lane (limit reached)');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>\+ Lane \(limit reached\)/);
    expect(html).toContain('aria-label="Lane A: Web"');
    expect(html).toContain(`border-top:3px solid ${laneColor(lanes[0]!)}`);
    expect(html).toContain('packages/web/**');
    expect(html).toContain('Web touches only its own package');
    expect(html).toContain('dev · running');
    expect(html).toContain('merge conflict: SH-9');
    expect(html).toContain('Close lane');
    // Task cards carry their lane badge; the Lanes view is offered.
    expect(html).toContain('lane A');
    expect(html).toContain('>Lanes<');
  });

  it('swimlane view: rows per lane plus the main stream, live task highlighted, runs grouped by lane', () => {
    const html = render('/projects/shop/board?view=lanes', {
      lanes,
      max: 2,
      runs: [
        run('01JRUN00000000000000000001', { lane_id: lanes[0]!.id, task_ids: [tasks[1]!.id] }),
        run('01JRUN00000000000000000002', { mode: 'test', status: 'succeeded' }),
      ],
    });
    expect(html).toContain('aria-label="Lanes board"');
    expect(html).toContain('main stream');
    expect(html).toContain('Docs for main stream');
    expect(html).toContain('border-color:var(--ac)');
    expect(html).toContain('Runs by lane');
    expect(html).toContain('exclusive test session');
    expect(html).toContain('>all<');
  });
});

describe('swimlane cells (VM-395)', () => {
  it('shows blocked, waiting, verified and backlog tasks of a lane with their badges', async () => {
    const { SwimlaneBoard } = await import('./Lanes.js');
    const ts = [
      task(11, { title: 'Blocked one', status: 'blocked' }),
      task(12, { title: 'Waiting one', status: 'waiting' }),
      task(13, { title: 'Verified one', status: 'verified' }),
      task(14, { title: 'Backlog one', status: 'backlog' }),
    ];
    const html = renderToString(
      <SwimlaneBoard lanes={[lane('A', 'Web', ts)]} tasks={ts} runs={[]} onOpen={() => undefined} />,
    );
    for (const t of ['Blocked one', 'Waiting one', 'Verified one', 'Backlog one']) expect(html).toContain(t);
    for (const b of ['>blocked<', '>waiting<', '>verified<', '>backlog<']) expect(html).toContain(b);
    // Columns: backlog in ready, blocked/waiting in progress, verified in review.
    const cells = html.split('role="cell"').slice(1);
    expect(cells[0]).toContain('Backlog one');
    expect(cells[1]).toContain('Blocked one');
    expect(cells[1]).toContain('Waiting one');
    expect(cells[2]).toContain('Verified one');
  });
});

describe('live runs of tasks (VM-397)', () => {
  it('maps each task to its active run and node; ended runs do not count', async () => {
    const { liveRunIndex } = await import('./Lanes.js');
    const a = tasks[0]!.id;
    const b = tasks[1]!.id;
    const index = liveRunIndex(
      [
        run('01JRUN00000000000000000003', { status: 'running', task_ids: [a], node_id: 'N1' }),
        run('01JRUN00000000000000000002', { status: 'succeeded', task_ids: [b], node_id: 'N1' }),
        run('01JRUN00000000000000000001', { status: 'queued', task_ids: [a], node_id: null }),
      ],
      (id) => (id === 'N1' ? 'pi5-master' : '–'),
    );
    expect(index.get(a)?.run.id).toBe('01JRUN00000000000000000003');
    expect(index.get(a)?.node).toBe('pi5-master');
    expect(index.has(b)).toBe(false);
  });
});
