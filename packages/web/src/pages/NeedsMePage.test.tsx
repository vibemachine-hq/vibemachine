// 'Needs me' page states (VM-2087): the summary names a failed read and the error offers Retry.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { needsMeKey } from './needs-me/model.js';
import { NeedsMePage } from './NeedsMePage.js';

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
