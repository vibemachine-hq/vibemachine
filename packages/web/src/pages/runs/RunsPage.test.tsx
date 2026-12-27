// Runs list in both interface modes (VM-2200, research VM-2180 page C): simple mode says what each run worked on and
// leaves out the analytics panels, the mode filter and the accounting columns; expert keeps them all.
import { boardData, boardKey } from '../board/boardData.js';
import type { QueryClient } from '@tanstack/react-query';
import type { Project, Run, Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { renderBothModes } from '../../ui/renderModes.js';
import { RUN_LIST_COLUMNS, runHoverText, runListColumns, runListParts, runsListKey, runTaskRef } from './model.js';
import { cardSortKeys, narrowColumns, RunsPage, tableFit } from './RunsPage.js';

const P = '01JPROJ0000000000000000001';
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  status: 'active',
  version: 1,
  kind: 'product',
} as unknown as Project;
const T1 = '01JTASK0000000000000000001';
const T2 = '01JTASK0000000000000000002';
const now = new Date().toISOString();
const run = (id: string, over: Partial<Run> = {}) =>
  ({
    id,
    project_id: P,
    mode: 'dev',
    status: 'succeeded',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    reason: null,
    created_at: now,
    started_at: now,
    ended_at: now,
    usage: { input: 48_000, output: 9_600, cache_read: 0, cache_write: 0, cost_usd: 0.96 },
    node_id: null,
    account_id: null,
    task_ids: [],
    branches: {},
    commits: [],
    takeover: false,
    lane_id: null,
    resources: { limits: { memory_mb: 3072, cpus: 2 } },
    ...over,
  }) as unknown as Run;

const runs = [
  run('01JRUN00000000000000AAAAAA', {
    task_ids: [T1, T2],
    commits: [{ repo: 'workspace', sha: 'abcdef1234567', message: 'feat: vat' }],
  } as Partial<Run>),
  run('01JRUN00000000000000BBBBBB', { mode: 'controller', status: 'idle' }),
];
const tasks = [
  { id: T1, key: 'SHO-1', title: 'Checkout: apply VAT per country' },
  { id: T2, key: 'SHO-2', title: 'Cart badge' },
] as Task[];

const seed = (c: QueryClient) => {
  c.setQueryData(runsListKey(P, { group: 'all', mode: null }), {
    pages: [{ items: runs, next_cursor: null }],
    pageParams: [undefined],
  });
  c.setQueryData(boardKey(P), boardData(tasks));
};

describe('runs list deciders (VM-2200)', () => {
  it('columns and parts per mode', () => {
    expect(runListColumns('expert')).toEqual(RUN_LIST_COLUMNS);
    expect(runListColumns('simple')).toEqual(['run', 'status', 'time', 'duration']);
    expect(Object.values(runListParts('expert')).every(Boolean)).toBe(true);
    expect(Object.values(runListParts('simple')).some(Boolean)).toBe(false);
  });

  it('the first known task and how many more; null without one; the hover text names node, account and cost', () => {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    expect(runTaskRef(runs[0]!, byId)).toEqual({ key: 'SHO-1', title: 'Checkout: apply VAT per country', more: 1 });
    expect(runTaskRef(runs[1]!, byId)).toBeNull();
    expect(runTaskRef({ task_ids: ['gone', T2] }, byId)).toEqual({ key: 'SHO-2', title: 'Cart badge', more: 1 });
    expect(runHoverText(runs[0]!, 'pi5-master', 'claude-max')).toBe('run 00aaaaaa · pi5-master · claude-max · $0.96');
  });
});

describe('RunsPage in both modes (VM-2200)', () => {
  const { simple, expert } = renderBothModes(<RunsPage project={project} />, {
    location: '/projects/shop/runs',
    seed,
  });

  it('simple mode hides the panels, the mode filter and the accounting columns; expert keeps them', () => {
    for (const s of [
      'data-testid="cycle-metrics"',
      'data-testid="model-scorecard"',
      'data-testid="flaky-tests"',
      'data-testid="failures"',
      'aria-label="Mode"',
      'All modes',
      '>Node · account<',
      '>Model<',
      '>Tasks<',
      '>Tokens<',
      '>Cost<',
      'claude-opus-5-5',
      '48k / 9.6k',
      '>1c<',
    ]) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    for (const s of ['>Run<', '>Status<', '>Started<', '>Duration<']) {
      expect(expert, s).toContain(s);
      expect(simple, s).toContain(s);
    }
  });

  it('the statistics stand below the runs, the task title above the run id, and the open runs are Live (VM-2757)', () => {
    expect(expert.indexOf('data-testid="cycle-metrics"')).toBeGreaterThan(expert.lastIndexOf('data-run-id='));
    for (const html of [simple, expert]) {
      const row = html.slice(html.indexOf('data-run-id='), html.indexOf('</tr>', html.indexOf('data-run-id=')));
      expect(row.indexOf('Checkout: apply VAT per country')).toBeLessThan(row.indexOf('data-row-link'));
      expect(html).toContain('>Live<');
      expect(html).not.toContain('>Active<');
    }
  });

  it('both modes name the first task as a link with "+1 more"; simple mode words the mode pill', () => {
    for (const html of [simple, expert]) {
      expect(html).toContain('data-testid="run-task"');
      expect(html).toContain('href="/projects/shop/board?task=SHO-1"');
      expect(html).toContain('Checkout: apply VAT per country');
      expect(html).toContain('+1 more');
    }
    expect(expert).toMatch(/>dev<\/span>/);
    expect(simple).toMatch(/>Build<\/span>/);
    expect(simple).not.toMatch(/>dev<\/span>/);
  });
});

