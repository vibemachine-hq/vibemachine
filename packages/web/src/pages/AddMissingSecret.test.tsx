// VM-2567: a missing secret added from the project banner is stored by name only; the dialog shows the scope to choose.
// No DOM here: the dialog is rendered once and its save function is taken from react-query (as SecretDialog.test.tsx).
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi, beforeAll } from 'vitest';
import { AddMissingSecret } from './ProjectSecretNeeds.js';
import { preloadPages } from '../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('AddMissingSecret stores the secret without a project scope and says so', async () => {
  let mutationFn: (() => Promise<unknown>) | undefined;
  const setOptions = MutationObserver.prototype.setOptions;
  vi.spyOn(MutationObserver.prototype, 'setOptions').mockImplementation(function (this: MutationObserver, o) {
    mutationFn = o.mutationFn as () => Promise<unknown>;
    return setOptions.call(this, o);
  });
  const html = renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <AddMissingSecret name="LIB_TOKEN" existing={[]} onClose={() => undefined} />
    </QueryClientProvider>,
  );
  expect(html).toContain('No project chosen: stays on the master, by name only');
  let body: Record<string, unknown> = {};
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return Promise.resolve(new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } }));
  });
  await mutationFn!();
  expect(body.name).toBe('LIB_TOKEN');
  expect(body).not.toHaveProperty('project_ids');
});
