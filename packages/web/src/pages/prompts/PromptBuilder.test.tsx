import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { expect, it } from 'vitest';
import { PromptBuilder } from './PromptBuilder.js';

// Live events refetch the config and the history at any time: a Revert button they disable loses the click on it.
it('Revert stays enabled while the config and the history are refetched in the background (VM-2864)', () => {
  const entry = (seq: number, dev: object) => ({
    seq,
    version: seq,
    actor: 'owner',
    at: '2026-12-01T10:00:00.000Z',
    data: { data: { prompt_builder: { dev } } },
  });
  const configKey = ['config', 'global'];
  const historyKey = ['history', 'config', 'global'];
  const c = new QueryClient();
  c.setQueryData(historyKey, [entry(2, { verification: 'full' }), entry(1, {})]);
  for (const queryKey of [configKey, historyKey]) void c.fetchQuery({ queryKey, queryFn: () => new Promise(() => {}) });
  expect(c.isFetching()).toBe(2);
  const doc = {
    version: 2,
    data: { prompt_builder: { dev: { verification: 'full' } } },
    effective: {},
    explain: [],
  } as unknown as ConfigDocument;
  const html = renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/">
        <PromptBuilder project={null} doc={doc} />
      </StaticRouter>
    </QueryClientProvider>,
  );
  const button = /<button[^>]*>(?:<[^>]*>)*Revert</.exec(html)?.[0];
  expect(button).toBeDefined();
  expect(button).not.toContain('disabled=""');
});
