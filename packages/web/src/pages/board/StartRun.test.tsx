// Start run on a task (task VM-499): what the drawer and the card menu offer, the start call, the confirm dialog.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, RunPreview, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { api, ApiError } from '../../lib/api.js';
import { BoardPage } from './BoardPage.js';
import { boardKey, taskKey } from './model.js';
import {
  heldIndex,
  heldRun,
  runPreviewKey,
  startOffer,
  startRunBody,
  StartError,
  StartRunAction,
  StartRunDialog,
  startTaskRun,
} from './StartRun.js';
import { taskRunsKey } from './TaskDrawer.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;

const task = (n: number, over: Partial<Task> = {}): Task =>
  ({
    id: `01JTASK${String(n).padStart(19, '0')}`,
    version: 1,
    key: `SH-${n}`,
    project_id: P,
    title: `Task ${n}`,
    description: '',
    acceptance: [],
    type: 'feature',
    status: 'ready',
    source: 'owner',
    priority: 2,
    milestone_id: null,
    parent_id: null,
    depends_on: [],
    labels: [],
    mode: 'any',
    requirements: {},
    model_override: {},
    owner_review: false,
    attempts: 0,
    max_attempts: 3,
    handoff: null,
    assumptions: [],
    waiting_on: null,
    created_by: 'owner',
    created_at: now,
    updated_at: now,
    started_at: null,
    done_at: null,
    ...over,
  }) as Task;

const run = (over: Partial<Run> = {}): Run =>
  ({
    id: '01JRUN00000000000000000001',
    project_id: P,
    mode: 'dev',
    status: 'running',
    model: 'claude-opus-5-5',
    task_ids: [task(1).id],
    commits: [],
    created_at: now,
    started_at: now,
    ...over,
  }) as unknown as Run;

const preview: RunPreview = {
  mode: 'test',
  mode_reason: 'task in review',
  provider: 'claude',
  model: 'claude-sonnet-5-5',
  effort: 'low',
  model_reason: 'mode profile',
  node: { id: '01JNODE0000000000000000001', name: 'pi' },
  lane: null,
  runtime: 'docker',
  overcommit: null,
  placement: ['pi: chosen'],
};

function render(node: ReactNode, seed?: (c: QueryClient) => void, path = '/projects/shop/board') {
  const c = new QueryClient();
  c.setQueryData(ME_KEY, { authenticated: true, scope: 'owner' });
  seed?.(c);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.restoreAllMocks());

