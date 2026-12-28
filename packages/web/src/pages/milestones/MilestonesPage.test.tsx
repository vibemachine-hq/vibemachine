// Board › Milestones (task 64, VM-1443): the grouped table with the current milestone first and expanded, the
// Check… action on a milestone with nothing left, the drawer (`?m=`) with tasks linking to the Board's task drawer, the
// form dialog and the empty state.
import { boardData, boardKey } from '../board/boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MilestoneView, Project, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { MilestoneFormDialog, MilestonesPage } from './MilestonesPage.js';
import { milestonesKey } from './milestonesQuery.js';

const P = '01JPROJ0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;

function ms(n: number, over: Partial<MilestoneView> = {}): MilestoneView {
  return {
    id: `01JMILE${String(n).padStart(19, '0')}`,
    version: 1,
    project_id: P,
    key: `M${n}`,
    title: `Milestone ${n}`,
    acceptance: [],
    order: n,
    status: 'open',
    checked: null,
    failed_check: null,
    progress: { total: 0, done: 0, cancelled: 0, open: 0 },
    ...over,
  };
}

const M1 = ms(1, {
  title: 'Catalogue',
  status: 'done',
  acceptance: ['Products list', 'Search'],
  checked: { at: new Date().toISOString(), by: 'run:01JRUN00000000000000000001', note: 'all green' },
  progress: { total: 2, done: 2, cancelled: 0, open: 0 },
});
const M2 = ms(2, {
  title: 'Оплата та доставка: інтеграція з Новою Поштою і LiqPay',
  acceptance: ['VAT per EU country'],
  progress: { total: 4, done: 1, cancelled: 1, open: 2 },
});
const M3 = ms(3, { title: 'Launch' });
const M4 = ms(4, {
  title: 'Shipping labels',
  acceptance: ['Labels print'],
  progress: { total: 1, done: 1, cancelled: 0, open: 0 },
});

const t = (n: number, status: Task['status'], milestone_id: string | null, title = `Task ${n}`) =>
  ({
    id: `01JTASK${String(n).padStart(19, '0')}`,
    key: `SH-${n}`,
    title,
    status,
    milestone_id,
    priority: 2,
    depends_on: [],
  }) as unknown as Task;

const tasks = [
  t(1, 'done', M1.id),
  t(2, 'done', M1.id),
  t(3, 'done', M2.id),
  t(4, 'in_progress', M2.id, 'Checkout: apply VAT'),
  t(5, 'blocked', M2.id),
  t(6, 'cancelled', M2.id),
  t(7, 'ready', null),
  t(8, 'done', M4.id),
];

function client(milestones: MilestoneView[] = [M1, M2, M3, M4]): QueryClient {
  const c = new QueryClient();
  c.setQueryData(milestonesKey(P), milestones);
  c.setQueryData(boardKey(P), boardData(tasks));
  return c;
}

