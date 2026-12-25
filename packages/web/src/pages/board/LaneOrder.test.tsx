// A lane's task order in the lane details (VM-863): the move patch of a drop, the next task, the rendered list.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LaneView, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { LaneOrder, movePatch, orderHead } from './LaneOrder.js';

const project = { id: '01JPROJ0000000000000000001', slug: 'shop', name: 'Shop' } as unknown as Project;
const t = (n: number, status = 'ready') => ({
  id: `01JTASK${String(n).padStart(19, '0')}`,
  key: `SH-${n}`,
  title: `Task ${n}`,
  status,
  priority: 2,
});

const lane = (over: Partial<LaneView> = {}) => {
  const tasks = [t(1, 'done'), t(2, 'review'), t(3), t(30), t(4, 'blocked')];
  return {
    id: '01JLANE0000000000000000000A',
    version: 3,
    key: 'A',
    name: 'Web',
    status: 'open',
    ordered: true,
    order_policy: 'stop',
    wait_for_merge: false,
    // SH-30 is a subtask of SH-3: in the lane, not in its explicit list.
    task_ids: [tasks[0]!.id, tasks[1]!.id, tasks[2]!.id, tasks[4]!.id],
    tasks,
    paused: null,
    ...over,
  } as unknown as LaneView;
};

const render = (l: LaneView, addable = [{ id: 'x', key: 'SH-9', title: 'Free task' }]) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <StaticRouter location="/projects/shop/board">
        <LaneOrder project={project} lane={l} addable={addable} />
      </StaticRouter>
    </QueryClientProvider>,
  );

describe('movePatch', () => {
  const list = ['SH-1', 'SH-2', 'SH-3', 'SH-4'];
  it('names the neighbour the task lands next to; null where it was', () => {
    expect(movePatch(list, 'SH-3', 0)).toEqual({ task: 'SH-3', before: 'SH-1' });
    expect(movePatch(list, 'SH-1', 3)).toEqual({ task: 'SH-1', after: 'SH-4' });
    expect(movePatch(list, 'SH-1', 1)).toEqual({ task: 'SH-1', after: 'SH-2' });
    expect(movePatch(list, 'SH-4', 2)).toEqual({ task: 'SH-4', after: 'SH-2' });
    expect(movePatch(list, 'SH-2', 1)).toBeNull();
    expect(movePatch(list, 'SH-2', 99)).toEqual({ task: 'SH-2', after: 'SH-4' });
    expect(movePatch(list, 'SH-9', 0)).toBeNull();
    expect(movePatch(['SH-1'], 'SH-1', 0)).toBeNull();
  });
});

describe('orderHead', () => {
  it('the first task neither finished nor in review; none for unordered lanes', () => {
    expect(orderHead(lane())).toBe('SH-3');
    expect(orderHead(lane({ ordered: false }))).toBeNull();
    expect(orderHead(lane({ tasks: [t(1, 'done'), t(2, 'review')] }))).toBeNull();
  });
});

describe('LaneOrder', () => {
  it('an ordered lane: numbered list, next marked, drag handles and moves only for its explicit list', () => {
    const html = render(lane());
    expect(html).toContain('aria-label="Lane A task order"');
    expect(html).toContain('Runs take the first unfinished task of the list.');
    expect(html).toContain('data-drop-zone="lane-order-A"');
    expect(html.match(/data-drag-item=/g)).toHaveLength(4);
    expect(html).toContain('aria-label="Move SH-3 up"');
    expect(html).toContain('aria-label="Remove SH-4 from the lane"');
    expect(html).not.toContain('aria-label="Remove SH-30 from the lane"');
    expect(html).toContain('sub/filter');
    expect(html).toMatch(/>1\.</);
    expect(html).toMatch(/>SH-3<\/a>.*>next</);
    expect(html).toContain('<option value="stop" selected="">stop (wait)</option>');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>In this order</);
    expect(html).toMatch(/role="radio" aria-checked="false"[^>]*>By priority</);
    expect(html).toContain('<option value="SH-9">SH-9 Free task</option>');
    expect(html).toContain('<option value="start">first</option>');
  });

  it('an unordered lane: by priority, no drag, no order settings', () => {
    const html = render(lane({ ordered: false }), []);
    expect(html).toContain('Runs take the ready task with the highest priority.');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>By priority</);
    expect(html).not.toContain('data-drag-item');
    expect(html).not.toContain('>next<');
    expect(html).not.toMatch(/>1\.</);
    expect(html).not.toContain('Add a task');
    expect(html).not.toContain('When the first task is held');
    expect(html).toContain('aria-label="Remove SH-3 from the lane"');
  });
});
