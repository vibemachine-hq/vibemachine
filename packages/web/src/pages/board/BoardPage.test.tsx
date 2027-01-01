// Task board screen (task 63): Kanban and list views, filters in the URL, the task drawer and the create / edit dialog.
import { boardData, boardKey } from './boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxItem, MilestoneView, Project, Run, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it, vi, beforeAll } from 'vitest';
import { ApiError } from '@vibem/shared/light';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { BoardPage, FilterChips, FiltersPanel, modeNowhereIndex, movedText } from './BoardPage.js';
import { SCHEDULER_KEY } from '../../ui/scheduler.js';
import { activeFilters, NO_FILTER, parseFilter, taskKey } from './model.js';
import {
  clampDrawerWidth,
  DRAWER_DEFAULT_WIDTH,
  DRAWER_MIN_WIDTH,
  NotePrompt,
  parseDrawerWidth,
  taskInboxKey,
} from './TaskDrawer.js';
import { TaskPage } from './TaskPage.js';
import { gitLinksKey } from '../repos/Reviews.js';
import { TaskFormDialog } from './TaskForm.js';
import { taskRunsKey, taskPageHref } from './taskRuns.js';
import { milestonesKey } from '../milestones/milestonesQuery.js';
import { preloadPages } from '../../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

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
    untrusted: false,
    external_url: null,
    trust_approved_by: null,
    priority: 2,
    size: 'M',
    milestone_id: null,
    parent_id: null,
    for_task_id: null,
    allow_tasks: false,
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
  task(6, {
    title: 'Idea: gift cards',
    status: 'backlog',
    priority: 3,
    run_profile: { account: 'provider:codex', effort: 'low', allow_fallback: true },
  }),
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
  c.setQueryData(boardKey(P), boardData(tasks));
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

/** The rendered text without React's comment marks. */
const text = (html: string) => html.replaceAll('<!-- -->', '');

describe('a board without its older closed tasks (VM-3078)', () => {
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const recent = task(20, { status: 'done', done_at: now, title: 'Fresh one' });
  // Loaded because an open task depends on it, though it closed long before the first load's window.
  const dependency = task(21, { status: 'done', done_at: old, updated_at: old, title: 'Old dependency' });
  const part = (over = {}) =>
    client((c) =>
      c.setQueryData(boardKey(P), {
        ...boardData([task(1), task(7, { status: 'cancelled' }), recent, dependency]),
        complete: false,
        older: { done: 2853, cancelled: 190 },
        closedSince: now,
        ...over,
      }),
    );

  it('Kanban counts them, shows the newest and offers all', () => {
    const html = text(render('/projects/shop/board', part()));
    expect(html).toContain('2856 tasks');
    expect(html).toContain('Newest done · 1 of 2855');
    expect(html).toContain('Show all 2855');
    expect(html).toContain('Fresh one');
    expect(html).not.toContain('Old dependency');
    expect(html).not.toContain('Loading older tasks');
  });

  it('the list ends with a button for the older ones', () => {
    const html = text(render('/projects/shop/board?view=list', part()));
    expect(html).toContain('2856 tasks');
    expect(html).toContain('Show 2854 older closed tasks');
    expect(html).not.toContain('Old dependency');
  });

  it('a filter or a search says the older tasks are loading, never that nothing matches', () => {
    for (const q of ['label=none-yet', 'q=nothing-here', 'cancelled=1&view=list&label=x']) {
      const html = text(render(`/projects/shop/board?view=list&${q}`, part()));
      expect(html).toMatch(/Loading older tasks…|Searching all tasks…/);
      expect(html).not.toContain('No task matches');
    }
    // Blocked and waiting tasks are all open: nothing to wait for.
    expect(text(render('/projects/shop/board?view=list&stuck=1', part()))).toContain('No task matches');
  });

  it('a long list renders in steps', () => {
    const many = Array.from({ length: 450 }, (_, i) => task(100 + i));
    const c = client((q) => q.setQueryData(boardKey(P), boardData(many)));
    const html = text(render('/projects/shop/board?view=list', c));
    expect(html).toContain('450 tasks');
    expect(html).toContain('Show 200 more of 250');
  });
});

