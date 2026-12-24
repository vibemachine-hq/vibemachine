// Command palette (task 72): jump targets, top search hits, keyboard model, dialog/listbox semantics.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SearchHit } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import {
  CommandPalette,
  PALETTE_HITS,
  jumpTargets,
  groupStarts,
  moveActive,
  queryGroups,
  paletteSearchKey,
  rankJumps,
  recentJumps,
  startActions,
} from './CommandPalette.js';
import { settingJumps } from './CommandPalette.js';
import { NAV, NAV_TARGETS } from './nav.js';

const P1 = '01JPROJ0000000000000000001';
const P2 = '01JPROJ0000000000000000002';
const projects = [
  { id: P1, slug: 'shop', name: 'Shop' },
  { id: P2, slug: 'sync-music', name: 'SyncMusic' },
];

function hit(i: number, over: Partial<SearchHit> = {}): SearchHit {
  return {
    type: 'task',
    id: `01JTASK000000000000000000${i}`,
    project_id: P1,
    key: `SH-${i}`,
    title: `Settings task ${i}`,
    status: 'ready',
    snippet: `the \uE000settings\uE001 <i>${i}</i>`,
    rank: -i,
    ...over,
  };
}

function render(open: boolean, initialQuery = '', hits: SearchHit[] | null = null, location = '/') {
  const client = new QueryClient();
  client.setQueryData(PROJECTS_KEY, projects);
  if (hits) client.setQueryData(paletteSearchKey(initialQuery), hits);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={location}>
        <CommandPalette open={open} onClose={() => undefined} initialQuery={initialQuery} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('palette helpers (task 72)', () => {
  const targets = jumpTargets(projects);

  it('jump targets are the nav sections then the projects', () => {
    expect(targets).toHaveLength(NAV_TARGETS.length + 2);
    // Activity and Jobs stay jump targets though they share one menu entry (VM-1006).
    expect(targets.map((t) => t.href)).toEqual(expect.arrayContaining(['/activity', '/activity/jobs']));
    // 'Needs me' first (VM-1752), then the Controller (VM-1720).
    expect(targets[0]).toMatchObject({ id: 'nav:/needs-me', label: 'Needs me', href: '/needs-me', kind: 'nav' });
    expect(targets[1]).toMatchObject({ id: 'nav:/controller', label: 'Controller', href: '/controller', kind: 'nav' });
    expect(targets.at(-1)).toMatchObject({ label: 'SyncMusic', href: '/projects/sync-music', kind: 'project' });
  });

  it('ranks prefix, then word start, then substring, then slug; empty query = nav only', () => {
    expect(rankJumps(targets, '').map((t) => t.label)).toEqual(NAV_TARGETS.slice(0, 8).map((n) => n.label));
    expect(rankJumps(targets, 'S').map((t) => t.label)).toEqual([
      'Settings',
      'Shop',
      'SyncMusic',
      'Needs me',
      'Dashboard',
      'Projects',
      'Nodes',
      'Integrations',
    ]);
    expect(rankJumps(targets, 'contr').map((t) => t.label)).toEqual(['Controller']);
    expect(rankJumps(targets, 'sync-mu').map((t) => t.label)).toEqual(['SyncMusic']);
    expect(rankJumps(targets, 'zzz')).toEqual([]);
    expect(rankJumps(targets, 's', 2)).toHaveLength(2);
  });

  it('options: jumps, at most five hits, then "All results"', () => {
    const hits = [1, 2, 3, 4, 5, 6].map((i) => hit(i));
    const opts = queryGroups(rankJumps(targets, 'set'), hits, ' set ', () => 'shop').flatMap((g) => g.options);
    expect(opts.map((o) => o.kind)).toEqual(['jump', 'hit', 'hit', 'hit', 'hit', 'hit', 'all']);
    expect(opts.filter((o) => o.kind === 'hit')).toHaveLength(PALETTE_HITS);
    expect(opts[1]?.href).toBe(`/projects/shop/board?task=${hits[0]?.id}`);
    expect(opts.at(-1)?.href).toBe('/search?q=set');
  });

  it('arrow keys wrap around', () => {
    expect(moveActive(0, 1, 3)).toBe(1);
    expect(moveActive(2, 1, 3)).toBe(0);
    expect(moveActive(0, -1, 3)).toBe(2);
    expect(moveActive(-1, 1, 3)).toBe(0);
    expect(moveActive(-1, -1, 3)).toBe(2);
    expect(moveActive(0, 1, 0)).toBe(-1);
  });

  it('palette query keys start with search', () => {
    expect(paletteSearchKey('x')[0]).toBe('search');
  });
});

describe('command palette (task 72)', () => {
  it('renders nothing while closed', () => {
    expect(render(false)).toBe('');
  });

  it('is a modal dialog over the scrim with a combobox, listbox and footer hints', () => {
    const html = render(true);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('background:var(--scrim)');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('role="listbox"');
    expect(html).toMatch(/aria-activedescendant="[^"]+-opt-0"/);
    expect(html).toContain('aria-label="Pages"');
    expect(html).not.toContain('Search results');
    for (const n of NAV.slice(0, 8)) expect(html).toContain(n.label);
    expect((html.match(/aria-selected="true"/g) ?? []).length).toBe(1);
    for (const s of ['navigate', 'open', 'close', 'Esc']) expect(html).toContain(s);
    // Every row says what it is; no 'page' on the right (VM-2771).
    expect(html).not.toContain('>page<');
    expect(html).toContain('aria-label="Close"');
    // Phone: no keyboard hints, full width near the top.
    expect(html).toMatch(/<footer class="[^"]*max-md:hidden/);
    expect(html).toContain('max-md:w-full');
    expect(html).toContain('max-md:pt-2');
  });

  it('shows matching jumps, search hits (escaped, highlighted) and the all-results option', () => {
    const html = render(true, 'settings', [hit(1), hit(2, { type: 'inbox', key: null, title: 'Settings question' })]);
    expect(html).toContain('Search results');
    expect(html).toContain('Settings task 1');
    expect(html).toContain('Settings question');
    expect(html).toContain('>settings</mark>');
    expect(html).toContain('&lt;i&gt;1&lt;/i&gt;');
    expect(html).toContain('All results for');
    expect(html).toContain('“settings”');
    // Settings, the settings matching the word (task 549), 2 hits, all results.
    expect((html.match(/role="option"/g) ?? []).length).toBe(4 + settingJumps('settings', null).length);
  });

  it('says when the search found nothing', () => {
    const html = render(true, 'zzz', []);
    expect(html).toContain('No matching tasks, inbox items or memory.');
    expect(html).toContain('All results for');
  });
});

