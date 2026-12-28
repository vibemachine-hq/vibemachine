// Memory tab (task 69): list with kinds and superseded state, markdown detail, project state.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Memory, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { memoryListKey, parseMemoryFilter, projectStateKey } from './model.js';
import { entryKey, exportBlocked, SimilarDecisions, StateEditor, supersededKey, tagText } from './MemoryPage.js';
import { preloadPages } from '../../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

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
    superseded_at: null,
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
    superseded_at: null,
  },
] as unknown as Memory[];

function render(path: string, items: Memory[] = entries, seed: (c: QueryClient) => void = () => {}) {
  const c = new QueryClient();
  seed(c);
  c.setQueryData(projectKey('shop'), project);
  const search = new URLSearchParams(path.split('?')[1] ?? '');
  c.setQueryData(memoryListKey(P, parseMemoryFilter(search)), {
    pages: [{ items, next_cursor: null }],
    pageParams: [undefined],
  });
  c.setQueryData(projectStateKey(P), { body: 'Checkout **done**; next: VAT.', updated_at: now, version: 7 });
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

describe('Export now without a workspace remote (VM-2098)', () => {
  it('says why up front instead of asking the master for a 409', () => {
    expect(exportBlocked(undefined)).toBeNull();
    expect(exportBlocked([])).toContain('needs a workspace repo with a remote');
    expect(exportBlocked([{ role: 'code', remote: 'https://gitea.example.com/a/b.git' }])).not.toBeNull();
    expect(exportBlocked([{ role: 'workspace', remote: null as never }])).not.toBeNull();
    expect(exportBlocked([{ role: 'workspace', remote: 'https://gitea.example.com/a/b.git' }])).toBeNull();
  });
});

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
    expect(review).toContain('data-testid="memory-review-hint"');
    expect(review).toContain('No facts are due for review.');
    expect(review).not.toContain('in every prompt');
  });
});

describe('expiry (VM-2837)', () => {
  const expiring = (until: string) => fact({ until, title: 'Freeze until the release' });
  it('the list shows the day; one that has passed is marked expired', () => {
    const ahead = render('/projects/shop/memory', [expiring('2099-12-31T23:59:59.999Z')]);
    expect(ahead).toContain('until 31 Dec 2099');
    expect(ahead).not.toContain('>expired<');
    const past = render('/projects/shop/memory?stale=1', [expiring('2020-01-31T23:59:59.999Z')]);
    expect(past).toContain('until 31 Jan 2020');
    expect(past).toContain('>expired<');
    expect(render('/projects/shop/memory', [fact({ until_task_id: 'T1' })])).toContain('until a task is done');
  });
});

