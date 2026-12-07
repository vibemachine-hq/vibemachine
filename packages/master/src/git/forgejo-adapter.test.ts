// The forgejo adapter's own server check and preset (task VM-829); the contract and the scope probes run on recorded
// Forgejo fixtures in packages/master/test/forgejo.contract.test.ts.
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from './fetch.js';
import { CODEBERG_PRESET, ForgejoIntegrationAdapter } from './forgejo-adapter.js';
import { GiteaProvider } from './gitea.js';

const cfg: IntegrationConfig = {
  id: 'i',
  name: 'forge',
  provider: 'forgejo',
  kinds: ['git'],
  url: 'https://forge.example.com',
  settings: {},
  auth: { method: 'token', username: null, secret: 'forgejo-token-not-real', extra: {} },
};

/** A server answering `/api/v1/version` with `version` and `/api/forgejo/v1/version` with `forgejo` (else 404). */
function server(version: string, forgejo: boolean): { fetch: FetchLike; paths: string[] } {
  const paths: string[] = [];
  const fetch: FetchLike = (url) => {
    const path = new URL(url).pathname;
    paths.push(path);
    const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (path === '/api/v1/version') return json(200, { version });
    if (path === '/api/forgejo/v1/version' && forgejo) return json(200, { version });
    if (path === '/api/v1/user') return json(200, { login: 'ann', is_admin: false });
    if (path.startsWith('/api/v1/')) return json(404, { message: 'not found' });
    return json(404, {});
  };
  return { fetch, paths };
}

describe('forgejo adapter (VM-829)', () => {
  it('is the forgejo provider with the Codeberg preset and the Gitea provider as git facet', () => {
    const a = new ForgejoIntegrationAdapter();
    expect(a.name).toBe('forgejo');
    expect(a.authMethods).toEqual(['token']);
    expect(a.presets).toEqual([CODEBERG_PRESET]);
    expect(CODEBERG_PRESET).toEqual({ id: 'codeberg', label: 'Codeberg', url: 'https://codeberg.org' });
    expect(a.facets.git(cfg)).toBeInstanceOf(GiteaProvider);
  });

  it('refuses a Gitea added as Forgejo, with a hint', async () => {
    const s = server('1.24.2', false);
    const r = await new ForgejoIntegrationAdapter({ fetch: s.fetch }).test(cfg);
    expect(r).toMatchObject({ ok: false, reachable: true, version: '1.24.2' });
    expect(r.error).toBe('the server reports Gitea 1.24.2, not Forgejo: add it as a gitea integration');
    expect(s.paths).not.toContain('/api/v1/user');
  });

  it('accepts a Forgejo by its version suffix without an extra call, else by its own version endpoint', async () => {
    const suffixed = server('11.0.1+gitea-1.22.0', false);
    expect((await new ForgejoIntegrationAdapter({ fetch: suffixed.fetch }).test(cfg)).ok).toBe(true);
    expect(suffixed.paths).not.toContain('/api/forgejo/v1/version');
    const plain = server('12.0.0', true);
    const r = await new ForgejoIntegrationAdapter({ fetch: plain.fetch }).test(cfg);
    expect(r).toMatchObject({ ok: true, identity: 'ann' });
    expect(r.capabilities.find((c) => c.name === 'machine_account')?.detail).toMatch(/Forgejo site-admin/);
  });
});
