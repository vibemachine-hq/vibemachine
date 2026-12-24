// Runs list in both interface modes (VM-2200, research VM-2180 page C): simple mode says what each run worked on and
// leaves out the analytics panels, the mode filter and the accounting columns; expert keeps them all.
import type { QueryClient } from '@tanstack/react-query';
import type { Project, Run, Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { renderBothModes } from '../../ui/renderModes.js';
import { boardKey } from '../board/model.js';
import { RUN_LIST_COLUMNS, runHoverText, runListColumns, runListParts, runsListKey, runTaskRef } from './model.js';
import { RunsPage, tableFit } from './RunsPage.js';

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
  c.setQueryData(boardKey(P), tasks);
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