describe('memory tab (task 69)', () => {
  it('without any entry only More and the message with + New stay; one of a kind not listed keeps the tools (VM-2742)', () => {
    const any = (items: Memory[]) => (c: QueryClient) =>
      c.setQueryData(
        memoryListKey(
          P,
          parseMemoryFilter(new URLSearchParams('kinds=state,decision,fact,run_summary,note&superseded=1&stale=1')),
        ),
        { pages: [{ items, next_cursor: null }], pageParams: [undefined] },
      );
    const none = render('/projects/shop/memory', [], any([]));
    expect(none).toContain('No memory entries yet.');
    expect(none).toContain('aria-label="New entry"');
    expect(none).toContain('aria-label="More memory actions"');
    expect(none).not.toContain('aria-label="Search memory"');
    expect(none).not.toContain('>All</button>');
    const summaries = render('/projects/shop/memory', [], any([{ ...entries[0]!, kind: 'run_summary' }]));
    expect(summaries).toContain('aria-label="Search memory"');
    expect(summaries).toContain('No decisions or facts yet');
  });

  it('lists entries with kind pills, the pinned state and superseded ones with a pill', () => {
    const html = render('/projects/shop/memory');
    expect(html).not.toContain('coming in');
    expect(html).toContain('aria-label="Search memory"');
    expect(html).toContain('Project state');
    expect(html).toContain('Use SQLite with WAL');
    expect(html).toContain('#db');
    expect(html).toContain('superseded');
    expect(html).not.toContain('opacity-60');
  });

  it('opens with the project state on the right; More counts what is on in it (VM-2764)', () => {
    const html = render('/projects/shop/memory');
    expect(html).toContain('goes into every run prompt');
    expect(html).toContain('aria-label="More memory actions"');
    for (const inMenu of ['Superseded entries', 'Export now', 'Sort by']) expect(html).not.toContain(inMenu);
    const on = render('/projects/shop/memory?stale=1&review=1&sort=title');
    expect(on).toContain('aria-label="More memory actions, 3 on"');
  });

  it('an entry renders as markdown with Edit and Supersede', () => {
    const html = render('/projects/shop/memory?entry=M1');
    expect(html).toContain('font-semibold">no server</strong>');
    expect(html).toContain('>Supersede</button>');
    expect(html).toContain('by agent');
  });

  it('a superseded entry links to its replacement', () => {
    const html = render('/projects/shop/memory?entry=M0');
    expect(html.replaceAll('<!-- -->', '')).toMatch(/Replaced by <button[^>]*>a newer entry<\/button>/);
    const named = render('/projects/shop/memory?entry=M0', entries, (c) => c.setQueryData(entryKey('M1'), entries[0]));
    expect(named).toMatch(/<button[^>]*>Use SQLite with WAL<\/button>/);
    expect(html).not.toContain('>Supersede</button>');
  });

  it('the project state document', () => {
    const html = render('/projects/shop/memory?entry=state');
    expect(html).toContain('font-semibold">done</strong>');
    expect(html).toContain('goes into every run prompt');
  });

  it('a state written while it is edited is shown beside the draft, not replaced by a plain Save (VM-2576)', () => {
    const editor = (version: number, pending = false) =>
      renderToString(
        <StateEditor
          draft={{ text: 'my text', version: 7 }}
          current={{ body: 'the run wrote this', updated_at: now, version }}
          pending={pending}
          error={null}
          onText={() => undefined}
          onSave={() => undefined}
          onCancel={() => undefined}
        />,
      );
    expect(editor(7)).toContain('>Save</button>');
    expect(editor(7)).not.toContain('the run wrote this');
    const changed = editor(8);
    expect(changed).toContain('changed while you were editing');
    expect(changed).toContain('my text');
    expect(changed).toContain('the run wrote this');
    expect(changed).toContain('>Save my text</button>');
    expect(changed).not.toContain('>Save</button>');
    // The own write arrives before its answer: no notice.
    expect(editor(8, true)).not.toContain('changed while you were editing');
  });
});

describe('memory kinds (VM-1018)', () => {
  it('opens with state, decisions and facts; summaries and notes are off', () => {
    const html = render('/projects/shop/memory');
    for (const k of ['State', 'Decisions', 'Facts']) expect(html).toMatch(new RegExp(`aria-pressed="true"[^>]*>${k}<`));
    for (const k of ['All', 'Summaries', 'Notes']) expect(html).toMatch(new RegExp(`aria-pressed="false"[^>]*>${k}<`));
    expect(html).not.toContain('are hidden');
  });

  it('a chosen kind is kept from the URL; a search lists every kind', () => {
    const chosen = render('/projects/shop/memory?kinds=decision,run_summary');
    expect(chosen).toMatch(/aria-pressed="true"[^>]*>Summaries</);
    expect(chosen).toMatch(/aria-pressed="false"[^>]*>State</);
    expect(chosen).not.toContain('in every prompt');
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

  it('the run tag of an open entry links to the run page of the project (VM-2517)', () => {
    const tagged = { ...entries[0]!, tags: ['run:01m8xw8wgpwthcb1vy413x1spf'] };
    const html = render('/projects/shop/memory?entry=M1', [tagged]);
    expect(html).toContain('href="/projects/shop/runs/01M8XW8WGPWTHCB1VY413X1SPF"');
  });
});

describe('similar decisions (VM-1765)', () => {
  it('a new decision offers the similar current decisions as Supersedes checkboxes, ticked ones checked', () => {
    const items = [
      { id: 'D1', title: 'Test runs exclusive: threshold 15', source: 'owner' as const, created_at: now },
      { id: 'D2', title: 'Тесты каждые 2 часа', source: 'controller' as const, created_at: now },
    ];
    const html = renderToString(<SimilarDecisions items={items} chosen={new Set(['D2'])} onToggle={() => {}} />);
    expect(html).toContain('Similar current decisions');
    expect(html).toContain('aria-label="Supersedes Test runs exclusive: threshold 15"');
    expect(html).toContain('by controller');
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html.match(/checked=""/g)).toHaveLength(1);
  });

  it('the decision page lists what it superseded', () => {
    const html = render('/projects/shop/memory?entry=M1', entries, (c) =>
      c.setQueryData(supersededKey('M1'), [entries[1]]),
    );
    expect(html).toContain('data-testid="memory-supersedes"');
    expect(html).toMatch(/Supersedes<\/span>/);
    expect(html).toContain('line-through">Use Postgres</span>');
    expect(render('/projects/shop/memory?entry=M1')).not.toContain('data-testid="memory-supersedes"');
  });
});
