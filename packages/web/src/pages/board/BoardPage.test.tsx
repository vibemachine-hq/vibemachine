// Task board screen (task 63): Kanban and list views, filters in the URL, the task drawer and the create / edit dialog.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxItem, MilestoneView, Project, Run, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { milestonesKey } from '../ProjectsPage.js';
import { BoardPage } from './BoardPage.js';
import { boardKey, taskKey } from './model.js';
import { taskInboxKey, taskRunsKey } from './TaskDrawer.js';
import { TaskFormDialog } from './TaskForm.js';

const P = '01JPROJ0000000000000000001';
const M1 = '01JMILE0000000000000000001';
const now = new Date().toISOString();
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  key_prefix: 'SH',
  status: 'active',
  version: 1,
} as unknown as Project;

function task(n: number, over: Partial<Task> = {}): Task {
  return {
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
  };
}

const tasks: Task[] = [
  task(1, { title: 'Product schema', status: 'done' }),
  task(2, {
    title: 'Checkout: apply VAT per country',
    status: 'in_progress',
    priority: 0,
    milestone_id: M1,
    labels: ['payments'],
    mode: 'dev',
    depends_on: [task(1).id],
    description: 'Line one\nLine two',
    acceptance: ['VAT per EU country', 'Invoices show VAT'],
    handoff: 'Rates table added; invoice template next.',
    assumptions: ['Prices include VAT'],
    source: 'controller',
  }),
  task(3, { title: 'Cart badge stale', status: 'review', attempts: 1, owner_review: true, source: 'agent' }),
  task(4, { title: 'Імпорт показників лічильників з фото (OCR) та перевірка аномалій', status: 'blocked' }),
  task(5, { title: 'Waits for the payments project', status: 'waiting', source: 'project:01JOTHER000000000000000001' }),
  task(6, { title: 'Idea: gift cards', status: 'backlog', priority: 3 }),
  task(7, { title: 'Old idea', status: 'cancelled' }),
];

const milestone = {
  id: M1,
  key: 'M1',
  title: 'Payments',
  order: 1,
  status: 'open',
  progress: { total: 2, done: 0, cancelled: 0, open: 2 },
} as unknown as MilestoneView;

function client(extra?: (c: QueryClient) => void): QueryClient {
  const c = new QueryClient();
  c.setQueryData(boardKey(P), tasks);
  c.setQueryData(milestonesKey(P), [milestone]);
  c.setQueryData(PROJECTS_KEY, [project, { id: '01JOTHER000000000000000001', slug: 'payments', name: 'Payments' }]);
  extra?.(c);
  return c;
}