describe('palette actions (task 385)', () => {
  const projects = [
    { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' as const },
    { id: 'P2', slug: 'sync-music', name: 'Sync Music', status: 'paused' as const },
    { id: 'P3', slug: 'old', name: 'Old', status: 'archived' as const },
  ];
  it('offers the actions of the projects the query matches', async () => {
    const { paletteActions } = await import('./CommandPalette.js');
    const sync = paletteActions(projects, 'sync', null);
    expect(sync.map((a) => a.label)).toEqual([
      'Resume · Sync Music',
      'Create task in Sync Music…',
      'Pin project · Sync Music',
    ]);
    expect(sync[1]!.href).toBe('/projects/sync-music/board?new=1');
    expect(paletteActions(projects, 'old', null)).toEqual([]);
    // 'hist' finds the History jump only (VM-1245: no second History & undo action).
    expect(paletteActions(projects, 'hist', null)).toEqual([]);
  });

  it('matches actions by their verb (task 400)', async () => {
    const { paletteActions } = await import('./CommandPalette.js');
    const labels = (q: string, slug: string | null) => paletteActions(projects, q, slug).map((a) => a.label);
    // On the Shop board: the verb alone acts on the open project.
    expect(labels('pause', 'shop')).toEqual(['Pause · Shop']);
    expect(labels('Run now', 'shop')).toEqual(['Run now · Shop']);
    expect(labels('create task', 'shop')).toEqual(['Create task in Shop…']);
    expect(labels('task', 'shop')).toEqual(['Create task in Shop…']);
    expect(labels('pau', 'shop')).toEqual(['Pause · Shop']);
    // No open project: the first projects that offer the action.
    expect(labels('pause', null)).toEqual(['Pause · Shop']);
    expect(labels('resume', null)).toEqual(['Resume · Sync Music']);
    expect(labels('create task', null)).toEqual(['Create task in Shop…', 'Create task in Sync Music…']);
    // The open project lacks it (Shop is active): fall back to projects that have it.
    expect(labels('resume', 'shop')).toEqual(['Resume · Sync Music']);
    // Verb + project.
    expect(labels('create task sync', 'shop')).toEqual(['Create task in Sync Music…']);
    expect(labels('pause sh', null)).toEqual(['Pause · Shop']);
    expect(labels('pause old', null)).toEqual([]);
    // Global actions by their label.
    expect(labels('new project', 'shop')).toEqual(['New project…']);
    // History is a jump only, not a second 'History & undo' action (VM-1245).
    expect(labels('history', 'shop')).toEqual([]);
  });

  it("'history' jumps to History first, like 'activity' and 'jobs' (VM-1244)", () => {
    const jumps = (q: string) => [...rankJumps(jumpTargets(projects), q), ...settingJumps(q, null)];
    for (const [q, label, href] of [
      ['history', 'History', '/activity/history'],
      ['activity', 'Activity', '/activity'],
      ['jobs', 'Jobs', '/activity/jobs'],
    ] as const) {
      expect(jumps(q)[0]).toMatchObject({ label, href, kind: 'nav' });
    }
    // The history settings still follow.
    expect(jumps('history').some((j) => j.kind === 'setting')).toBe(true);
  });

  it('pins and unpins projects (task 539)', async () => {
    const { paletteActions } = await import('./CommandPalette.js');
    const labels = (q: string, slug: string | null, pinned: string[] = []) =>
      paletteActions(projects, q, slug, pinned).map((a) => a.label);
    expect(labels('pin', 'shop')).toEqual(['Pin project · Shop']);
    expect(labels('pin project', 'shop', ['P1'])).toEqual(['Pin project · Sync Music']);
    expect(labels('unpin', 'shop', ['P1'])).toEqual(['Unpin project · Shop']);
    expect(labels('unpin project', null, [])).toEqual([]);
    expect(labels('pin sync', null)).toEqual(['Pin project · Sync Music']);
    expect(labels('pin old', null)).toEqual([]);
    const pin = paletteActions(projects, 'pin', 'shop')[0]!;
    expect(pin.do).toEqual({ op: 'pin', project: projects[0] });
  });

  it('Tab jumps to the first option of the next group, wrapping', async () => {
    const { nextGroupStart } = await import('./CommandPalette.js');
    const opts = groupStarts([{ options: [1, 2] }, { options: [3] }, { options: [4, 5] }]);
    expect(opts).toEqual([0, 2, 3]);
    expect(nextGroupStart(opts, 0, 1)).toBe(2);
    expect(nextGroupStart(opts, 2, 1)).toBe(3);
    expect(nextGroupStart(opts, 4, 1)).toBe(0);
    expect(nextGroupStart(opts, 0, -1)).toBe(3);
    expect(nextGroupStart([], 0, 1)).toBe(-1);
  });
});

describe('palette without a query (VM-2771)', () => {
  const all = [
    { id: P1, slug: 'shop', name: 'Shop', status: 'active' as const },
    { id: P2, slug: 'sync-music', name: 'Sync Music', status: 'paused' as const },
    { id: 'P3', slug: 'old', name: 'Old', status: 'archived' as const },
  ];
  afterEach(() => vi.unstubAllGlobals());

  it('the open project’s actions, Create task first: Enter must not start or pause anything', () => {
    expect(startActions(all, 'shop', [P2]).map((a) => a.label)).toEqual([
      'Create task in Shop…',
      'Run now · Shop',
      'Pause · Shop',
      'Pin project · Shop',
    ]);
  });

  it('elsewhere those of the project opened last that can take them, else the new-project ones', () => {
    expect(startActions(all, null, ['P3', 'gone', P1]).map((a) => a.label)).toEqual([
      'Create task in Shop…',
      'Run now · Shop',
    ]);
    expect(startActions(all, null, [P2]).map((a) => a.label)).toEqual([
      'Create task in Sync Music…',
      'Resume · Sync Music',
    ]);
    expect(startActions(all, null, []).map((a) => a.label)).toEqual(['New project…', 'New workshop…']);
  });

  it('recent projects: newest first, without the open and the deleted ones', () => {
    expect(recentJumps(all, ['gone', P2, P1], 'shop').map((t) => t.label)).toEqual(['Sync Music']);
    expect(recentJumps(all, ['P3', P1], null).map((t) => t.label)).toEqual(['Old', 'Shop']);
  });

  it('shows actions, then recent projects, then pages', () => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify([P1, P2]) });
    const html = render(true, '', null, '/projects/shop/board');
    const at = ['Actions', 'Recent projects', 'Pages'].map((l) => html.indexOf(`role="group" aria-label="${l}"`));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
});
