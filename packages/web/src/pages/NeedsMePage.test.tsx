// 'Needs me' page states (VM-2087): the summary names a failed read and the error offers Retry.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { NeedsMeItem } from '@vibem/shared';
import { renderBothModes } from '../ui/renderModes.js';
import { needsMeKey } from './needs-me/model.js';
import { NeedsMeCard, NeedsMePage } from './NeedsMePage.js';

function render(fill: (c: QueryClient) => void) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location="/needs-me">
        <NeedsMePage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('NeedsMePage (VM-2087)', () => {
  it('says Loading… while the queue loads', () => {
    expect(render(() => {})).toContain('data-testid="needs-me-summary">Loading…<');
  });

  it('a failed read names the failure in the summary, not Loading…, and offers Retry', () => {
    const html = render((c) => {
      // An errored query stays errored on mount (the page's own Retry asks again).
      c.setQueryDefaults(needsMeKey, { retryOnMount: false });
      c.getQueryCache()
        .build(c, { queryKey: needsMeKey })
        .setState({ status: 'error', error: new Error('Permission denied.'), fetchStatus: 'idle' });
    });
    expect(html).toContain('data-testid="needs-me-summary">Could not load what needs you<');
    expect(html).toContain('Could not load what needs you: Permission denied.');
    expect(html).toContain('>Retry</button>');
  });

  it('links the project of each card; the internal one opens /controller, a global item stays text (VM-2160)', () => {
    const card = (id: string, project: { id: string; slug: string; name: string; internal: boolean } | null) => ({
      source: 'inbox',
      id,
      project,
      kind: 'question',
      title: `Item ${id}`,
      urgency: 'normal',
      blocking: false,
      created_at: '2026-12-18T00:00:00.000Z',
      blocks: [],
      recommended: null,
      accept: false,
      accept_skip: null,
    });
    const html = render((c) =>
      c.setQueryData(needsMeKey, {
        count: 3,
        items: [
          card('01MA3JA8ZSWYMCMSPYTW3WH1G1', {
            id: '01MA3JA8ZSWYMCMSPYTW3WH1G2',
            slug: 'shop',
            name: 'Shop',
            internal: false,
          }),
          card('01MA3JA8ZSWYMCMSPYTW3WH1G3', {
            id: '01MA3JA8ZSWYMCMSPYTW3WH1G4',
            slug: 'global-controller',
            name: 'Controller',
            internal: true,
          }),
          card('01MA3JA8ZSWYMCMSPYTW3WH1G5', null),
        ],
      }),
    );
    expect(html).toMatch(/<a [^>]*data-entity="project" href="\/projects\/shop"[^>]*>Shop<\/a>/);
    expect(html).toMatch(/<a [^>]*data-entity="project" href="\/controller"[^>]*>Controller<\/a>/);
    expect(html).toContain('<span>Global</span>');
  });
});

describe('NeedsMeCard in both modes (VM-2202)', () => {
  const inbox = (over: Record<string, unknown>) => ({
    id: '01MA3JA8ZSWYMCMSPYTW3WH1H1',
    version: 1,
    project_id: '01MA3JA8ZSWYMCMSPYTW3WH1G2',
    type: 'question',
    title: 'Which DB?',
    context: '',
    options: [
      { key: 'a', label: 'Postgres' },
      { key: 'b', label: 'SQLite' },
    ],
    default_option: 'a',
    recommended_option: 'a',
    urgency: 'normal',
    blocking: true,
    task_ids: [],
    run_id: null,
    gate: null,
    status: 'open',
    auto_resolve_after: null,
    auto_resolve_at: null,
    answer: null,
    thread: [],
    created_by: 'owner',
    created_at: '2026-12-18T00:00:00.000Z',
    ...over,
  });
  const card = (over: Record<string, unknown>) =>
    ({
      source: 'inbox',
      id: '01MA3JA8ZSWYMCMSPYTW3WH1H1',
      project: { id: '01MA3JA8ZSWYMCMSPYTW3WH1G2', slug: 'shop', name: 'Shop', internal: false },
      kind: 'question',
      title: 'Which DB?',
      urgency: 'normal',
      blocking: true,
      created_at: '2026-12-18T00:00:00.000Z',
      blocks: [{ type: 'task', id: 't1', label: 'SHO-1 Checkout', status: 'in_progress' }],
      recommended: { key: 'a', label: 'Postgres' },
      accept: true,
      accept_skip: null,
      inbox: inbox({}),
      ...over,
    }) as unknown as NeedsMeItem;

  it('a question: "Recommended X" is expert only (the ★ stays), "Blocks" reads "Holds up"', () => {
    const { simple, expert } = renderBothModes(<NeedsMeCard item={card({})} onDone={() => {}} />);
    expect(expert).toContain('data-testid="needs-me-recommended"');
    expect(expert).toContain('>Blocks</span>');
    expect(simple).not.toContain('needs-me-recommended');
    expect(simple).not.toContain('>Blocks<');
    expect(simple).toContain('>Holds up</span>');
    for (const html of [simple, expert]) {
      expect(html).toContain(' Recommended</span>');
      expect(html).toMatch(/<a [^>]*href="\/projects\/shop\/tasks\/SHO-1"|SHO-1 Checkout \(in progress\)/);
      expect(html).toContain('data-answer-key="a"');
      expect(html).toContain('aria-label="Open Which DB?"');
    }
  });

  it('a health item: "Blocks node …", "Open in Inbox" and gate names are expert only; Got it stays', () => {
    const health = card({
      kind: 'health',
      title: 'Node pi5 is offline',
      recommended: null,
      blocks: [{ type: 'node', id: 'n1', label: 'node pi5', status: null }],
      inbox: inbox({ type: 'health', options: [], default_option: null, recommended_option: null, gate: 'deploy' }),
    });
    const { simple, expert } = renderBothModes(<NeedsMeCard item={health} onDone={() => {}} />);
    expect(expert).toContain('node pi5');
    expect(expert).toContain('>Open in Inbox</button>');
    expect(simple).not.toContain('needs-me-blocks');
    expect(simple).not.toContain('Open in Inbox');
    expect(simple).not.toContain('deploy');
    for (const html of [simple, expert]) expect(html).toContain('>Got it</button>');
  });
});
