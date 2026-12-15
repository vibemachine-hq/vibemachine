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
});
