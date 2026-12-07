// Memory tab (task 69): list with kinds and superseded state, markdown detail, project state.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Memory, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { memoryListKey, parseMemoryFilter, projectStateKey } from './model.js';
import { tagText } from './MemoryPage.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const entries = [
  {
    id: 'M1',
    version: 1,
    project_id: P,
    kind: 'decision',
    title: 'Use SQLite with WAL',
    body: '## Why\n\nOne file, **no server**.',
    tags: ['db'],
    task_ids: [],
    source: 'agent',
    created_at: now,
    superseded_by: null,
  },
  {
    id: 'M0',
    version: 1,
    project_id: P,
    kind: 'decision',
    title: 'Use Postgres',
    body: 'old',
    tags: [],
    task_ids: [],
    source: 'owner',
    created_at: now,
    superseded_by: 'M1',
  },
] as unknown as Memory[];

function render(path: string) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  const search = new URLSearchParams(path.split('?')[1] ?? '');
  c.setQueryData(memoryListKey(P, parseMemoryFilter(search)), {
    pages: [{ items: entries, next_cursor: null }],
    pageParams: [undefined],
  });
  c.setQueryData(projectStateKey(P), { body: 'Checkout **done**; next: VAT.', updated_at: now });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/projects/:slug/*" element={<ProjectPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('memory tab (task 69)', () => {
  it('lists entries with kind pills, the pinned state and superseded ones greyed', () => {
    const html = render('/projects/shop/memory');
    expect(html).not.toContain('coming in');
    expect(html).toContain('aria-label="Search memory"');
    expect(html).toContain('Project state');
    expect(html).toContain('Use SQLite with WAL');
    expect(html).toContain('#db');
    expect(html).toContain('superseded');
    expect(html).toContain('Export now');
  });

  it('an entry renders as markdown with Edit and Supersede', () => {
    const html = render('/projects/shop/memory?entry=M1');
    expect(html).toContain('font-semibold">no server</strong>');
    expect(html).toContain('>Supersede</button>');
    expect(html).toContain('by agent');
  });

  it('a superseded entry links to its replacement', () => {
    const html = render('/projects/shop/memory?entry=M0');
    expect(html).toContain('Replaced by a newer entry');
    expect(html).not.toContain('>Supersede</button>');
  });

  it('the project state document', () => {
    const html = render('/projects/shop/memory?entry=state');
    expect(html).toContain('font-semibold">done</strong>');
    expect(html).toContain('goes into every run prompt');
  });
});

describe('memory kinds (VM-1018)', () => {
  it('opens with state, decisions and facts; summaries and notes are off with a hint', () => {
    const html = render('/projects/shop/memory');
    for (const k of ['State', 'Decisions', 'Facts']) expect(html).toMatch(new RegExp(`aria-pressed="true"[^>]*>${k}<`));
    for (const k of ['All', 'Summaries', 'Notes']) expect(html).toMatch(new RegExp(`aria-pressed="false"[^>]*>${k}<`));
    expect(html).toContain('Run summaries and Notes are hidden');
  });

  it('a chosen kind is kept from the URL and drops the hint; a search lists every kind', () => {
    const chosen = render('/projects/shop/memory?kinds=decision,run_summary');
    expect(chosen).toMatch(/aria-pressed="true"[^>]*>Summaries</);
    expect(chosen).toMatch(/aria-pressed="false"[^>]*>State</);
    expect(chosen).not.toContain('Project state');
    expect(chosen).not.toContain('are hidden');
    const search = render('/projects/shop/memory?q=sqlite');
    expect(search).toMatch(/aria-pressed="true"[^>]*>All</);
    expect(search).toMatch(/aria-pressed="true"[^>]*>Notes</);
  });
});

describe('memory tags (VM-428)', () => {
  it('a run tag uses the short run id of the runs list; other tags stay as they are', () => {
    expect(tagText('run:01m8xw8wgpwthcb1vy413x1spf')).toBe('#run 413x1spf');
    expect(tagText('controller')).toBe('#controller');
    expect(tagText('run:short')).toBe('#run:short');
  });
});
