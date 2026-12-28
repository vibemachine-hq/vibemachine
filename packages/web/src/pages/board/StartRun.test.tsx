// Start run on a task (task VM-499): what the drawer and the card menu offer, the start call, the confirm dialog.
import { boardData, boardKey } from './boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, RunPreview, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { api, ApiError } from '../../lib/api.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { BoardPage } from './BoardPage.js';
import { taskKey } from './model.js';
import {
  heldIndex,
  heldRun,
  previewOrRefusal,
  runPreviewKey,
  startOffer,
  startRunBody,
  StartError,
  StartRunAction,
  StartRunDialog,
  startRun,
  START_MODES,
  taskStartMode,
  tasksForMode,
  nodeModes,
  nodeOption,
} from './StartRun.js';
import { taskRunsKey } from './taskRuns.js';
import { preloadPages } from '../../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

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
    run_profile: null,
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
  it('a refused preview (200 {refused}, VM-1256) becomes the start error the dialog shows, forceable kept', () => {
    expect(previewOrRefusal(preview)).toBe(preview);
    const refused = {
      refused: {
        code: 'conflict',
        message: 'no node can take the run: pi5-master: unreachable',
        details: { reason: 'no_placement', forceable: true, force_node: 'pi5-master' },
      },
    };
    let err: unknown;
    try {
      previewOrRefusal(refused);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: 'conflict', details: refused.refused.details });
    expect((err as Error).message).toBe('no node can take the run: pi5-master: unreachable');
  });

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
    expect(startRunBody({ task: 'SH-1', node: '' })).toEqual({ task: 'SH-1' });
    expect(startRunBody({ task: 'SH-1', node: 'N1', force: true })).toEqual({ task: 'SH-1', node: 'N1', force: true });
    // VM-956: the mode, like `vibem run start --mode test --task SH-1`; auto ('') sends none.
    expect(startRunBody({ mode: 'test', task: 'SH-1' })).toEqual({ mode: 'test', task: 'SH-1' });
    expect(startRunBody({ mode: '', force: false })).toEqual({});
    const spy = vi.spyOn(api.ops, 'startRun').mockResolvedValue(run({ status: 'queued' }) as never);
    const r = await startRun(project, { task: 'SH-1', node: '' });
    expect(spy).toHaveBeenCalledWith({ params: { id: P }, body: { task: 'SH-1' } });
    expect(r.status).toBe('queued');
  });

  it('the drawer row: Start a run… for a ready task, the holding run as a link, offered in a paused project too', () => {
    const ready = render(
      <StartRunAction task={task(1)} project={project} runs={[]} started={null} onStart={() => {}} />,
    );
    expect(ready).toContain('Start a run…');
    const held = render(
      <StartRunAction
        task={task(1, { status: 'in_progress' })}
        project={project}
        runs={[run()]}
        started={null}
        onStart={() => {}}
      />,
    );
    expect(held).not.toContain('Start a run…');
    expect(held).toContain('href="/projects/shop/runs/01JRUN00000000000000000001"');
    expect(held).toMatch(/>Run<span[^>]*> on it</);
    const paused = render(
      <StartRunAction
        task={task(1)}
        project={{ ...project, status: 'paused' }}
        runs={[]}
        started={null}
        onStart={() => {}}
      />,
    );
    // VM-939: paused stops only automatic starts; a start by hand stays offered.
    expect(paused).not.toMatch(/<button[^>]*disabled=""[^>]*>.*Start a run…/);
    expect(paused).toContain('Start a run…');
    expect(
      render(
        <StartRunAction
          task={task(1, { status: 'done' })}
          project={project}
          runs={[]}
          started={null}
          onStart={() => {}}
        />,
      ),
    ).toBe('');
  });

  it('the drawer shows Start run for a ready task and the run link for a held one', () => {
    const t = task(1);
    const drawer = (runs: Run[]) =>
      render(
        <BoardPage project={project} />,
        (c) => {
          c.setQueryData(boardKey(P), boardData([t]));
          c.setQueryData(taskKey('SH-1'), t);
          c.setQueryData(taskRunsKey(t.id), runs);
        },
        '/projects/shop/board?task=SH-1',
      );
    expect(drawer([])).toContain('data-testid="task-start-run"');
    expect(drawer([])).toContain('Start a run…');
    const held = drawer([run()]);
    expect(held).toMatch(/>Run<span[^>]*> on it</);
  });

  it('the confirm dialog shows mode and why, provider/model/effort, auto node and lane from the preview', () => {
    const t = task(3, { status: 'review' });
    const html = render(<StartRunDialog project={project} task={t} onClose={() => {}} onStarted={() => {}} />, (c) =>
      c.setQueryData(runPreviewKey(P, { mode: '', task: t.key, node: '', force: false }, t.version), preview),
    );
    expect(html).toContain('Start a run on SH-3');
    expect(html).toContain('task in review');
    expect(html).toContain('claude · claude-sonnet-5-5 · low');
    expect(html).toContain('Auto (pi)');
    expect(html).toContain('none (test run)');
    expect(html).toMatch(/<button[^>]*>.*Start run<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[^]*?Start run<\/button>/);
    const lane = render(<StartRunDialog project={project} task={t} onClose={() => {}} onStarted={() => {}} />, (c) =>
      c.setQueryData(runPreviewKey(P, { mode: '', task: t.key, node: '', force: false }, t.version), {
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

  it('in simple mode it is a plain confirmation: no mode, model, node, lane or overcommit (VM-2510)', () => {
    const dialog = (t: Task, mode: RunPreview['mode']) =>
      renderBothModes(<StartRunDialog project={project} task={t} onClose={() => {}} onStarted={() => {}} />, {
        seed: (c) => {
          c.setQueryData(ME_KEY, { authenticated: true, scope: 'owner' });
          c.setQueryData(runPreviewKey(P, { task: t.key }, t.version), { ...preview, mode });
        },
      });
    const { simple, expert } = dialog(task(3), 'dev');
    expect(simple).toContain('Start a run on SH-3');
    expect(simple).toContain('An agent starts working on this task now.');
    // The usual run of the preview can be started.
    expect(simple).not.toMatch(/<button[^>]*disabled=""/);
    for (const part of ['<select', '<dl', 'claude-sonnet', 'start-run-lane', 'start-run-nodes', 'overcommit']) {
      expect(simple, part).not.toContain(part);
    }
    expect(expert).toContain('id="start-run-mode-select"');
    expect(expert).toContain('data-testid="start-run-model"');
    expect(expert).not.toContain('An agent starts');
    expect(dialog(task(4, { status: 'review' }), 'test').simple).toContain('An agent starts checking this task now.');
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

  it('Run now offers auto and the work modes; on a task the mode comes from its type (VM-956, VM-1841)', () => {
    expect(START_MODES.map((m) => m.mode)).toEqual(['', 'dev', 'test', 'merge']);
    expect(taskStartMode(task(1))).toBe('dev');
    // Research and design tasks are dev work (VM-1839, VM-1841).
    expect(taskStartMode(task(1, { type: 'design' }))).toBe('dev');
    expect(taskStartMode(task(1, { type: 'research' }))).toBe('dev');
    expect(taskStartMode(task(1, { type: 'merge' }))).toBe('merge');
    expect(taskStartMode(task(1, { type: 'design', status: 'review' }))).toBe('test');
  });

  it('the task picker lists the tasks of the chosen mode; dev takes research and design tasks (VM-956, VM-1841)', () => {
    const all = [
      task(1),
      task(2, { type: 'design' }),
      task(3, { type: 'research' }),
      task(4, { status: 'review' }),
      task(5, { type: 'merge' }),
      task(6, { type: 'design', status: 'backlog' }),
      task(7, { type: 'design', priority: 0 }),
    ];
    const keys = (m: Parameters<typeof tasksForMode>[1]) => tasksForMode(all, m).map((t) => t.key);
    expect(keys('test')).toEqual(['SH-4']);
    expect(keys('merge')).toEqual(['SH-5']);
    expect(keys('dev')).toEqual(['SH-7', 'SH-1', 'SH-2', 'SH-3']);
    expect(keys('')).toEqual(['SH-7', 'SH-1', 'SH-2', 'SH-3', 'SH-4', 'SH-5']);
  });

  it('a node line says its free memory and whether it takes the mode (VM-956)', () => {
    const n = {
      id: 'N1',
      name: 'steamdeck',
      status: 'ready',
      effective_settings: { 'runtime.allowed_modes': ['dev', 'test', 'merge', 'chat', 'terminal'] },
      effective_resources: { allocatable: { memory_mb: 12288 } },
      runs_resources: { requested: { memory_mb: 4096 } },
    } as never;
    expect(nodeModes(n)).toEqual(['dev', 'test', 'merge']);
    expect(nodeOption(n, 'merge')).toBe('steamdeck · 8.0 GB free of 12 GB');
    expect(nodeOption(n, 'dev')).toBe('steamdeck · 8.0 GB free of 12 GB');
    const devOnly = { ...(n as object), effective_settings: { 'runtime.allowed_modes': ['dev'] } } as never;
    expect(nodeOption(devOnly, 'test')).toBe('steamdeck · 8.0 GB free of 12 GB · test not allowed');
    // Older masters: no settings = every mode a start can ask for, no resources = no memory part.
    expect(nodeModes({} as never)).toEqual(['dev', 'test', 'merge']);
    expect(nodeOption({ name: 'pi' } as never, 'merge')).toBe('pi');
  });

  it('the header dialog: mode select, task picker for the mode, nodes with modes and memory (VM-956)', () => {
    const nodes = [
      {
        id: 'N1',
        name: 'steamdeck',
        status: 'ready',
        labels: {},
        effective_settings: { 'runtime.allowed_modes': ['dev', 'test'] },
        effective_resources: { allocatable: { memory_mb: 8192 } },
        runs_resources: { requested: { memory_mb: 2048 } },
        last_heartbeat: { ram: { total_mb: 16384, free_mb: 4096 } },
      },
    ];
    const seed = (c: QueryClient) => {
      c.setQueryData(
        boardKey(P),
        boardData([
          task(1),
          task(2, { type: 'design', title: 'Inbox mockups' }),
          task(3, { status: 'review', title: 'Check the login' }),
        ]),
      );
      c.setQueryData(['nodes', 'start-run'], nodes);
    };
    const html = render(<StartRunDialog project={project} mode="test" onClose={() => {}} onStarted={() => {}} />, seed);
    expect(html).toContain('Start a run');
    for (const label of ['Auto', 'Dev', 'Test', 'Merge']) expect(html).toContain(`>${label}</option>`);
    // Research and design are task types of dev runs (VM-1841): no mode of the select.
    for (const label of ['Research', 'Design']) expect(html).not.toContain(`>${label}</option>`);
    expect(html).toMatch(/<option value="test" selected="">Test<\/option>/);
    expect(html).toContain('SH-3 · Check the login');
    expect(html).not.toContain('SH-1 · Task 1');
    expect(html).not.toContain('SH-2 · Inbox mockups');
    expect(html).toContain('steamdeck · 6.0 GB free of 8.0 GB');
    expect(html).toContain('RAM 12 GB / 16 GB used');
  });

  it('Model and Lane wait for the preview; overcommit is offered only to the owner when room is short (VM-2758)', async () => {
    const short = {
      reason: 'no_placement',
      forceable: true,
      force_node: 'pi',
      overcommit: 'not enough allocatable resources (memory: 2048 MB requested by 3 runs + 2048 MB > 4000 MB)',
    };
    const dialog = async (scope: string, details?: object) => {
      const c = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
      if (details)
        await c.prefetchQuery({
          queryKey: runPreviewKey(P, {}),
          queryFn: () => Promise.reject(new ApiError(409, 'conflict', 'no node can take the run: pi: full', details)),
          retry: false,
        });
      c.setQueryData(ME_KEY, { authenticated: true, scope });
      return renderToString(
        <QueryClientProvider client={c}>
          <StaticRouter location="/projects/shop">
            <StartRunDialog project={project} onClose={() => {}} onStarted={() => {}} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    const waiting = await dialog('owner');
    expect(waiting).toContain('Checking…');
    const unreachable = await dialog('owner', { reason: 'no_placement' });
    expect(unreachable).toContain('No node can take the run');
    const full = await dialog('owner', short);
    for (const html of [waiting, unreachable, full]) {
      for (const part of ['start-run-model', 'start-run-lane', '>—<']) expect(html, part).not.toContain(part);
    }
    for (const html of [waiting, unreachable, await dialog('controller', short)]) {
      expect(html).not.toContain('start-run-force');
    }
    expect(full).toContain('Start anyway (overcommit)');
    expect(full).toContain('Starting anyway overcommits pi by 96 MB');
    // The tick stands for the Start anyway button.
    expect(full).not.toContain('data-testid="start-anyway"');
  });

  it('on a task the mode is preselected from it; a design task is dev work (VM-956, VM-1841)', () => {
    const t = task(5, { type: 'design' });
    const html = render(<StartRunDialog project={project} task={t} onClose={() => {}} onStarted={() => {}} />);
    expect(html).toMatch(/<option value="dev" selected="">Dev \(from the task\)<\/option>/);
    expect(html).not.toContain('>Design');
    expect(html).not.toContain('id="start-run-task"');
  });
});