describe('task board (task 63)', () => {
  it('Kanban: toolbar, the four default columns with counts, cards with key, priority, source, flags', () => {
    const html = render('/projects/shop/board');
    for (const s of ['Kanban', 'List', 'Lanes', 'Milestones']) expect(html).toContain(s);
    // VM-1441: the filters sit in the Filters popover (closed), not in a row of selects.
    expect(html).not.toContain('All milestones');
    expect(html).toMatch(/aria-expanded="false" aria-controls="board-filters"[^>]*>.*Filters<\/span><\/button>/);
    expect(html).toContain('Task</span></button>');
    // Task 535: To do · In progress · Review · Done, nothing else (blocked / waiting / verified are card badges).
    const cols = [...html.matchAll(/data-column="([^"]+)"/g)].map((m) => m[1]);
    expect(cols).toEqual(['todo', 'in_progress', 'review', 'done']);
    expect(html).toContain('aria-label="To do (1)"');
    expect(html).toContain('aria-label="In progress (3)"');
    expect(html).toContain('aria-label="Review (1)"');
    expect(html).toContain('aria-label="Done (1)"');
    // Cancelled is hidden unless asked for.
    expect(html).not.toContain('data-column="cancelled"');
    expect(html).not.toContain('Old idea');
    expect(html).toContain('6 tasks');
    expect(html).toContain('Checkout: apply VAT per country');
    expect(html).toContain('Імпорт показників лічильників');
    for (const s of ['P0', 'controller', 'project:payments', 'rejected ×1', 'owner review', '#payments', '>blocked<']) {
      expect(html).toContain(s);
    }
    // The source only when it is not the owner, always in the last line (VM-2751).
    expect(html.match(/data-testid="card-source"/g)).toHaveLength(3);
    expect(html).not.toContain('>owner<');
    // Pointer drag (no HTML5 draggable), every card a focusable whole-card target with a Move to… menu.
    expect(html).not.toContain('draggable="true"');
    expect(html).toContain(`data-drag-item="${tasks[1]!.id}"`);
    expect(html).toContain('aria-label="Move SH-2 to…"');
    expect(html).toContain('aria-keyshortcuts="Enter Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown"');
    // Board settings.
    expect(html).toContain('title="Board settings"');
    // Not "Board", the name of the tab right above it (VM-2746).
    expect(html).toMatch(/title="Board settings"[^>]*>.*?>View<\/span><\/button>/);
    // VM-1913: a card with a run profile carries its badge; one without has none.
    expect(html).toContain('aria-label="Run profile: account any Codex, effort low, may fall back to another account"');
    expect(html).toContain('Codex · low');
    expect(html.match(/data-testid="run-profile-badge"/g)).toHaveLength(1);
  });

  it('VM-2057: a polite live region is on the board from the start; a finished move reads "SHO-2 moved to In progress"', () => {
    const html = render('/projects/shop/board');
    expect(html).toMatch(/<p role="status" aria-live="polite" class="sr-only" data-testid="board-moved"><\/p>/);
    expect(movedText('SHO-2', 'In progress')).toBe('SHO-2 moved to In progress');
  });

  it('VM-1441: the Filters panel holds every filter; active filters are removable chips with Clear filters', () => {
    const ms = [{ id: 'M1ID', key: 'M1', title: 'Payments' }] as unknown as MilestoneView[];
    const panel = renderToString(
      <FiltersPanel
        filter={NO_FILTER}
        set={() => {}}
        clear={() => {}}
        milestones={ms}
        labels={['payments']}
        stuck={2}
      />,
    );
    for (const s of ['All milestones', 'M1 Payments', 'All sources', 'All modes', 'All types', 'All labels'])
      expect(panel).toContain(s);
    expect(panel).toContain('<option value="payments">payments</option>');
    expect(panel).toMatch(/Blocked \/ waiting(<!-- -->)?<span class="font-mono text-tx3">2<\/span>/);
    expect(panel).not.toContain('Clear filters');
    const filter = parseFilter(new URLSearchParams('milestone=M1ID&type=bug&stuck=1&cancelled=1&q=vat'));
    expect(activeFilters(filter, new Map([['M1ID', 'M1']])).map((f) => f.text)).toEqual([
      'Milestone: M1',
      'Type: bug',
      'Blocked / waiting',
      'Cancelled shown',
    ]);
    const chips = renderToString(
      <FilterChips filter={filter} msKey={new Map([['M1ID', 'M1']])} set={() => {}} clear={() => {}} />,
    );
    expect(chips).toContain('aria-label="Remove filter Milestone: M1"');
    expect(chips).toContain('aria-label="Remove filter Cancelled shown"');
    expect(chips).toContain('Clear filters');
    expect(renderToString(<FilterChips filter={NO_FILTER} msKey={new Map()} set={() => {}} clear={() => {}} />)).toBe(
      '',
    );
  });

  it('task 535: To do holds ready, then backlog below the "Not ready yet" divider (dimmed, with the agents hint)', () => {
    const html = render('/projects/shop/board');
    const todo = html.slice(html.indexOf('data-column="todo"'), html.indexOf('data-column="in_progress"'));
    expect(todo).toContain('data-drop-zone="todo"');
    expect(todo).toContain('data-drop-zone="todo:backlog"');
    expect(todo).toContain('role="separator" title="Agents only take Ready tasks"');
    expect(todo).toContain('Not ready yet (backlog)');
    expect(todo).toContain('Nothing ready');
    // The backlog card sits below the divider, dimmed.
    expect(todo.indexOf('Idea: gift cards')).toBeGreaterThan(todo.indexOf('Not ready yet'));
    expect(todo).toContain('title="Backlog: agents only take Ready tasks"');
    expect(todo).toContain('opacity-60');
  });

  it('task 535 / VM-73: columns share the width, the page does not scroll, columns do; sticky headers, phone switcher', () => {
    const html = render('/projects/shop/board');
    expect(html).not.toContain('snap-x');
    expect(html).toContain('md:flex-[1_1_200px]');
    expect(html).toContain('md:min-w-[200px]');
    // VM-73: one row filling the rest of the page; VM-396: rows wrap (measured in the browser) only when the columns
    // do not fit — never a strip that scrolls sideways on the desktop.
    expect(html).not.toMatch(/aria-label="Task board" class="[^"]*flex-wrap/);
    expect(html).not.toContain('data-wrapped=""');
    expect(html).toContain('style="height:calc(100dvh - 14rem)"');
    expect(html).toContain(
      'aria-label="Task board" class="flex min-h-0 flex-1 items-stretch gap-3 max-md:flex-col max-md:gap-1',
    );
    expect(html).toContain('overflow-y-auto');
    // Drop zones never shrink inside the scrolling column (the overlapping cards of VM-73).
    expect(html.match(/data-drop-zone="[^"]+" aria-label="[^"]+" class="flex min-h-12 shrink-0/g)?.length).toBe(5);
    expect(html).toContain('sticky top-0');
    expect(html).toContain('aria-label="Collapse To do"');
    // Phone: one column at a time — a segmented switcher with counts; the first column with cards is shown.
    expect(html).toContain('role="tablist" aria-label="Board columns"');
    expect(html).toMatch(/aria-selected="true"[^>]*>To do(<!-- -->)?<span class="font-mono text-tx3">1<\/span>/);
    expect(html).toMatch(/aria-selected="false"[^>]*>In progress(<!-- -->)?<span class="font-mono text-tx3">3<\/span>/);
    // Phones show every group in one column (VM-1628): none is hidden.
    const tag = (label: string) => {
      const at = html.indexOf(`aria-label="${label}"`);
      return html.slice(at, html.indexOf('>', at));
    };
    expect(tag('In progress (3)')).not.toContain('max-md:hidden');
    expect(tag('To do (1)')).not.toContain('max-md:hidden');
    // + Task matches the search input height (h-8; a 40 px icon button on phones, VM-1441).
    expect(html).toMatch(/inline-flex h-8 [^"]*max-md:size-10 max-md:px-0"><svg[^]*?Task<\/span><\/button>/);
    // VM-73, VM-1441: the filters fold behind a Filters button at every width (the board keeps the screen height).
    expect(html).toContain('aria-expanded="false" aria-controls="board-filters"');
    expect(html).not.toContain('id="board-filters"');
  });

  it('task 535: Classic column set, compact cards and collapsed columns come from the stored board settings', () => {
    vi.stubGlobal('localStorage', {
      getItem: (k: string) =>
        k === 'vm-board' ? JSON.stringify({ columns: 'classic', density: 'compact', collapsed: ['done'] }) : null,
      setItem: () => {},
    });
    try {
      const html = render('/projects/shop/board');
      const cols = [...html.matchAll(/data-column="([^"]+)"/g)].map((m) => m[1]);
      expect(cols).toEqual(['backlog', 'ready', 'in_progress', 'review', 'verified', 'done', 'blocked', 'waiting']);
      expect(html).toContain('aria-label="Done (1), collapsed"');
      expect(html).toContain('aria-label="Expand Done"');
      expect(html).not.toContain('Product schema');
      expect(html).toContain('data-density="compact"');
      expect(html).not.toContain('data-density="comfortable"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('filters from the URL narrow the board; blocked / waiting chip; cancelled column on request', () => {
    const html = render('/projects/shop/board?label=payments');
    expect(html).toContain('Checkout: apply VAT per country');
    expect(html).not.toContain('Cart badge stale');
    expect(html).toContain('1 of 6');
    expect(html).toContain('Clear filters');
    const stuck = render('/projects/shop/board?stuck=1');
    expect(stuck).toContain('Імпорт показників лічильників');
    expect(stuck).toContain('Waits for the payments project');
    expect(stuck).not.toContain('Checkout: apply VAT per country');
    expect(stuck).toContain('2 of 6');
    const withCancelled = render('/projects/shop/board?cancelled=1');
    expect(withCancelled).toContain('data-column="cancelled"');
    expect(withCancelled).toContain('Old idea');
    expect(render('/projects/shop/board?q=gift')).toContain('Idea: gift cards');
    expect(render('/projects/shop/board?q=gift')).not.toContain('Cart badge stale');
  });

  it('task 535, VM-1441: Done shows the last seven days, newest first, with Show all', () => {
    // Shipped 11 an hour ago, each one a day earlier: 0…5 are older than seven days.
    const many = Array.from({ length: 12 }, (_, i) =>
      task(100 + i, {
        title: `Shipped ${i}`,
        status: 'done',
        done_at: new Date(Date.now() - 3_600_000 - (11 - i) * 86_400_000).toISOString(),
      }),
    );
    const c = client((q) =>
      q.setQueryData(boardKey(P), boardData([...tasks.filter((t) => t.status !== 'done'), ...many])),
    );
    const html = render('/projects/shop/board', c);
    expect(html).toContain('aria-label="Done (12)"');
    expect(html).toContain('Done in the last 7 days · 7 of 12');
    expect(html).toContain('Show all 12');
    expect(html).toContain('Shipped 11');
    expect(html).toContain('Shipped 5<');
    expect(html).not.toContain('Shipped 4<');
    expect(html.indexOf('Shipped 11')).toBeLessThan(html.indexOf('Shipped 10'));
  });

  it('review column carries verified cards with a badge', () => {
    const c = client((q) =>
      q.setQueryData(
        boardKey(P),
        boardData([...tasks, task(8, { title: 'Owner checked', status: 'verified', owner_review: true })]),
      ),
    );
    const html = render('/projects/shop/board', c);
    const review = html.slice(html.indexOf('data-column="review"'), html.indexOf('data-column="done"'));
    expect(review).toContain('Owner checked');
    expect(review).toContain('>verified<');
  });

  it('list view: sortable headers (newest update first by default, VM-1015), status pill, priority and milestone', () => {
    const html = render('/projects/shop/board?view=list');
    expect(html).not.toContain('data-column=');
    expect(html).toContain('Updated');
    expect(html).toMatch(/data-sort="desc"><button[^>]*>Updated/);
    // ?sort=status: live work first, done last (VM-1015).
    const byStatus = render('/projects/shop/board?view=list&sort=status');
    expect(byStatus).toMatch(/data-sort="asc"><button[^>]*>Status/);
    expect(byStatus.indexOf('Checkout: apply VAT')).toBeLessThan(byStatus.indexOf('Idea: gift cards'));
    expect(byStatus.indexOf('Idea: gift cards')).toBeLessThan(byStatus.indexOf('Product schema'));
    expect(render('/projects/shop/board?view=list&mode=test')).toContain('No task matches');
    // VM-2825: a check box per row and one for all shown (the filter applies); no action bar before one is ticked.
    expect(html).toContain('aria-label="Select SH-2"');
    expect(html).toContain('aria-label="Select all 6 shown tasks"');
    expect(html).not.toContain('task-bulk-bar');
  });

  it('empty project and loading states', () => {
    const empty = new QueryClient();
    empty.setQueryData(boardKey(P), boardData([]));
    // No task (VM-2742): the view switch and the message with the one + Task; no search, filters or count.
    for (const path of ['/projects/shop/board', '/projects/shop/board?view=list']) {
      const html = render(path, empty);
      expect(html).toContain('No tasks yet');
      expect(html).toContain('aria-label="View"');
      expect(html).not.toContain('aria-label="Search tasks"');
      expect(html).not.toContain('0 tasks');
      expect(html).not.toContain('title="Filters"');
      expect(html.match(/<\/svg>(?: |<!-- -->)*(?:<span[^>]*>)?Task</g)).toHaveLength(1);
    }
    // A search or filter from a link keeps the toolbar, so it can be cleared.
    expect(render('/projects/shop/board?q=vat', empty)).toContain('aria-label="Search tasks"');
    expect(render('/projects/shop/board?mode=test', empty)).toContain('title="Filters"');
    expect(render('/projects/shop/board', new QueryClient())).toContain('data-testid="skeleton"');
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
    // Resizable on desktop (VM-1017): the remembered width (none = 380 px) and the edge; a separate window link.
    expect(html).toContain('w-[var(--drawer-w,380px)]');
    expect(html).toContain('--drawer-w:380px');
    expect(html).toContain('aria-label="Resize task panel"');
    expect(html).toContain('max-md:w-full');
    expect(html).toMatch(
      /href="\/projects\/shop\/tasks\/SH-2" target="_blank"[^>]*aria-label="Open in a separate window"/,
    );
    // in_progress: Mark done; To review, Reopen, Block and Cancel task sit behind ⋯ (VM-2755) — no Start.
    for (const s of ['>Mark done<', 'aria-label="More actions"']) expect(html).toContain(s);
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
      'Payments',
    ]) {
      expect(html).toContain(s);
    }
  });

  it('VM-844: an untrusted task shows the Trust row with its source link and whether it is approved', () => {
    const url = 'https://gitea.example.com/acme/shop/issues/7';
    const t3 = task(3, { status: 'backlog', source: 'external:gitea', untrusted: true, external_url: url });
    let html = render(
      '/projects/shop/board?task=SH-3',
      client((c) => c.setQueryData(taskKey('SH-3'), t3)),
    );
    expect(html).toContain('data-testid="task-untrusted"');
    expect(html).toContain(`href="${url}"`);
    expect(html).toContain('needs approval: moving it to ready approves it');
    const approved = { ...t3, status: 'ready' as const, trust_approved_by: 'owner' };
    html = render(
      '/projects/shop/board?task=SH-3',
      client((c) => c.setQueryData(taskKey('SH-3'), approved)),
    );
    expect(html).toContain('approved by owner');
    // A trusted task has no Trust row.
    html = render(
      '/projects/shop/board?task=SH-2',
      client((c) => c.setQueryData(taskKey('SH-2'), tasks[1]!)),
    );
    expect(html).not.toContain('data-testid="task-untrusted"');
  });

  it('VM-775: a task waiting on its pull request links it and lists its PR with the state', () => {
    const url = 'https://gitea.example.com/vibem/shop/pulls/12';
    const t3 = task(3, { status: 'waiting', waiting_on: url });
    const html = render(
      '/projects/shop/board?task=SH-3',
      client((c) => {
        c.setQueryData(boardKey(P), boardData([...tasks.filter((t) => t.key !== 'SH-3'), t3]));
        c.setQueryData(taskKey('SH-3'), t3);
        c.setQueryData(gitLinksKey(P, t3.id), [
          { id: 'L1', kind: 'pull_request', number: 12, url, title: 'SH-3: Task 3', state: 'open', task_ids: [t3.id] },
        ]);
      }),
    );
    expect(html).toContain(`href="${url}"`);
    expect(html).toContain('data-testid="task-git-links"');
    expect(html).toContain('SH-3: Task 3');
    expect(html).toContain('>open</span>');
  });

  // VM-2076: a task deleted elsewhere (its fetch answered 404) is shown as deleted, with no actions, and not fetched
  // again on every live event, even while the board list still holds the old copy.
  it('drawer of a task deleted elsewhere says so and offers no actions', async () => {
    const c = client((qc) => qc.setQueryData(taskKey('SH-2'), tasks[1]!));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const query = c.getQueryCache().find({ queryKey: taskKey('SH-2') })!;
      query.setState({
        status: 'error',
        error: new ApiError(404, 'not_found', 'task SH-2 not found'),
        data: undefined,
      });
      const html = render('/projects/shop/board?task=SH-2', c);
      expect(html).toContain('Task deleted');
      expect(html.replace(/<!-- -->/g, '')).toContain(
        `SH-2</span> · ${tasks[1]!.title} was deleted; it is no longer in Shop.`,
      );
      for (const action of ['Mark done', '>Start<', 'Cancel task', 'Start a run…']) {
        expect(html).not.toContain(action);
      }
      await c.invalidateQueries({ queryKey: taskKey('SH-2') });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('drawer for a blocked task offers Mark done, the rest behind ⋯ (VM-2755); deep link by key works before the fetch', () => {
    const html = render('/projects/shop/board?task=SH-4');
    expect(html).toContain('>Mark done<');
    expect(html).toContain('aria-label="More actions"');
    for (const s of ['>Reopen<', '>Block<', '>Cancel task<']) expect(html).not.toContain(s);
    expect(html).toContain('No handoff yet.');
  });
});

describe('ready tasks of a mode no node runs (VM-770)', () => {
  const status = (types: string[] | null) => ({
    enabled: true,
    setting: 'on',
    locked_by: null,
    reason: null,
    projects: [
      {
        project_id: P,
        slug: 'shop',
        state: 'waiting',
        reason: 'x',
        side: [
          {
            mode: 'design',
            state: 'waiting',
            reason: 'design run: no node can take the run',
            runs: 0,
            ...(types ? { nowhere: { reason: 'no node allows design runs', types } } : {}),
          },
        ],
      },
    ],
  });

  it('indexes the side modes no node allows by task type', () => {
    expect([...modeNowhereIndex(status(['design']) as never, P)]).toEqual([['design', 'no node runs design tasks']]);
    expect(modeNowhereIndex(status(null) as never, P).size).toBe(0);
    expect(modeNowhereIndex(status(['design']) as never, 'other').size).toBe(0);
    expect(modeNowhereIndex(undefined, P).size).toBe(0);
  });

  it('a ready card of such a type warns with a link to the nodes; other statuses and types do not', () => {
    const c = client((q) => {
      q.setQueryData(
        boardKey(P),
        boardData([
          task(10, { title: 'Draw the checkout', type: 'design' }),
          task(11, { title: 'Draw the cart', type: 'design', status: 'backlog' }),
          task(12, { title: 'Plain feature' }),
        ]),
      );
      q.setQueryData(SCHEDULER_KEY, status(['design']));
    });
    const html = render('/projects/shop/board', c);
    const warnings = [...html.matchAll(/data-testid="mode-nowhere"/g)];
    expect(warnings).toHaveLength(1);
    expect(html).toContain('href="/nodes"');
    expect(html).toContain('no node runs design tasks');
    const card = html.slice(html.indexOf('aria-label="SH-10 Draw the checkout"'));
    expect(card.slice(0, card.indexOf('</article>'))).toContain('no node runs design tasks');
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
        openMore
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
    expect(html).toContain('>Checkout: apply VAT per country</textarea>');
    expect(html).toContain('VAT per EU country\nInvoices show VAT');
    expect(html).toContain('value="SH-1"');
    expect(html).toContain('value="payments"');
    expect(html).toContain(`<option value="${M1}" selected="">`);
    expect(html).not.toContain('Start in');
    expect(html).toContain('>Save<');
    // Phone: the dialog fills the screen.
    expect(html).toContain('max-md:h-full');
  });
});

describe('task drawer width and the standalone task page (VM-1017)', () => {
  it('keeps the width between the minimum and the room the board needs; bad stored values fall back', () => {
    expect(parseDrawerWidth(null)).toBe(DRAWER_DEFAULT_WIDTH);
    expect(parseDrawerWidth('abc')).toBe(DRAWER_DEFAULT_WIDTH);
    expect(parseDrawerWidth('-5')).toBe(DRAWER_DEFAULT_WIDTH);
    expect(parseDrawerWidth('612')).toBe(612);
    expect(clampDrawerWidth(612, 1280)).toBe(612);
    expect(clampDrawerWidth(100, 1280)).toBe(DRAWER_MIN_WIDTH);
    // 1280 px window: the board keeps 240 px.
    expect(clampDrawerWidth(5000, 1280)).toBe(1040);
    // Never above 1200 px, never below the minimum even in a narrow window.
    expect(clampDrawerWidth(5000, 3000)).toBe(1200);
    expect(clampDrawerWidth(500, 400)).toBe(DRAWER_MIN_WIDTH);
    expect(taskPageHref(project, 'SH-2')).toBe('/projects/shop/tasks/SH-2');
  });

  it('the task page shows the drawer content in the page, with Board back link and Edit', () => {
    const t2 = tasks[1]!;
    const html = render(
      '/projects/shop/tasks/SH-2',
      client((c) => {
        c.setQueryData(taskKey('SH-2'), t2);
        c.setQueryData(taskRunsKey(t2.id), []);
        c.setQueryData(taskInboxKey(t2.id), []);
      }),
      <TaskPage project={project} taskRef="SH-2" />,
    );
    expect(html).toContain('aria-label="Task page"');
    expect(html).not.toContain('aria-label="Task details"');
    expect(html).toContain('href="/projects/shop/board?task=SH-2"');
    expect(html).toContain('aria-label="Edit task"');
    for (const s of ['Checkout: apply VAT per country', 'VAT per EU country', 'Rates table added', 'Mark done']) {
      expect(html).toContain(s);
    }
  });

  it("shows why the task's run profile keeps it waiting (VM-1911)", () => {
    const t2 = {
      ...tasks[1]!,
      run_wait: { reason: 'task SH-2 waits: account claude-b (task SH-2 run profile) cannot take the run', since: now },
    };
    const html = render(
      '/projects/shop/tasks/SH-2',
      client((c) => {
        c.setQueryData(taskKey('SH-2'), t2);
        c.setQueryData(taskRunsKey(t2.id), []);
        c.setQueryData(taskInboxKey(t2.id), []);
      }),
      <TaskPage project={project} taskRef="SH-2" />,
    );
    expect(html).toContain('Run waits');
    expect(html).toMatch(/data-testid="task-run-wait">task SH-2 waits: account claude-b/);
  });

  it('a task in review: the done button says it skips the test run, and why it still waits for one shows (VM-3175)', () => {
    const page = (over: Partial<Task>) => {
      const t2 = { ...tasks[1]!, status: 'review' as const, ...over };
      return render(
        '/projects/shop/tasks/SH-2',
        client((c) => {
          c.setQueryData(taskKey('SH-2'), t2);
          c.setQueryData(taskRunsKey(t2.id), []);
          c.setQueryData(taskInboxKey(t2.id), []);
        }),
        <TaskPage project={project} taskRef="SH-2" />,
      );
    };
    const html = page({ test_run_reason: 'run 01J changed more than documents: code:src/a.ts' });
    expect(html).toContain('>Done without a test run<');
    expect(html).not.toContain('>Mark done<');
    expect(html).toMatch(/data-testid="task-test-run-reason">.*changed more than documents: code:src\/a\.ts/);
    expect(page({})).not.toContain('task-test-run-reason');
    // A design waits for its own review, not for a test run.
    expect(page({ type: 'design' })).toContain('>Mark done<');
  });

  it('an unknown task is an empty state with a way back to the board', () => {
    const html = render('/projects/shop/tasks/SH-404', client(), <TaskPage project={project} taskRef="SH-404" />);
    expect(html).toContain('SH-404');
    expect(html).toContain('Loading…');
  });
});

describe('NotePrompt', () => {
  const prompt = (props: { busy?: boolean; error?: string | null }) =>
    render(
      '/projects/shop/board',
      client(),
      <NotePrompt task={tasks[1]!} action="block" onCancel={() => {}} onConfirm={() => {}} {...props} />,
    );

  it('shows why the action failed and can be sent again; while it is on its way it cannot (VM-2721)', () => {
    const failed = prompt({ error: 'Stale version: expected 1, current is 2.' });
    expect(failed).toMatch(/role="alert"[^>]*>Stale version: expected 1, current is 2\./);
    expect(failed).not.toContain('disabled=""');
    const busy = prompt({ busy: true });
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*>Block<\/button>/);
    expect(busy).not.toContain('role="alert"');
  });
});
