import type { GitAccount, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider, GitProviderError, NoGitProvider, type GitProvider } from '../git/index.js';

describe('project git account API (task VM-795)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let tokens: TokenService;
  let owner: string;

  async function start(git: GitProvider) {
    mdb = memoryDb();
    tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
    });
  }
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  const call = async (method: 'GET' | 'POST', url: string, bearer = owner) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(method === 'POST' ? { payload: {} } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const project = async (name: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${owner}` },
      payload: { name },
    });
    return res.json() as Project;
  };
  const liveRun = (p: Project) =>
    mdb.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never) as Run;

  it('machine mode: account state, live runs, owner-only re-issue refused while runs are live', async () => {
    const git = new FakeGitProvider('vibem');
    await start(git);
    const p = await project('Shop');
    const fresh = await call('GET', `/projects/${p.id}/git-account`);
    expect(fresh.status).toBe(200);
    expect(fresh.body).toEqual({
      project_id: p.id,
      mode: 'machine',
      provider: 'fake',
      kind: 'fake',
      user: 'vibem-shop',
      exists: false,
      created_at: null,
      tokens: null,
      live_runs: 0,
      error: null,
    } satisfies GitAccount);

    await git.issueScopedToken({ principal: 'shop', repos: [], tokenName: 'run-1' });
    await git.issueScopedToken({ principal: 'shop', repos: [], tokenName: 'run-1-push' });
    const run = liveRun(p);
    const ctl = tokens.create({ scope: `controller:${p.id}` }).secret;
    const seen = await call('GET', `/projects/${p.id}/git-account`, ctl);
    expect(seen.body).toMatchObject({ exists: true, tokens: 2, live_runs: 1 });

    expect((await call('POST', `/projects/${p.id}/git-account/reissue`, ctl)).status).toBe(403);
    const refused = await call('POST', `/projects/${p.id}/git-account/reissue`);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: { message: expect.stringContaining('1 run of this project is live') },
    });
    expect(git.calls.some((c) => c.startsWith('revokePrincipal'))).toBe(false);

    mdb.repos.runs.update(run.id, { status: 'succeeded' } as never);
    const done = await call('POST', `/projects/${p.id}/git-account/reissue`);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ ok: true, revoked: true, account: { exists: false, live_runs: 0 } });
    expect(git.calls).toContain('revokePrincipal:shop');
    // Nothing left to revoke: still fine, revoked false.
    expect((await call('POST', `/projects/${p.id}/git-account/reissue`)).body).toMatchObject({ revoked: false });
  });

  it('regular mode and no provider: no machine account, re-issue refused', async () => {
    const regular = new FakeGitProvider('vibem');
    regular.capabilities.scopedTokens = false;
    await start(regular);
    const p = await project('Plain');
    expect((await call('GET', `/projects/${p.id}/git-account`)).body).toMatchObject({
      mode: 'regular',
      user: null,
      exists: null,
    });
    const refused = await call('POST', `/projects/${p.id}/git-account/reissue`);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { message: expect.stringContaining('no machine account') } });
    await app.close();
    mdb.close();

    await start(new NoGitProvider());
    const q = await project('Bare');
    expect((await call('GET', `/projects/${q.id}/git-account`)).body).toMatchObject({ mode: 'none', kind: 'none' });
    expect((await call('POST', `/projects/${q.id}/git-account/reissue`)).status).toBe(409);
    expect((await call('GET', `/projects/nope/git-account`)).status).toBe(404);
  });

  it('reports a provider failure without failing the request', async () => {
    const git = new FakeGitProvider('vibem');
    await start(git);
    const p = await project('Down');
    git.failWith = new GitProviderError('unavailable', 'gitea is down');
    const res = await call('GET', `/projects/${p.id}/git-account`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: 'machine', error: 'gitea is down', exists: null });
  });
});
