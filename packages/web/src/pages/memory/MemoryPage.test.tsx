// Memory tab (task 69): list with kinds and superseded state, markdown detail, project state.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Memory, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { memoryListKey, parseMemoryFilter, projectStateKey } from './model.js';
import { SupersedeSimilar, tagText } from './MemoryPage.js';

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

function render(path: string, items: Memory[] = entries) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  const search = new URLSearchParams(path.split('?')[1] ?? '');
  c.setQueryData(memoryListKey(P, parseMemoryFilter(search)), {
    pages: [{ items, next_cursor: null }],
    pageParams: [undefined],
  });
  c.setQueryData(projectStateKey(P), { body: 'Checkout **done**; next: VAT.', updated_at: now });
  // What M1 superseded (VM-1765).
  c.setQueryData(['memory', 'superseded-by', 'M1'], [entries[1]]);
  c.setQueryData(['memory', 'superseded-by', 'M0'], []);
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

const fact = (over: Partial<Memory>) =>
  ({
    ...entries[0],
    id: 'F1',
    kind: 'fact',
    title: 'Prod runs v0.5.1',
    keep: false,
    until: null,
    until_task_id: null,
    stale_at: null,
    stale_reason: null,
    reviewed_at: null,
    ...over,
  }) as Memory;

describe('fact review (VM-1764)', () => {
  it('a fact on the review clock offers Confirm and Keep; kept or expiring facts do not', () => {
    const html = render('/projects/shop/memory?entry=F1', [fact({})]);
    expect(html).toMatch(/Confirm<\/button>/);
    expect(html).toContain('>Keep</button>');
    expect(html).toContain('Mark stale');
    for (const over of [{ keep: true }, { until: now }, { kind: 'decision' as const }]) {
      expect(render('/projects/shop/memory?entry=F1', [fact(over)])).not.toMatch(/Confirm<\/button>/);
    }
  });

  it('an aged-out fact is confirmed back instead of made current; the review filter explains itself', () => {
    const aged = fact({ stale_at: now, stale_reason: 'not confirmed for 30 days', reviewed_at: now });
    const html = render('/projects/shop/memory?entry=F1&stale=1', [aged]);
    expect(html).toMatch(/Confirm<\/button>/);
    expect(html).not.toContain('>Keep</button>');
    expect(html).not.toContain('Make current');
    expect(html).toContain('Confirmed');
    const review = render('/projects/shop/memory?review=1', []);
    expect(review).toContain('Due for review');
    expect(review).toContain('data-testid="memory-review-hint"');
    expect(review).toContain('No facts are due for review.');
    expect(review).not.toContain('Project state');
  });
});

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

  it('an entry lists what it superseded; one that superseded nothing does not (VM-1765)', () => {
    const html = render('/projects/shop/memory?entry=M1');
    expect(html).toMatch(/>Supersedes<\/span><button[^>]*><span[^>]*>Use Postgres<\/span>/);
    expect(render('/projects/shop/memory?entry=M0')).not.toContain('>Supersedes</span>');
  });

  it('a new decision asks which similar current decisions it supersedes (VM-1765)', () => {
    const created = {
      ...entries[0]!,
      similar: [
        { id: 'S1', title: 'Test runs exclusive (VM-12)', created_at: now, score: 0.8 },
        { id: 'S2', title: 'Test every 2 h', created_at: now, score: 0.4 },
      ],
    };
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/">
          <SupersedeSimilar entry={created} onDone={() => {}} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Does it supersede older decisions?');
    expect(html).toContain('“Use SQLite with WAL” is saved.');
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html).toContain('Test runs exclusive');
    expect(html).toContain('Test every 2 h');
    expect(html).toContain('>Skip</button>');
    // Nothing ticked yet: the mark button waits.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Mark superseded<\/button>/);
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
