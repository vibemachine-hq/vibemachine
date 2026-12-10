// Search param updates start from the live URL (task VM-1410, pages VM-1449, VM-1461).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { liveSearch } from './searchParams.js';

const win = (pathname: string, search: string) => ({ location: { pathname, search } }) as Pick<Window, 'location'>;

describe('liveSearch (VM-1410)', () => {
  it('the browser URL when it shows the route: a filter set right before the render is kept', () => {
    // The type chip changed the URL; the router still renders the params from before it.
    const stale = new URLSearchParams('view=fyi');
    const next = liveSearch('/inbox', stale, win('/inbox', '?view=fyi&type=assumption'));
    next.set('project', 'shop');
    expect(next.toString()).toBe('view=fyi&type=assumption&project=shop');
  });

  it("another path (a memory router in tests, a route left): the router's params", () => {
    const router = new URLSearchParams('view=needs');
    expect(liveSearch('/inbox', router, win('/', '?x=1')).toString()).toBe('view=needs');
    expect(liveSearch('/projects/demo/inbox', router, win('/projects/demo/inbox', '?a=1')).toString()).toBe('a=1');
    expect(liveSearch('/p/ä', router, win('/p/%C3%A4', '?b=2')).toString()).toBe('b=2');
    // A copy: the caller may change it freely.
    const copy = liveSearch('/inbox', router, win('/x', ''));
    copy.set('y', '1');
    expect(router.toString()).toBe('view=needs');
  });
});

describe('pages with URL filters update from the live URL (VM-1449)', () => {
  // A second filter change right after the first must start from the URL with the first in it: every page whose
  // filters live in the URL takes its setter from useLiveSearchParams, never React Router's useSearchParams.
  const pages = [
    'InboxPage.tsx',
    'HistoryPage.tsx',
    'SearchPage.tsx',
    'NodesPage.tsx',
    'memory/MemoryPage.tsx',
    // VM-1461, VM-1465.
    'JobsPage.tsx',
    'AccountsPage.tsx',
    'ProjectsPage.tsx',
    'UsagePage.tsx',
    'usage/SpendSection.tsx',
    'runs/RunsPage.tsx',
    'runs/RunPage.tsx',
    'milestones/MilestonesPage.tsx',
    'tools/ToolsSection.tsx',
    'settings/SettingsGroups.tsx',
    'board/BoardPage.tsx',
    'ProjectPage.tsx',
    'workbench/FilesPane.tsx',
  ];
  it.each(pages)('%s', (page) => {
    const src = readFileSync(join(import.meta.dirname, '..', 'pages', page), 'utf8');
    expect(src).toMatch(/setParams\] = useLiveSearchParams\(\)/);
    expect(src).not.toMatch(/\buseSearchParams\(/);
    // Updates are functional, built on `prev` (the live URL), not on the render's `params`.
    expect(src).not.toMatch(/setParams\(next\b/);
  });

  it('two filter changes in a row both stay in the URL', () => {
    const at = { pathname: '/search', search: '?q=deploy' };
    const w = { location: at } as unknown as Pick<Window, 'location'>;
    const rendered = new URLSearchParams('q=deploy'); // the router renders this for both clicks
    const apply = (k: string, v: string) => {
      const next = liveSearch('/search', rendered, w);
      next.set(k, v);
      at.search = `?${next.toString()}`; // the browser URL changes at once
    };
    apply('types', 'task');
    apply('project', 'shop');
    expect(at.search).toBe('?q=deploy&types=task&project=shop');
  });
});