describe('runs list sorted by a column simple mode hides (VM-2604)', () => {
  const at = (h: number) => `2026-12-01T${String(h).padStart(2, '0')}:00:00.000Z`;
  const list = [
    run('01JRUN00000000000000NEWEST', { started_at: at(12), ended_at: at(13) }),
    run('01JRUN00000000000000COSTLY', {
      started_at: at(8),
      ended_at: at(11),
      usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 9 } as Run['usage'],
    }),
  ];
  const render = (sort: string) =>
    renderBothModes(<RunsPage project={project} />, {
      location: `/projects/shop/runs?sort=${sort}`,
      seed: (c) => {
        c.setQueryData(runsListKey(P, { group: 'all', mode: null }), {
          pages: [{ items: list, next_cursor: null }],
          pageParams: [undefined],
        });
        c.setQueryData(boardKey(P), boardData([]));
      },
    });
  const costlyFirst = (html: string) => html.indexOf('COSTLY') < html.indexOf('NEWEST');
  const sortedBy = (html: string) => /aria-sort="(?:a|de)scending"[^>]*><button[^>]*>([^<]+)</.exec(html)?.[1];

  it('simple mode falls back to the newest first and marks Started; expert keeps the sort by cost', () => {
    const { simple, expert } = render('-cost');
    expect([costlyFirst(expert), sortedBy(expert)]).toEqual([true, 'Cost']);
    expect([costlyFirst(simple), sortedBy(simple)]).toEqual([false, 'Started']);
  });

  it('a sort by a column both modes show stays in simple mode', () => {
    const { simple } = render('-duration');
    expect([costlyFirst(simple), sortedBy(simple)]).toEqual([true, 'Duration']);
  });

  it('the cards name the sort and offer Started as the way back; newest first adds nothing (VM-3033)', () => {
    const bar = (html: string) =>
      /aria-label="Sort by"[\s\S]*?<\/div>/.exec(html)?.[0].replace(/<[^>]*>/g, ' ') ?? null;
    for (const html of Object.values(render('-duration'))) expect(bar(html)).toMatch(/Duration.*Started/);
    for (const html of Object.values(render('time'))) expect(bar(html)).toMatch(/Started/);
    for (const html of Object.values(render('-time'))) expect(bar(html)).toBeNull();
    // Hidden in simple mode: newest first there.
    expect(bar(render('-cost').simple)).toBeNull();
    expect(cardSortKeys({ key: 'cost', dir: 'asc' })).toEqual(['cost', 'time']);
  });
});

describe('runs table fit (VM-2757)', () => {
  const full = { narrow: false, need: 0 };
  it('leaves columns out when the table is wider than its card, not when it fits exactly', () => {
    expect(tableFit(full, 953, 982)).toEqual({ narrow: true, need: 982 });
    expect(tableFit(full, 982, 982)).toBe(full);
  });
  it('brings them back only with room to spare, so a page scrollbar does not toggle them', () => {
    const narrow = { narrow: true, need: 982 };
    expect(tableFit(narrow, 953, 953)).toBe(narrow);
    expect(tableFit(narrow, 990, 990)).toBe(narrow);
    expect(tableFit(narrow, 1002, 1002)).toEqual(full);
  });
});

describe('a narrow runs table keeps the column it is sorted by (VM-2987)', () => {
  const all = runListColumns('expert');
  const left = (sort: string) => all.filter((c) => !narrowColumns(all, sort).includes(c));
  it('leaves out Model, Tasks and Tokens, but not the sorted one', () => {
    expect(left('time')).toEqual(['model', 'tasks', 'tokens']);
    expect(left('tokens')).toEqual(['model', 'tasks']);
    expect(left('model')).toEqual(['tasks', 'tokens']);
    expect(left('tasks')).toEqual(['model', 'tokens']);
  });
});

describe('no run yet (VM-2742)', () => {
  const blank = (over: Partial<Project>, board: Partial<Task>[], location = '/projects/shop/runs') =>
    renderBothModes(<RunsPage project={{ ...project, ...over } as Project} />, {
      location,
      seed: (c) => {
        for (const group of ['all', 'failed'] as const)
          c.setQueryData(runsListKey(P, { group, mode: null }), {
            pages: [{ items: [], next_cursor: null }],
            pageParams: [undefined],
          });
        c.setQueryData(boardKey(P), boardData(board as never));
        c.setQueryData(['nodes', 'list'], [{ id: 'N1', name: 'pi' }]);
        c.setQueryData(['accounts', 'list'], [{ id: 'A1', name: 'claude' }]);
      },
    }).expert;

  it('only the message with Run now: no filters, count or statistics', () => {
    const html = blank({}, [{ ...tasks[0]!, status: 'ready' }]);
    expect(html).toContain('No runs yet');
    expect(html).toMatch(/<button[^>]*>.*Run now<\/button>/);
    for (const gone of ['aria-label="Status"', 'aria-label="Mode"', '0 runs', 'data-testid="cycle-metrics"'])
      expect(html).not.toContain(gone);
  });

  it('while nothing can start it offers what is missing; a finished project offers nothing', () => {
    const html = blank({}, []);
    expect(html).toContain('Nothing can start yet: no task yet');
    expect(html).toMatch(/<\/svg>(?: |<!-- -->)*Task<\/button>/);
    expect(html).not.toContain('Run now</button>');
    expect(blank({ status: 'done' }, [])).not.toContain('<button');
    expect(blank({ kind: 'workshop' }, [])).toContain('Open the chat');
  });

  it('a filter keeps the filters', () => {
    const html = blank({}, [], '/projects/shop/runs?status=failed');
    expect(html).toContain('No runs match');
    expect(html).toContain('aria-label="Status"');
  });
});
