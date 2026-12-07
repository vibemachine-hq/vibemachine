// Per-run MCP tokens against a real throwaway Gitea (task VM-1207): `node scripts/it-services.mjs run gitea -- pnpm
// vitest run packages/master/test/gitea-run-tokens.it.test.ts`. Skipped without VIBEM_IT_GITEA_URL (never the owner's
// Gitea, CLAUDE.md rule 6). The minted token reads the run repo (read) and is refused a write; the revoke removes it.
import { describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '@vibem/shared';
import { GiteaIntegrationAdapter } from '../src/git/gitea-adapter.js';

const url = process.env.VIBEM_IT_GITEA_URL;
const token = process.env.VIBEM_IT_GITEA_TOKEN;
const owner = process.env.VIBEM_IT_GITEA_OWNER ?? 'vibem-it';

describe.skipIf(!url || !token)('Gitea per-run MCP tokens (VM-1207, live)', () => {
  const cfg = {
    name: 'gitea',
    url,
    settings: { owner },
    auth: { method: 'token', secret: token },
  } as unknown as IntegrationConfig;
  const api = (path: string, auth: string, init: RequestInit = {}) =>
    fetch(`${url}/api/v1${path}`, {
      ...init,
      headers: { authorization: `token ${auth}`, 'content-type': 'application/json' },
    });

  it('mints a read token scoped to the run repo and revokes it', async () => {
    const repo = `mcp-it-${Date.now()}`;
    const made = await api(`/orgs/${owner}/repos`, token!, {
      method: 'POST',
      body: JSON.stringify({ name: repo, private: true, auto_init: true }),
    });
    expect(made.status).toBe(201);
    const other = `${repo}-other`;
    await api(`/orgs/${owner}/repos`, token!, { method: 'POST', body: JSON.stringify({ name: other, private: true }) });

    const adapter = new GiteaIntegrationAdapter();
    const t = await adapter.runTokens.mint(cfg, { run_id: 'ITRUN1', repos: [repo], write: false, ttl_s: 600 });
    expect(t.ref).toBe('mcp-itrun1');
    expect((await api(`/repos/${owner}/${repo}`, t.token)).status).toBe(200);
    expect((await api(`/repos/${owner}/${other}`, t.token)).status).toBe(404);
    const write = await api(`/repos/${owner}/${repo}/issues`, t.token, {
      method: 'POST',
      body: JSON.stringify({ title: 'x' }),
    });
    expect(write.status).toBeGreaterThanOrEqual(400);

    await adapter.runTokens.revoke(cfg, t.ref);
    expect((await api(`/repos/${owner}/${repo}`, t.token)).status).toBe(401);
    await adapter.runTokens.revoke(cfg, t.ref); // gone already: fine

    const w = await adapter.runTokens.mint(cfg, { run_id: 'ITRUN2', repos: [repo], write: true, ttl_s: 600 });
    const issue = await api(`/repos/${owner}/${repo}/issues`, w.token, {
      method: 'POST',
      body: JSON.stringify({ title: 'from the run token' }),
    });
    expect(issue.status).toBe(201);
    await adapter.runTokens.revoke(cfg, w.ref);
    for (const r of [repo, other]) await api(`/repos/${owner}/${r}`, token!, { method: 'DELETE' });
  }, 60_000);
});
