// VM-2464: what the secret dialog shows as the scope is what it stores. There is no DOM here: the dialog is rendered in the
// state after a chip was removed, and its save function is taken from react-query.
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Secret } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretDialog } from './VaultSettings.js';

const SHOP = '01PROJECTSHOP0000000000000A';
const BLOG = '01PROJECTBLOG0000000000000B';
const secret = { name: 'STRIPE_KEY', version: 1, project_ids: [SHOP], created_for: null } as unknown as Secret;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The dialog's text and the body its Save sends. */
async function save(props: Partial<Parameters<typeof SecretDialog>[0]>) {
  let mutationFn: (() => Promise<unknown>) | undefined;
  const setOptions = MutationObserver.prototype.setOptions;
  vi.spyOn(MutationObserver.prototype, 'setOptions').mockImplementation(function (this: MutationObserver, o) {
    mutationFn = o.mutationFn as () => Promise<unknown>;
    return setOptions.call(this, o);
  });
  const html = renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <SecretDialog project={undefined} existing={[secret]} replacing={null} onClose={() => undefined} {...props} />
    </QueryClientProvider>,
  );
  let body: Record<string, unknown> = {};
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return Promise.resolve(new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } }));
  });
  await mutationFn!();
  return { html, body };
}

describe('SecretDialog scope', () => {
  it('replacing without any project left takes the secret away from all of them', async () => {
    const { html, body } = await save({ replacing: { ...secret, project_ids: [] } });
    expect(html).toContain('No project chosen: stays on the master, by name only');
    expect(body).toMatchObject({ name: 'STRIPE_KEY', project_ids: [] });
  });

  it('replacing sends the projects shown', async () => {
    const { html, body } = await save({ replacing: { ...secret, project_ids: [BLOG] } });
    expect(html).toContain('Their runs get it as an environment variable.');
    // …and names the project that is no longer among them (VM-2565).
    expect(html).toContain('Runs of 00000A no longer get it.');
    expect(body.project_ids).toEqual([BLOG]);
  });

  it('a typed name that already exists keeps its projects, and the dialog says so', async () => {
    const { html, body } = await save({ initialName: 'STRIPE_KEY' });
    expect(html).toContain('Stays with the runs of');
    expect(html).not.toContain('No project chosen');
    expect(html).not.toContain('no longer get it');
    expect(body).not.toHaveProperty('project_ids');
  });

  it('in a project the secret is added to that project', async () => {
    const { body } = await save({ initialName: 'STRIPE_KEY', project: { id: BLOG, slug: 'blog' } });
    expect(body.project_ids).toEqual([SHOP, BLOG]);
  });
});
