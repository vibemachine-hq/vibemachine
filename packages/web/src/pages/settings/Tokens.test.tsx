// The shown-once values of new API tokens (VM-2590): one banner each, kept until dismissed or revoked.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiTokenCreated } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';
import { forgetNewToken, forgetNewTokens, keepNewToken } from '../../lib/newTokens.js';
import { Tokens } from './VaultSettings.js';

const created = (id: string, name: string) => ({ secret: `value-of-${id}`, token: { id, name } }) as ApiTokenCreated;
const render = () =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <Tokens creating={false} onCreating={() => undefined} />
    </QueryClientProvider>,
  );

afterEach(forgetNewTokens);

it('shows every new token until it is dismissed, also when the section is opened again', () => {
  keepNewToken(created('T1', 'laptop'));
  keepNewToken(created('T2', 'ci'));
  for (const html of [render(), render()]) {
    expect(html).toContain('Copy “laptop” now — shown once:');
    expect(html).toContain('value="value-of-T1"');
    expect(html).toContain('value="value-of-T2"');
    expect(html).toContain('aria-label="Dismiss ci"');
  }
  forgetNewToken('T2');
  expect(render()).not.toContain('value-of-T2');
  expect(render()).toContain('value-of-T1');
  forgetNewTokens();
  expect(render()).not.toContain('shown once');
});
