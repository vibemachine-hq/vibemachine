// VM-2222: `vibem integration rm <AI account>` removes the account and then fails with "Cannot read properties of
// undefined (reading 'map')" and exit code 1: DELETE /integrations/:ref of a Claude or Codex account answers without
// `deleted_secrets` (integrations/legacy-bridge.ts delete(), hidden by `as never`).
// Expected: docs/API.md DELETE /integrations/:ref → {ok, unused_secrets[], deleted_secrets[]}, for every provider.
import type { FetchLike } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../../../../packages/master/src/db/data-migrations.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { routes } from '../../../../packages/shared/src/index.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
beforeEach(async () => {
  db = memoryDb();
  // As every master at its start: integrations are served from the account and git provider records.
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: createLogger({ level: 'silent' }), db, tokens });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
});

/** The CLI's requests go straight into the app (no port). */
const fetch = (async (url: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
  const u = new URL(String(url));
  const res = await app.inject({
    method: (init?.method ?? 'GET') as 'GET',
    url: u.pathname + u.search,
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    ...(init?.body !== undefined ? { payload: init.body } : {}),
  });
  return new Response(res.body === '' ? null : res.body, { status: res.statusCode, headers: res.headers as never });
}) as unknown as FetchLike;

const vibem = async (argv: string[], stdin?: string) => {
  const env = { VIBEM_API: 'http://master.test', VIBEM_TOKEN: owner };
  const io = fakeIO({ env, fetch, ...(stdin !== undefined ? { stdin } : {}) });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
};
const add = async (name: string, provider: string, url: string[] = []) => {
  const r = await vibem(['integration', 'add', name, '--provider', provider, ...url, '--token', '-'], 'fake-token-1234\n'); // secret-scan: allow (fake)
  expect(r.code, r.err).toBe(0);
};

describe('removing an integration', () => {
  it('control: a git provider is removed and the command says so', async () => {
    await add('forge', 'gitea', ['--url', 'https://gitea.example.com']);
    const r = await vibem(['integration', 'rm', 'forge']);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('removed integration forge');
  });

  it('an AI account is removed and the command says so', async () => {
    await add('claude-b', 'claude');
    expect(db.repos.accounts.list().map((a) => a.name)).toEqual(['claude-b']);
    const r = await vibem(['integration', 'rm', 'claude-b']);
    expect(db.repos.accounts.list()).toEqual([]);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('removed integration claude-b');
  });

  it('the answer of the API has the documented fields', async () => {
    await add('claude-b', 'claude');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/integrations/claude-b?delete_secret=true',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(res.statusCode).toBe(200);
    expect(routes.deleteIntegration.response.safeParse(res.json()).success, res.body).toBe(true);
  });
});
