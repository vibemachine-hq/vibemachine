// Pause points in the UI (task VM-175): matching a drawer's task/milestone to a pending point, "Pause after this" or
// the set point with Remove, and the pending list under the project header.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PausePoint } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DrainingLine,
  isDraining,
  isPending,
  PauseAfter,
  pausePointsKey,
  PendingPausePoints,
  pointFor,
} from './PausePoints.js';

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

  it('pause after cycle (VM-945): "Draining" with what still runs and Cancel; not in the pending list', () => {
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
    expect(html).toContain('>Cancel</button>');
    expect(render([cycle], <PendingPausePoints projectId={P} />)).toBe('');
    expect(render([{ ...cycle, waiting: [] }], <DrainingLine projectId={P} />)).toContain('Nothing left in flight');
    expect(render([point({})], <DrainingLine projectId={P} />)).toBe('');
  });
});
