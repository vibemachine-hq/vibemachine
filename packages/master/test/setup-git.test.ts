// Setup wizard git provider (task VM-44): GET /auth/setup offers builtin/gitea/none; POST /auth/setup/git-test checks
// a Gitea instance with the pasted token before setup (setup code required, nothing stored); POST /auth/setup with
// `git` adds the Gitea provider (token auto-stored as GITEA_TOKEN_<host>) and makes it the default — or makes the
// built-in / generic choice the default. The token never shows up in responses, events or logs.
import { Writable } from 'node:stream';
import { ExtensionRegistry, type GitProvider, type GitProviderEntry, type Secret } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import { setupProviderName } from '../src/git/providers.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { startFakeGitea, type FakeGitea } from './fake-gitea.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const CODE = 'TEST-SETUP-CODE-0044';
const PASSWORD = 'correct horse battery';
const TOKEN = 'gitea-admin-token-0123456789abcdef';

describe('setup wizard: git provider choice (task VM-44)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let gitea: FakeGitea;
  let logs: string;

  beforeEach(async () => {
    db = memoryDb(Date.now()); // logins expire by the real clock, at most 30 days after a row's created_at
    gitea = await startFakeGitea({ token: TOKEN });
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    const redactor = new Redactor();
    logs = '';
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        logs += chunk.toString();
        cb();
      },
    });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_GIT_PROVIDER: 'builtin' }),
      logger: createLogger({ level: 'trace', redactor, destination }),
      redactor,
      vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor }),
      db,
      auth: new AuthService({ repos: db.repos, transaction: db.transaction, hasher: fakeHasher, setupCode: CODE }),
      extensions: registry,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await gitea.close();
    db.close();
  });

  const call = (method: string, url: string, payload?: unknown, cookie?: string) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      remoteAddress: '10.0.0.9',
      ...(cookie ? { headers: { cookie } } : {}),
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });
  const giteaChoice = (extra: Record<string, unknown> = {}) => ({
    kind: 'gitea',
    url: gitea.url,
    token: TOKEN,
    ...extra,
  });
  const setup = async (git: unknown) => {
    const res = await call('POST', '/auth/setup', { password: PASSWORD, setup_code: CODE, git });
    expect(res.statusCode, res.body).toBe(201);
    const c = res.cookies.find((x) => x.name === 'vibem_session')!;
    return `${c.name}=${c.value}`;
  };

  it('offers builtin, gitea and generic before setup', async () => {
    const res = await call('GET', '/auth/setup');
    expect(res.json().git).toEqual({ provider: 'builtin', choices: ['builtin', 'gitea', 'none'] });
  });

  it('tests a Gitea instance with the pasted token before setup, without storing anything', async () => {
    const ok = await call('POST', '/auth/setup/git-test', { setup_code: CODE, git: giteaChoice() });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({
      kind: 'gitea',
      ok: true,
      owner: 'vibem-admin',
      version: '1.22.6',
      capabilities: { repos: true },
    });
    expect(ok.body).not.toContain(TOKEN);
    expect(gitea.requests.some((r) => r.authorization === `token ${TOKEN}`)).toBe(true);

    const bad = await call('POST', '/auth/setup/git-test', { setup_code: CODE, git: giteaChoice({ token: 'wrong' }) });
    expect(bad.statusCode).toBe(200);
    expect(bad.json()).toMatchObject({ ok: false });
    expect(bad.json().error).toMatch(/401|token/i);

    // The setup code guards it like setup itself; nothing was stored.
    const noCode = await call('POST', '/auth/setup/git-test', { setup_code: 'WRONG', git: giteaChoice() });
    expect(noCode.statusCode).toBe(403);
    expect(db.repos.secrets.list().length).toBe(0);
    expect(db.repos.integrations.list().filter((i) => i.source !== 'builtin')).toEqual([]);
    expect(logs).not.toContain(TOKEN);
  });

  it('setup with Gitea adds it as the default, its token auto-stored; new projects are created there', async () => {
    const cookie = await setup(giteaChoice());
    const name = setupProviderName(gitea.url);
    expect(name).toBe('gitea-127-0-0-1');
    const list = (await call('GET', '/git/providers', undefined, cookie)).json().items as GitProviderEntry[];
    const added = list.find((p) => p.name === name)!;
    expect(added).toMatchObject({
      kind: 'gitea',
      url: gitea.url,
      is_default: true,
      token_secret: 'GITEA_TOKEN_127_0_0_1',
    });
    const secrets = (await call('GET', '/secrets', undefined, cookie)).json().items as Secret[];
    expect(secrets.find((s) => s.name === added.token_secret)).toMatchObject({
      created_for: `integration:${added.integration}`,
      used_by: [expect.objectContaining({ kind: 'integration', id: added.integration })],
    });

    const project = await call(
      'POST',
      '/projects',
      { slug: 'wizard-demo', name: 'Wizard demo', repos: [{ name: 'app' }] },
      cookie,
    );
    expect(project.statusCode, project.body).toBe(201);
    expect(project.json().git_provider).toBe(name);
    expect([...gitea.repos.keys()].some((r) => r.startsWith('wizard-demo'))).toBe(true);

    // Setup is over: the pre-setup endpoints answer 409.
    expect((await call('POST', '/auth/setup/git-test', { setup_code: CODE, git: giteaChoice() })).statusCode).toBe(409);
    expect(JSON.stringify(db.repos.events.list({ limit: 500 }))).not.toContain(TOKEN);
    expect(logs).not.toContain(TOKEN);
  });

  it('setup with the generic choice makes `none` the default; builtin stays available', async () => {
    const cookie = await setup({ kind: 'none' });
    const list = (await call('GET', '/git/providers', undefined, cookie)).json().items as GitProviderEntry[];
    expect(list.find((p) => p.is_default)?.name).toBe('none');
    expect(list.map((p) => p.name)).toContain('builtin');
  });

  it('refuses a choice this master cannot apply before setting the password', async () => {
    const res = await call('POST', '/auth/setup', {
      password: PASSWORD,
      setup_code: CODE,
      git: { kind: 'gitea', url: 'ftp://x', token: TOKEN },
    });
    expect(res.statusCode).toBe(400);
    expect((await call('GET', '/auth/me')).json().setup_required).toBe(true);
  });
});
