// Milestones screen (task 64): cards with progress and acceptance, the current milestone, the drawer (`?m=`) with
// tasks linking to the Board's task drawer, the form dialog and the empty state.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MilestoneView, Project, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { boardKey } from '../board/model.js';
import { milestonesKey } from '../ProjectsPage.js';
import { HIDE_FINISHED_KEY, MilestoneFormDialog, MilestonesPage } from './MilestonesPage.js';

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

const t = (n: number, status: Task['status'], milestone_id: string | null, title = `Task ${n}`) =>
  ({ id: `01JTASK${String(n).padStart(19, '0')}`, key: `SH-${n}`, title, status, milestone_id, priority: 2 }) as Task;

const tasks = [
  t(1, 'done', M1.id),
  t(2, 'done', M1.id),
  t(3, 'done', M2.id),
  t(4, 'in_progress', M2.id, 'Checkout: apply VAT'),
  t(5, 'blocked', M2.id),
  t(6, 'cancelled', M2.id),
  t(7, 'ready', null),
];

function client(milestones: MilestoneView[] = [M1, M2, M3]): QueryClient {
  const c = new QueryClient();
  c.setQueryData(milestonesKey(P), milestones);
  c.setQueryData(boardKey(P), tasks);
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
  it('lists milestones in order with progress, status breakdown, acceptance and check meta', () => {
    const html = render('/projects/shop/milestones');
    for (const s of ['Done', 'In progress', 'Blocked', 'To do', '3 milestones', 'Milestone</button>']) {
      expect(html).toContain(s.replace('</button>', ''));
    }
    // By progress (VM-1016): M2 (1/3) before M3 (0/0); the finished M1 last.
    expect(html.indexOf('Оплата')).toBeLessThan(html.indexOf('Launch'));
    expect(html.indexOf('Launch')).toBeLessThan(html.indexOf('Catalogue'));
    // M2: 1 of 3 counted (one cancelled), the current one.
    expect(html).toContain('1/3');
    expect(html).toContain('33%');
    expect(html).toMatch(/aria-label="M2 [^"]*" data-current="true"/);
    expect(html.match(/data-current="true"/g)).toHaveLength(1);
    expect(html).toContain('1 in progress · 1 blocked');
    expect(html).toContain('Products list · Search');
    expect(html).toContain('Checked by');
    expect(html).toContain('/projects/shop/runs/01JRUN00000000000000000001');
    expect(html).toContain('Acceptance not checked yet');
    expect(html).toContain('No acceptance criteria.');
    // Tasks → board filtered by the milestone; the move arrows only in plan order.
    expect(html).toContain(`/projects/shop/board?milestone=${M2.id}`);
    expect(html).not.toContain('aria-label="Move M2 up"');
    // The task without a milestone.
    expect(html).toContain('1 task has no milestone');
    expect(html).toContain('/projects/shop/board?milestone=none');
  });

  it('plan order keeps the arrows; they never cross from open to finished (VM-1016)', () => {
    const html = render('/projects/shop/milestones?sort=order');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Plan order/);
    expect(html.indexOf('Оплата')).toBeLessThan(html.indexOf('Launch'));
    expect(html.indexOf('Launch')).toBeLessThan(html.indexOf('Catalogue'));
    expect(html).toMatch(/aria-label="Move M2 up"[^>]*disabled=""/);
    expect(html).toMatch(/aria-label="Move M3 down"[^>]*disabled=""/);
    expect(html).not.toMatch(/aria-label="Move M3 up"[^>]*disabled=""/);
    // M1 is the only finished one: it moves neither way.
    expect(html).toMatch(/aria-label="Move M1 up"[^>]*disabled=""/);
    expect(html).toMatch(/aria-label="Move M1 down"[^>]*disabled=""/);
  });

  it('Hide finished: remembered in this browser, the finished ones leave the list with a Show link (VM-1016)', () => {
    const store = new Map<string, string>();
    const ls = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
    const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true });
    try {
      const shown = render('/projects/shop/milestones');
      expect(shown).toContain('Hide finished (1)');
      expect(shown).toMatch(/role="switch" aria-checked="false" aria-label="Hide finished milestones"/);
      expect(shown).toContain('Catalogue');
      store.set(HIDE_FINISHED_KEY, '1');
      const hidden = render('/projects/shop/milestones');
      expect(hidden).toMatch(/role="switch" aria-checked="true" aria-label="Hide finished milestones"/);
      expect(hidden).not.toContain('Catalogue');
      expect(hidden).toContain('Оплата');
      expect(hidden).toContain('1 finished milestone hidden');
    } finally {
      if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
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
    expect(html).toContain('Check passed');
    expect(html).toContain('Check failed');
    expect(html).toContain('Tasks (4)');
    expect(html).toContain('/projects/shop/board?task=SH-4');
    expect(html.indexOf('SH-4')).toBeLessThan(html.indexOf('SH-3'));
    expect(html).toContain('Done when every task');
    expect(html).toContain('Delete milestone');
    expect(render('/projects/shop/milestones?m=M9')).toContain('Milestone M9 not found.');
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
