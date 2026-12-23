// Whole-row click targets (task 534): the shared helper and its use in the Projects and Runs lists.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import type { MouseEvent, ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectsPage, PROJECTS_PAGE_KEYS } from '../pages/ProjectsPage.js';
import { runsListKey } from '../pages/runs/model.js';
import { RunsPage } from '../pages/runs/RunsPage.js';
import { PROJECTS_KEY } from './projects.js';
import { rowClick } from './rowlink.js';

const project = {
  id: 'P1',
  version: 1,
  slug: 'shop',
  key_prefix: 'SHO',
  name: 'Shop',
  status: 'active',
  priority: 0,
  created_at: '2026-11-20T10:00:00.000Z',
} as unknown as Project;

const run = {
  id: '01JRUN00000000000000ABCDEF',
  task_ids: ['T1', 'T2'],
  project_id: 'P1',
  mode: 'dev',
  status: 'succeeded',
  model: 'claude-opus-5-5',
  effort: 'low',
  created_at: '2026-11-29T10:00:00.000Z',
  started_at: '2026-11-29T10:00:00.000Z',
  ended_at: '2026-11-29T10:05:00.000Z',
  usage: { input: 1000, output: 100, cache_read: 0, cache_write: 0, cost_usd: 0 },
  node_id: null,
  account_id: null,
  commits: [],
  takeover: false,
} as unknown as Run;

function html(el: ReactElement, path: string, fill: (c: QueryClient) => void): string {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="*" element={el} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

/** The opening tag of the first element carrying `attr`, and the markup from there on. */
function from(markup: string, attr: string): string {
  const at = markup.indexOf(attr);
  expect(at).toBeGreaterThan(-1);
  return markup.slice(markup.lastIndexOf('<', at));
}

describe('whole-row click targets (task 534)', () => {
  it('a Projects row is clickable and its primary link points at the project', () => {
    const out = html(<ProjectsPage />, '/projects', (c) => {
      c.setQueryData(PROJECTS_KEY, [project]);
      c.setQueryData(PROJECTS_PAGE_KEYS.runs, []);
      c.setQueryData(PROJECTS_PAGE_KEYS.stats, { groups: [] });
    });
    const row = from(out, 'data-row=""');
    expect(row.startsWith('<li')).toBe(true);
    expect(row.slice(0, row.indexOf('>'))).toContain('cursor-pointer');
    const link = from(row, 'data-row-link=""');
    expect(link.startsWith('<a')).toBe(true);
    expect(link.slice(0, link.indexOf('>'))).toContain('href="/projects/shop"');
  });

  it('a Runs table row is clickable and its primary link points at the run', () => {
    const out = html(<RunsPage project={project} />, '/projects/shop/runs', (c) => {
      c.setQueryData(runsListKey('P1', { group: 'all', mode: null }), {
        pages: [{ items: [run], next_cursor: null }],
        pageParams: [undefined],
      });
    });
    const row = from(out, 'data-row=""');
    expect(row.startsWith('<tr')).toBe(true);
    expect(row.slice(0, row.indexOf('>'))).toContain('cursor-pointer');
    const link = from(row, 'data-row-link=""');
    expect(link.slice(0, link.indexOf('>'))).toContain(`href="/projects/shop/runs/${run.id}"`);
  });
});

describe('rowClick', () => {
  const open = vi.fn();
  afterEach(() => {
    vi.unstubAllGlobals();
    open.mockReset();
  });

  /** A fake row with one primary target; `hit` is what `closest(...)` finds for the clicked element. */
  function setup(
    opts: { tag?: 'A' | 'BUTTON'; hitInRow?: boolean; hitOn?: string; selection?: string; portal?: boolean } = {},
  ) {
    vi.stubGlobal('window', {
      open,
      getSelection: () => ({ isCollapsed: !opts.selection, toString: () => opts.selection ?? '' }),
    });
    const primary = { tagName: opts.tag ?? 'A', href: 'http://x/projects/shop', click: vi.fn() };
    const hit = { nested: true };
    const target = {
      closest: (sel: string) => (opts.hitInRow || (opts.hitOn && sel.split(',').includes(opts.hitOn)) ? hit : null),
    };
    const row = { contains: (n: unknown) => n === hit || (n === target && !opts.portal), querySelector: () => primary };
    const event = (over: Partial<MouseEvent<HTMLElement>> = {}) =>
      ({
        defaultPrevented: false,
        button: 0,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        currentTarget: row,
        target,
        preventDefault: vi.fn(),
        ...over,
      }) as unknown as MouseEvent<HTMLElement>;
    return { primary, event };
  }

  it('a plain click on empty space activates the primary target', () => {
    const { primary, event } = setup();
    rowClick(event());
    expect(primary.click).toHaveBeenCalledOnce();
  });

  it('Ctrl+click and middle click open the link in a new tab', () => {
    const { primary, event } = setup();
    rowClick(event({ ctrlKey: true }));
    rowClick(event({ button: 1 }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith('http://x/projects/shop', '_blank', 'noopener');
    expect(primary.click).not.toHaveBeenCalled();
  });

  it('nested controls and text selection keep their own behaviour', () => {
    const nested = setup({ hitInRow: true });
    rowClick(nested.event());
    expect(nested.primary.click).not.toHaveBeenCalled();
    const selecting = setup({ selection: 'SHO-7' });
    rowClick(selecting.event());
    expect(selecting.primary.click).not.toHaveBeenCalled();
  });

  it('a click on the text of a dialog the row renders is not a click on the row (VM-2660)', () => {
    for (const { primary, event } of [setup({ hitOn: '[role="dialog"]' }), setup({ portal: true })]) {
      rowClick(event());
      rowClick(event({ button: 1 }));
      expect(primary.click).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    }
  });

  it('a button target (open/expand) only reacts to a plain left click', () => {
    const { primary, event } = setup({ tag: 'BUTTON' });
    rowClick(event({ button: 1 }));
    rowClick(event({ metaKey: true }));
    expect(primary.click).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    rowClick(event());
    expect(primary.click).toHaveBeenCalledOnce();
  });
});
