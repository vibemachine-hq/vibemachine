/** One line for a page whose reads all failed (VM-2738). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageReads } from './PageReads.js';

type State = { data?: unknown; error?: Error; fetching?: boolean };

function page(states: State[]) {
  const client = new QueryClient();
  states.forEach((s, i) =>
    client
      .getQueryCache()
      .build(client, { queryKey: ['page', i] })
      .setState({
        data: s.data,
        error: s.error ?? null,
        errorUpdateCount: s.error || s.fetching ? 1 : 0,
        status: s.error ? 'error' : s.data === undefined ? 'pending' : 'success',
        fetchStatus: s.fetching ? 'fetching' : 'idle',
      }),
  );
  return renderToString(
    <QueryClientProvider client={client}>
      <PageReads what="the usage" keys={[['page']]}>
        <p>cards</p>
      </PageReads>
    </QueryClientProvider>,
  );
}
const failed: State = { error: new Error('Database is locked.') };

describe('PageReads', () => {
  it('says once that the page did not load when every read failed, and hides the cards', () => {
    const html = page([failed, failed, failed]);
    expect(html.match(/data-testid="load-error"/g)).toHaveLength(1);
    expect(html).toContain('Could not load the usage: Database is locked.');
    expect(html).toContain('>Retry</button>');
    expect(html).toContain('<div class="hidden"><p>cards</p></div>');
  });

  it('keeps the line while a failed read is asked again', () => {
    const html = page([failed, { fetching: true }]);
    expect(html).toContain('Could not load the usage: Database is locked.');
    expect(html).toContain('Retrying…');
  });

  it.each([
    ['one read answered', [failed, { data: [] }]],
    ['one read is still out for the first time', [failed, {}]],
    ['a refresh failed but the data is there', [{ ...failed, data: [] }]],
    ['nothing was read', []],
  ] as [string, State[]][])('leaves the cards alone when %s', (_name, states) => {
    const html = page(states);
    expect(html).not.toContain('load-error');
    expect(html).toContain('<div class="contents"><p>cards</p></div>');
  });
});
