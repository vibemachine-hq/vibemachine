// The action bar of the list's selection (VM-2825): empty, filled, no right, refused and failed; its questions.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LaneView, MilestoneView, Task } from '@vibem/shared';
import type { ComponentProps, ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Outcome } from './bulkTasks.js';
import { BulkConfirm, LabelDialog, TaskBulkBar } from './TaskBulkBar.js';

const task = (n: number, over: Partial<Task> = {}) =>
  ({ id: `T${n}`, key: `SH-${n}`, version: 1, status: 'ready', priority: 2, labels: [], ...over }) as unknown as Task;
const html = (el: ReactElement) =>
  renderToString(<QueryClientProvider client={new QueryClient()}>{el}</QueryClientProvider>).replaceAll('<!-- -->', '');
const none = () => {};
const bar = (over: Partial<ComponentProps<typeof TaskBulkBar>> = {}) =>
  html(
    <TaskBulkBar
      selected={[]}
      shown={5}
      hidden={0}
      outcome={null}
      busy={false}
      refusal={null}
      milestones={[{ id: 'M', key: 'M1', title: 'Payments' } as unknown as MilestoneView]}
      labels={[]}
      lanes={[{ id: 'L', key: 'A', name: 'Web' } as unknown as LaneView]}
      onStep={none}
      onUndo={none}
      onAll={none}
      onClose={none}
      {...over}
    />,
  );
const refused = (n: number, reason: string) => ({ id: `T${n}`, key: `SH-${n}`, reason });
const outcome = (over: Partial<Outcome>): Outcome => ({
  title: 'Priority P0',
  changed: [],
  same: 0,
  refused: [],
  undo: null,
  ...over,
});

describe('TaskBulkBar', () => {
  it('empty: no bar without a selection', () => {
    expect(bar()).toBe('');
  });

  it('filled: the count, Select all shown and every action', () => {
    const out = bar({ selected: [task(1), task(2)] });
    expect(out).toContain('2 selected');
    expect(out).toContain('Select all 5 shown');
    for (const a of ['Status', 'Priority', 'Milestone', 'Lane', 'Labels…', 'Cancel tasks…', 'Delete…'])
      expect(out).toContain(a);
    expect(out).not.toContain('disabled=""');
    expect(bar({ selected: [task(1)], shown: 1 })).not.toContain('Select all');
  });

  it('no right: the actions are off and the reason is on screen', () => {
    const out = bar({ selected: [task(1)], refusal: 'Only the owner may.' });
    expect(out.match(/disabled=""/g)).toHaveLength(7);
    expect(out).toContain('>Only the owner may.</p>');
  });

  it('a filter that hid selected tasks says so, also when none is left', () => {
    expect(bar({ hidden: 2 })).toContain('2 tasks left the selection');
  });

  it('partly refused: counts, reasons grouped, Undo for what changed', () => {
    const changed = [{ before: task(1), after: task(1) }];
    const out = bar({
      selected: [task(2), task(3)],
      outcome: outcome({
        changed,
        refused: [refused(2, 'Too late.'), refused(3, 'Too late.')],
        undo: { units: [{ task: task(1), ops: [] }], left: 0 },
      }),
    });
    expect(out).toContain('Priority P0: 1 changed, 2 refused.');
    expect(out).toContain('SH-2, SH-3');
    expect(out.match(/Too late\./g)).toHaveLength(1);
    expect(out).toContain('>Undo</button>');
  });

  it('error: nothing changed, the reason shows, no Undo', () => {
    const out = bar({
      selected: [task(1)],
      outcome: outcome({ refused: [refused(1, 'The master is not reachable.')] }),
    });
    expect(out).toContain('0 changed, 1 refused');
    expect(out).toContain('The master is not reachable.');
    expect(out).not.toContain('Undo');
  });
});

describe('questions', () => {
  it('Cancel and Delete name the number of tasks; finished ones stay out of the cancel count', () => {
    const tasks = [task(1), task(2), task(3, { status: 'done' })];
    const cancel = html(<BulkConfirm kind="cancel" tasks={tasks} onClose={none} onConfirm={none} />);
    expect(cancel).toContain('Cancel 2 tasks?');
    expect(cancel).toContain('1 selected task cannot be cancelled any more');
    const del = html(<BulkConfirm kind="delete" tasks={tasks} onClose={none} onConfirm={none} />);
    expect(del).toContain('Delete 3 tasks?');
    expect(del).toContain('This cannot be undone.');
  });

  it('Labels offers to remove what the tasks carry', () => {
    const out = html(
      <LabelDialog
        tasks={[task(1, { labels: ['ui'] }), task(2)]}
        labels={['ui', 'api']}
        onClose={none}
        onPick={none}
      />,
    );
    expect(out).toContain('Labels of 2 tasks');
    expect(out).toContain('Remove label ui from 1 task');
  });
});
