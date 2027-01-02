// Pause points in the UI (task VM-175): matching a drawer's task/milestone to a pending point, "Pause after this" or
// the set point with Remove, and the pending list under the project header.
import { boardData, boardKey } from '../board/boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PausePoint, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { ApiError } from '../../lib/api.js';
import { renderBothModes } from '../../ui/renderModes.js';
import {
  allowable,
  AllowPicker,
  allowText,
  DrainingLine,
  DrainNotice,
  isDraining,
  isPending,
  PauseAfter,
  PauseAfterCycleDialog,
  pausePointsKey,
  PendingPausePoints,
  pointFor,
} from './PausePoints.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

const P = '01M8PROJ000000000000000001';
const T1 = '01M8TASK000000000000000001';
const T2 = '01M8TASK000000000000000002';
const M5 = '01M8MILE000000000000000005';

const point = (over: Partial<PausePoint>): PausePoint => ({
  id: '01M8PAUS000000000000000001',
  project_id: P,
  trigger: { kind: 'tasks', task_ids: [T1], on: 'done' },
  label: 'after VM-12 done',
  focus: false,
  allow: [],
  recurring: false,
  created_by: 'owner',
  created_at: '2026-12-01T12:00:00Z',
  fired_at: null,
  ...over,
});

const render = (points: PausePoint[] | undefined, node: ReactNode) => {
  const qc = new QueryClient();
  if (points) qc.setQueryData(pausePointsKey(P), points);
  return renderToString(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
};

describe('pause points UI', () => {
  it('pending: one-shot until fired, recurring always; pointFor matches the task or the milestone', () => {
    expect(isPending(point({}))).toBe(true);
    expect(isPending(point({ fired_at: '2026-12-01T13:00:00Z' }))).toBe(false);
    expect(isPending(point({ fired_at: '2026-12-01T13:00:00Z', recurring: true }))).toBe(true);
    const ms = point({ id: '01M8PAUS000000000000000002', trigger: { kind: 'milestone', milestone_id: M5 } });
    const all = [point({}), ms];
    expect(pointFor(all, { kind: 'task', id: T1, key: 'VM-12', status: 'ready' })?.label).toBe('after VM-12 done');
    expect(pointFor(all, { kind: 'task', id: T2, key: 'VM-13', status: 'ready' })).toBeUndefined();
    expect(pointFor(all, { kind: 'milestone', id: M5, key: 'M5', done: false })).toBe(ms);
    // A fired one-shot point no longer counts.
    expect(
      pointFor([point({ fired_at: '2026-12-01T13:00:00Z' })], { kind: 'task', id: T1, key: 'VM-12', status: 'ready' }),
    ).toBeUndefined();
  });

  it('drawer: "Pause after this" without a point, the point with Remove when set, nothing for a closed task', () => {
    const task = { kind: 'task', id: T2, key: 'VM-13', status: 'ready' } as const;
    expect(render([], <PauseAfter projectId={P} target={task} />)).toContain('Pause after this');
    const set = render(
      [point({ trigger: { kind: 'tasks', task_ids: [T2], on: 'review' }, label: 'after VM-13 review', focus: true })],
      <PauseAfter projectId={P} target={task} />,
    );
    expect(set).toContain('The project pauses <!-- -->after VM-13 review');
    expect(set).toContain(' · focus');
    expect(set).toContain('aria-label="Remove pause point after VM-13 review"');
    expect(set).not.toContain('Pause after this');
    expect(render([], <PauseAfter projectId={P} target={{ ...task, status: 'done' }} />)).toBe('');
    expect(render([], <PauseAfter projectId={P} target={{ kind: 'milestone', id: M5, key: 'M5', done: true }} />)).toBe(
      '',
    );
    // Still loading: nothing yet.
    expect(render(undefined, <PauseAfter projectId={P} target={task} />)).toBe('');
  });

  it('project header: the pending points with focus / every time and Remove; nothing when none is pending', () => {
    expect(render([], <PendingPausePoints projectId={P} />)).toBe('');
    expect(render([point({ fired_at: '2026-12-01T13:00:00Z' })], <PendingPausePoints projectId={P} />)).toBe('');
    const html = render(
      [
        point({ focus: true }),
        point({
          id: '01M8PAUS000000000000000002',
          trigger: { kind: 'milestone', milestone_id: M5 },
          label: 'after milestone M5 — Этап «пять»',
          recurring: true,
        }),
      ],
      <PendingPausePoints projectId={P} />,
    );
    expect(html).toContain('Pause points:');
    expect(html).toContain('after VM-12 done');
    expect(html).toContain('>focus<');
    expect(html).toContain('after milestone M5 — Этап «пять»');
    expect(html).toContain('every time');
    expect(html).toContain('aria-label="Remove pause point after milestone M5 — Этап «пять»"');
  });

  it('pause after cycle (VM-945): "Draining" with what it waits for and Cancel drain; not in the pending list', () => {
    const cycle = point({
      id: '01M8PAUS000000000000000003',
      trigger: { kind: 'cycle', task_ids: [T1], fixups: 'leave' },
      label: 'after this cycle (1 task in flight)',
      waiting: ['dev run ABC123 running (VM-12)', 'VM-13 in review, waits for a test run — Проверка'],
    });
    expect(isDraining(cycle)).toBe(true);
    expect(isDraining(point({}))).toBe(false);
    expect(isDraining({ ...cycle, fired_at: '2026-12-01T13:00:00Z' })).toBe(false);
    const html = render([cycle], <DrainingLine projectId={P} />);
    expect(html).toContain('Draining');
    expect(html).toContain('no new tasks');
    expect(html).toContain('dev run ABC123 running (VM-12) · VM-13 in review, waits for a test run — Проверка');
    expect(html).toContain('Draining: pauses after this cycle');
    expect(html).toContain('>Cancel drain</button>');
    expect(render([cycle], <PendingPausePoints projectId={P} />)).toBe('');
    expect(render([{ ...cycle, waiting: [] }], <DrainingLine projectId={P} />)).toContain('Nothing left in flight');
    expect(render([point({})], <DrainingLine projectId={P} />)).toBe('');
  });

  it("the Dashboard's notice names the project as a link to its page (VM-3203)", () => {
    const notice = (slug?: string) =>
      render(
        [],
        <StaticRouter location="/">
          <DrainNotice projectId={P} projectName="Shop" waiting={[]} compact {...(slug ? { slug } : {})} />
        </StaticRouter>,
      );
    expect(notice('shop')).toMatch(/<a [^>]*href="\/projects\/shop"[^>]*>Shop<\/a>/);
    expect(notice('shop')).toContain('aria-label="Cancel drain of Shop"');
    expect(notice()).not.toContain('<a');
  });
});

describe('what may still run (VM-2846)', () => {
  const task = (n: number, over: Partial<Task> = {}) =>
    ({
      id: `01M8TASK00000000000000000${n}`,
      key: `VM-${n}`,
      title: `Task ${n}`,
      status: 'ready',
      milestone_id: null,
      ...over,
    }) as Task;
  const target = { kind: 'task', id: T1, key: 'VM-1', status: 'ready' } as const;
  const tasks = [task(1), task(2), task(3, { milestone_id: M5 }), task(4, { status: 'done' })];

  it('offers the open tasks besides the target, its milestone and the chosen ones', () => {
    expect(allowable(tasks, target, []).map((t) => t.key)).toEqual(['VM-2', 'VM-3']);
    expect(allowable(tasks, target, ['VM-2']).map((t) => t.key)).toEqual(['VM-3']);
    const milestone = { kind: 'milestone', id: M5, key: 'M5', done: false } as const;
    expect(allowable(tasks, milestone, []).map((t) => t.key)).toEqual(['VM-1', 'VM-2']);
  });

  it('names the tasks by key and counts the ones it does not know', () => {
    expect(allowText([T2], tasks)).toBe('VM-2');
    expect(allowText([T2, 'gone'], tasks)).toBe('VM-2 and 1 more');
    expect(allowText(['gone'], tasks)).toBe('1 other task');
  });

  it('the picker lists the chosen tasks with Remove, and says when there is nothing to add', () => {
    const picker = (list: Task[], value: string[]) => {
      const qc = new QueryClient();
      qc.setQueryData(boardKey(P), boardData(list));
      return renderToString(
        <QueryClientProvider client={qc}>
          <AllowPicker projectId={P} target={target} value={value} onChange={() => {}} />
        </QueryClientProvider>,
      );
    };
    expect(picker([], [])).toContain('No other open task');
    const html = picker(tasks, ['VM-2']);
    expect(html).toContain('aria-label="Remove VM-2"');
    expect(html).toContain('VM-3 · Task 3');
    expect(html).not.toContain('VM-4 · Task 4');
  });

  it('the strip says what a focus lets through, in expert mode only', () => {
    const html = renderBothModes(<PendingPausePoints projectId={P} />, {
      seed: (qc) => {
        qc.setQueryData(pausePointsKey(P), [point({ focus: true, allow: [T2] })]);
        qc.setQueryData(boardKey(P), boardData(tasks));
      },
    });
    expect(html.expert).toContain('may still run: VM-2');
    expect(html.simple).not.toContain('may still run');
  });

  it('the draining line says whether fixes still run', () => {
    const line = (fixups: 'leave' | 'include') =>
      renderBothModes(<DrainingLine projectId={P} />, {
        seed: (qc) =>
          qc.setQueryData(pausePointsKey(P), [point({ trigger: { kind: 'cycle', task_ids: [T1], fixups } })]),
      });
    expect(line('include').expert).toContain('fixes of this cycle’s tasks');
    expect(line('leave').expert).toContain('fixes wait until after the pause');
    expect(line('leave').simple).not.toContain('May still start');
  });

  it('Pause after cycle asks about fixes; a refusal and a missing right show in the dialog', () => {
    const dialog = (error: unknown, scope: string) => {
      const qc = new QueryClient();
      qc.setQueryData(ME_KEY, { scope });
      return renderToString(
        <QueryClientProvider client={qc}>
          <PauseAfterCycleDialog pending={false} error={error} onPause={() => {}} onClose={() => {}} />
        </QueryClientProvider>,
      );
    };
    const html = dialog(null, 'owner');
    expect(html).toContain('Leave it for after the pause');
    expect(html).toContain('Fix it before the pause');
    expect(html).not.toContain(NOT_ALLOWED);
    expect(dialog(new ApiError(409, 'conflict', 'the project is already draining'), 'owner')).toContain(
      'already draining',
    );
    expect(dialog(null, 'run')).toContain(NOT_ALLOWED);
  });
});