function render(path: string, c = client(), node: ReactNode = <MilestonesPage project={project} />) {
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('milestones screen (task 64)', () => {
  it('groups the table: Current first and expanded, Open, Nothing left with Check…, Done collapsed (VM-1443)', () => {
    const html = render('/projects/shop/board?view=milestones');
    const at = (s: string) => html.indexOf(s);
    // Groups in order; M2 (1 of 3 counted, one cancelled) is current, M3 has no tasks yet, M4 waits for its check.
    for (const [a, b] of [
      ['data-group="Current"', 'data-group="Open, work left"'],
      ['data-group="Open, work left"', 'data-group="Nothing left — check acceptance"'],
      ['data-group="Nothing left — check acceptance"', 'data-group="Done"'],
      ['Оплата', 'Launch'],
      ['Launch', 'Shipping labels'],
    ] as const) {
      expect(at(a)).toBeGreaterThan(-1);
      expect(at(a)).toBeLessThan(at(b));
    }
    expect(html).toMatch(/aria-label="M2 [^"]*" data-current="true"/);
    expect(html.match(/data-current="true"/g)).toHaveLength(1);
    expect(html).toContain('1/3');
    expect(html).toContain('1 in progress · 1 blocked');
    expect(html).toContain('no tasks yet');
    expect(html).toContain('nothing left · acceptance not checked');
    expect(html).toContain('Check…');
    // The current one is expanded in place: acceptance, Tasks (board filtered), Details, Check acceptance….
    expect(html.match(/data-testid="milestone-expanded"/g)).toHaveLength(1);
    expect(html).toContain('VAT per EU country');
    expect(html).toContain('Acceptance not checked yet');
    expect(html).toContain(`/projects/shop/board?milestone=${M2.id}`);
    expect(html).toContain('Tasks · 2 open');
    expect(html).toContain('Check acceptance…');
    // Done is collapsed: M1 is counted but not listed.
    expect(html).not.toContain('Catalogue');
    expect(html).toMatch(/aria-expanded="false"[^>]*>.*Done/);
    // Plan order is the default sort; the graph is one button away.
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Plan order/);
    expect(html).toContain('Dependency graph');
    expect(html).toContain('plan order · drag to reorder');
    // The task without a milestone.
    expect(html).toContain('1 task has no milestone');
    expect(html).toContain('/projects/shop/board?milestone=none');
  });

  it('Progress sorts inside the groups and turns the drag off; ?graph=1 swaps the table for the graph', () => {
    const html = render('/projects/shop/board?view=milestones&msort=progress');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Progress/);
    expect(html).not.toContain('drag to reorder');
    const graph = render('/projects/shop/board?view=milestones&graph=1');
    expect(graph).toContain('Back to the table');
    expect(graph).not.toContain('data-group="Current"');
  });

  it('segmented bar widths follow the task statuses', () => {
    const html = render('/projects/shop/milestones');
    const m2 = html.slice(html.indexOf('aria-label="M2 progress"'));
    expect(m2).toMatch(/data-segment="done"[^>]*width:33\.3/);
    expect(m2).toMatch(/data-segment="in_progress"[^>]*width:33\.3/);
  });

  it('?m=M2 opens the drawer with acceptance, check actions and tasks linked to the board drawer', () => {
    const html = render('/projects/shop/milestones?m=m2');
    expect(html).toContain('aria-label="Milestone details"');
    expect(html).toContain('VAT per EU country');
    expect(html).toContain('Check acceptance…');
    expect(html).toContain('Tasks (4)');
    expect(html).toContain('/projects/shop/board?task=SH-4');
    expect(html.indexOf('SH-4')).toBeLessThan(html.indexOf('SH-3'));
    expect(html).toContain('Done when every task');
    expect(html).toContain('Delete milestone');
    expect(render('/projects/shop/milestones?m=M9')).toContain('Milestone M9 not found.');
  });

  it('a failed check shows when, by whom and with which note, in the row and the drawer (VM-2602)', () => {
    const failed_check = {
      at: new Date().toISOString(),
      by: 'run:01JRUN00000000000000000001',
      note: 'Export misses VAT',
    };
    const c = client([
      { ...M2, failed_check },
      { ...M4, failed_check },
    ]);
    const row = render('/projects/shop/board?view=milestones', c);
    expect(row).toContain('last check failed · 1 in progress · 1 blocked');
    expect(row).toContain('nothing left · last check failed');
    const drawer = render('/projects/shop/milestones?m=m2', c);
    for (const html of [row, drawer.slice(drawer.indexOf('aria-label="Milestone details"'))]) {
      expect(html).toContain('Last check failed');
      expect(html).toContain('/projects/shop/runs/01JRUN00000000000000000001');
      expect(html).toContain('Export misses VAT');
      expect(html).not.toContain('Acceptance not checked yet');
    }
  });

  it('empty state and loading', () => {
    expect(render('/projects/shop/milestones', client([]))).toContain('No milestones yet');
    expect(render('/projects/shop/milestones', new QueryClient())).toContain('Loading milestones');
  });

  it('form dialog: new with an optional key; edit warns that new criteria clear the check', () => {
    const noop = () => {};
    const create = render(
      '/',
      client(),
      <MilestoneFormDialog project={project} milestone={null} all={[M1, M2]} onClose={noop} onSaved={noop} />,
    );
    expect(create).toContain('New milestone');
    expect(create).toContain('empty = M3');
    expect(create).toContain('Create milestone');
    const edit = render(
      '/',
      client(),
      <MilestoneFormDialog project={project} milestone={M1} all={[M1, M2]} onClose={noop} onSaved={noop} />,
    );
    expect(edit).toContain('Edit M1');
    expect(edit).toContain('Changing them clears the last check');
    expect(edit).not.toContain('empty = ');
  });
});