function render(path: string, c = client(), node: ReactNode = <BoardPage project={project} />) {
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('task board (task 63)', () => {
  it('Kanban: toolbar, columns by status with counts, cards with key, priority, source, flags', () => {
    const html = render('/projects/shop/board');
    for (const s of ['Kanban', 'List', 'All milestones', 'M1 Payments', 'All sources', 'All labels']) {
      expect(html).toContain(s);
    }
    expect(html).toContain('<option value="payments">payments</option>');
    expect(html).toContain('Task</button>');
    for (const s of ['backlog', 'ready', 'in progress', 'review', 'verified', 'done', 'blocked', 'waiting']) {
      expect(html).toContain(`data-status="${s.replace(' ', '_')}"`);
    }
    // Cancelled is hidden unless asked for.
    expect(html).not.toContain('data-status="cancelled"');
    expect(html).not.toContain('Old idea');
    expect(html).toContain('6 tasks');
    expect(html).toContain('Checkout: apply VAT per country');
    expect(html).toContain('Імпорт показників лічильників');
    for (const s of ['P0', 'controller', 'project:payments', 'rejected ×1', 'owner review', '#payments']) {
      expect(html).toContain(s);
    }
    expect(html).toContain('draggable="true"');
    // Phone: columns are 82vw wide and snap; the board scrolls sideways inside itself.
    expect(html).toContain('max-md:w-[82vw]');
    expect(html).toContain('snap-x');
    expect(html).toContain('overflow-x-auto');
  });

  it('task 349: phone column nav with counts, columns flex to fit the desktop width, toolbar heights match', () => {
    const html = render('/projects/shop/board');
    expect(html).toContain('aria-label="Board columns"');
    expect(html).toMatch(/In progress(<!-- -->)?<span class="font-mono">1<\/span>/);
    expect(html).toMatch(/Verified(<!-- -->)?<span class="font-mono">0<\/span>/);
    expect(html).toContain('flex-[1_1_0]');
    expect(html).toContain('min-w-[216px]');
    // + Task matches the search input height (h-8, h-10 on phones).
    expect(html).toMatch(/ml-auto inline-flex h-8 [^"]*max-md:h-10/);
  });

  it('filters from the URL narrow the board; cancelled column on request', () => {
    const html = render('/projects/shop/board?label=payments');
    expect(html).toContain('Checkout: apply VAT per country');
    expect(html).not.toContain('Cart badge stale');
    expect(html).toContain('1 of 6');
    expect(html).toContain('Clear filters');
    const withCancelled = render('/projects/shop/board?cancelled=1');
    expect(withCancelled).toContain('data-status="cancelled"');
    expect(withCancelled).toContain('Old idea');
    expect(render('/projects/shop/board?q=gift')).toContain('Idea: gift cards');
    expect(render('/projects/shop/board?q=gift')).not.toContain('Cart badge stale');
  });

  it('list view: rows in status order with status pill, priority and milestone', () => {
    const html = render('/projects/shop/board?view=list');
    expect(html).not.toContain('data-status=');
    expect(html).toContain('Updated');
    expect(html.indexOf('Idea: gift cards')).toBeLessThan(html.indexOf('Checkout: apply VAT'));
    expect(html.indexOf('Checkout: apply VAT')).toBeLessThan(html.indexOf('Product schema'));
    expect(render('/projects/shop/board?view=list&mode=test')).toContain('No task matches');
  });

  it('empty project and loading states', () => {
    const empty = new QueryClient();
    empty.setQueryData(boardKey(P), []);
    expect(render('/projects/shop/board', empty)).toContain('No tasks yet');
    expect(render('/projects/shop/board', new QueryClient())).toContain('Loading tasks');
  });

  it('?task=KEY opens the drawer: status actions, fields, acceptance, handoff, assumptions, deps, runs, commits, inbox', () => {
    const t2 = tasks[1]!;
    const run = {
      id: '01JRUN00000000000000000001',
      mode: 'dev',
      status: 'succeeded',
      model: 'claude-opus-5-5',
      created_at: now,
      started_at: now,
      commits: [{ repo: 'code', sha: 'abcdef1234567', message: 'feat: VAT rates table' }],
    } as unknown as Run;
    const item = {
      id: '01JITEM0000000000000000001',
      type: 'question',
      title: 'Which VAT source?',
      status: 'open',
    } as unknown as InboxItem;
    const html = render(
      '/projects/shop/board?task=SH-2',
      client((c) => {
        c.setQueryData(taskKey('SH-2'), t2);
        c.setQueryData(taskRunsKey(t2.id), [run]);
        c.setQueryData(taskInboxKey(t2.id), [item]);
      }),
    );
    expect(html).toContain('aria-label="Task details"');
    expect(html).toContain('w-[380px]');
    expect(html).toContain('max-md:w-full');
    // in_progress: To review, Mark done, Reopen, Block, Cancel task — no Start.
    for (const s of ['To review', 'Mark done', 'Reopen', 'Block', 'Cancel task']) expect(html).toContain(s);
    expect(html).not.toContain('>Start<');
    for (const s of [
      'Line one\nLine two',
      'VAT per EU country',
      'Invoices show VAT',
      'Rates table added; invoice template next.',
      'Prices include VAT',
      'Product schema',
      'claude-opus-5-5',
      'abcdef1',
      'feat: VAT rates table',
      'Which VAT source?',
      '/inbox?item=01JITEM0000000000000000001',
      '/projects/shop/runs/01JRUN00000000000000000001',
      'Edit task',
      'Delete task',
      'Payments',
      '0 / 3',
    ]) {
      expect(html).toContain(s);
    }
  });

  it('drawer for a blocked task offers reopen, done and cancel; deep link by key works before the fetch', () => {
    const html = render('/projects/shop/board?task=SH-4');
    expect(html).toContain('Reopen');
    expect(html).toContain('Mark done');
    expect(html).not.toContain('>Block<');
    expect(html).toContain('No handoff yet.');
  });
});

describe('task form dialog (task 63)', () => {
  const form = (t: Task | null) =>
    render(
      '/projects/shop/board',
      client(),
      <TaskFormDialog
        project={project}
        task={t}
        all={tasks}
        milestones={[milestone]}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );

  it('new task: empty fields, ready / backlog choice, Create task', () => {
    const html = form(null);
    expect(html).toContain('New task');
    expect(html).toContain('Create task');
    expect(html).toContain('Start in');
    expect(html).toContain('One criterion per line.');
    expect(html).toContain('M1 Payments');
  });

  it('edit: prefilled with keys for dependencies, no start choice, Save', () => {
    const html = form(tasks[1]!);
    expect(html).toContain('Edit SH-2');
    expect(html).toContain('value="Checkout: apply VAT per country"');
    expect(html).toContain('VAT per EU country\nInvoices show VAT');
    expect(html).toContain('value="SH-1"');
    expect(html).toContain('value="payments"');
    expect(html).toContain(`<option value="${M1}" selected="">`);
    expect(html).not.toContain('Start in');
    expect(html).toContain('>Save<');
    // Phone: the dialog fills the screen.
    expect(html).toContain('max-md:min-h-full');
  });
});