describe('Start run on a task (task VM-499)', () => {
  it('offers it for ready and review tasks; links the run holding a task; nothing for closed ones', () => {
    const active = project;
    expect(startOffer(task(1), active, undefined)).toEqual({ kind: 'start' });
    expect(startOffer(task(1, { status: 'review' }), active, undefined)).toEqual({ kind: 'start' });
    for (const status of ['done', 'verified', 'cancelled'] as const) {
      expect(startOffer(task(1, { status }), active, run())).toBeNull();
    }
    for (const status of ['backlog', 'blocked', 'waiting', 'in_progress'] as const) {
      expect(startOffer(task(1, { status }), active, undefined)).toBeNull();
    }
    expect(startOffer(task(1, { status: 'in_progress' }), active, run())).toEqual({ kind: 'held', run: run() });
    // A paused project stops only automatic starts (VM-939): a start by hand is offered.
    expect(startOffer(task(1), { status: 'paused' }, undefined)).toEqual({ kind: 'start' });
    expect(startOffer(task(1), { status: 'archived' }, undefined)).toMatchObject({ kind: 'refused' });
  });

  it('a task is held only by an active work run, not by ended runs or chats', () => {
    const id = task(1).id;
    expect(heldRun([run({ status: 'succeeded' })], id)).toBeUndefined();
    expect(heldRun([run({ mode: 'chat' })], id)).toBeUndefined();
    expect(heldRun([run({ status: 'queued' })], id)?.status).toBe('queued');
    const index = heldIndex([run({ status: 'failed' }), run({ id: '01JRUN2', task_ids: [id, 'X'] } as never)]);
    expect([...index.keys()]).toEqual([id, 'X']);
  });

  it('starts with POST /projects/:id/runs {task}: node only when chosen, force only for Start anyway', async () => {
    expect(startRunBody(task(1), '')).toEqual({ task: 'SH-1' });
    expect(startRunBody(task(1), 'N1', true)).toEqual({ task: 'SH-1', node: 'N1', force: true });
    const spy = vi.spyOn(api.ops, 'startRun').mockResolvedValue(run({ status: 'queued' }) as never);
    const r = await startTaskRun(project, task(1), '');
    expect(spy).toHaveBeenCalledWith({ params: { id: P }, body: { task: 'SH-1' } });
    expect(r.status).toBe('queued');
  });

  it('the drawer row: Start run… for a ready task, the holding run as a link, offered in a paused project too', () => {
    const ready = render(<StartRunAction task={task(1)} project={project} runs={[]} />);
    expect(ready).toContain('Start run…');
    const held = render(<StartRunAction task={task(1, { status: 'in_progress' })} project={project} runs={[run()]} />);
    expect(held).not.toContain('Start run…');
    expect(held).toContain('href="/projects/shop/runs/01JRUN00000000000000000001"');
    expect(held).toContain('Run on it');
    const paused = render(<StartRunAction task={task(1)} project={{ ...project, status: 'paused' }} runs={[]} />);
    // VM-939: paused stops only automatic starts; a start by hand stays offered.
    expect(paused).not.toMatch(/<button[^>]*disabled=""[^>]*>.*Start run…/);
    expect(paused).toContain('Start run…');
    expect(render(<StartRunAction task={task(1, { status: 'done' })} project={project} runs={[]} />)).toBe('');
  });

  it('the drawer shows Start run for a ready task and the run link for a held one', () => {
    const t = task(1);
    const drawer = (runs: Run[]) =>
      render(
        <BoardPage project={project} />,
        (c) => {
          c.setQueryData(boardKey(P), [t]);
          c.setQueryData(taskKey('SH-1'), t);
          c.setQueryData(taskRunsKey(t.id), runs);
        },
        '/projects/shop/board?task=SH-1',
      );
    expect(drawer([])).toContain('data-testid="task-start-run"');
    expect(drawer([])).toContain('Start run…');
    const held = drawer([run()]);
    expect(held).toContain('Run on it');
  });

  it('the confirm dialog shows mode and why, provider/model/effort, auto node and lane from the preview', () => {
    const t = task(3, { status: 'review' });
    const html = render(<StartRunDialog project={project} task={t} onClose={() => {}} onStarted={() => {}} />, (c) =>
      c.setQueryData(runPreviewKey(P, t.id, t.version, ''), preview),
    );
    expect(html).toContain('Start a run on SH-3');
    expect(html).toContain('task in review');
    expect(html).toContain('claude · claude-sonnet-5-5 · low');
    expect(html).toContain('Auto (pi)');
    expect(html).toContain('none (test run)');
    expect(html).toMatch(/<button[^>]*>.*Start run<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[^]*?Start run<\/button>/);
    const lane = render(<StartRunDialog project={project} task={t} onClose={() => {}} onStarted={() => {}} />, (c) =>
      c.setQueryData(runPreviewKey(P, t.id, t.version, ''), {
        ...preview,
        mode: 'dev',
        mode_reason: 'task',
        model_reason: 'lane B model',
        lane: { id: '01JLANE', key: 'B', name: 'Nodes and resources' },
      }),
    );
    expect(lane).toContain('Nodes and resources');
    expect(lane).toContain('lane B model');
  });

  it('a refusal shows its message in place and Start anyway only for the owner when forceable', () => {
    const full = new ApiError(409, 'conflict', 'no node can take the run: pi: not enough allocatable resources', {
      reason: 'no_placement',
      forceable: true,
      force_node: 'pi',
      overcommit: 'not enough allocatable resources (memory: 2048 MB requested by 3 runs + 2048 MB > 4096 MB)',
    });
    const show = (error: unknown, owner: boolean) =>
      render(<StartError error={error} owner={owner} pending={false} onForce={() => {}} />);
    const owner = show(full, true);
    expect(owner).toContain('role="alert"');
    expect(owner).toContain('No node can take the run: pi');
    expect(owner).toContain('data-testid="start-anyway"');
    expect(show(full, false)).not.toContain('data-testid="start-anyway"');
    const closed = show(new ApiError(409, 'conflict', 'lane B is closed', { reason: 'lane_closed' }), true);
    expect(closed).toContain('Lane B is closed.');
    expect(closed).not.toContain('start-anyway');
    expect(show(new ApiError(403, 'forbidden', 'only the owner starts a run anyway (force)'), true)).toContain(
      'Only the owner starts a run anyway (force)',
    );
    expect(show(null, true)).toBe('');
  });
});
