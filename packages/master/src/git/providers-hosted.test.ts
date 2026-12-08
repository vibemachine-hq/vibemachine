// GitHub and GitLab providers added at runtime (task VM-16): POST /git/providers with kind github|gitlab, a pasted
// token becomes GITHUB_TOKEN_<host> / GITLAB_TOKEN_<host>, the list shows kind and capabilities, projects use them.
import { ExtensionRegistry, type GitProvider, type GitProviderEntry } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { Redactor } from '../redact.js';
import { SecretVault } from '../secrets/index.js';
import { FakeGitProvider } from './fake.js';
import { GitHubProvider } from './github.js';
import { GitLabProvider } from './gitlab.js';
import { GitProviderService } from './providers.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

const TOKEN = 'fake-github-token-for-tests'; // no ghp_ shape: secret scan and GitHub push protection (VM-59)

describe('GitHub/GitLab providers over the API (VM-16)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let vault: SecretVault;
  let owner: string;

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    const redactor = new Redactor();
    vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_GIT_PROVIDER: 'builtin' }),
      logger: pino({ level: 'silent' }),
      redactor,
      vault,
      db,
      tokens,
      extensions: registry,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const api = (method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });

  it('adds GitHub and GitLab with pasted tokens; the list shows kind, capabilities and no error', async () => {
    const gh = await api('POST', '/git/providers', {
      name: 'github',
      kind: 'github',
      url: 'https://github.com',
      owner: 'acme',
      token_secret: { value: TOKEN },
    });
    expect(gh.statusCode, gh.body).toBe(201);
    expect(gh.body).not.toContain(TOKEN);
    expect(gh.json()).toMatchObject({
      name: 'github',
      kind: 'github',
      url: 'https://github.com',
      owner: 'acme',
      token_secret: 'GITHUB_TOKEN_GITHUB_COM',
      error: null,
      capabilities: {
        repos: true,
        scoped_tokens: false,
        pull_requests: true,
        branch_protection: true,
        merge: true,
        push_events: true,
      },
    });
    expect(vault.reveal('GITHUB_TOKEN_GITHUB_COM')).toBe(TOKEN);

    const gl = await api('POST', '/git/providers', {
      name: 'gitlab-work',
      kind: 'gitlab',
      url: 'https://gitlab.example.com/',
      owner: 'team/sub',
      token_secret: { value: 'fake-gitlab-token-for-tests' },
    });
    expect(gl.statusCode, gl.body).toBe(201);
    expect(gl.json()).toMatchObject({ kind: 'gitlab', token_secret: 'GITLAB_TOKEN_GITLAB_EXAMPLE_COM', error: null });

    const list = (await api('GET', '/git/providers')).json().items as GitProviderEntry[];
    expect(list.map((p) => [p.name, p.kind])).toEqual(
      expect.arrayContaining([
        ['github', 'github'],
        ['gitlab-work', 'gitlab'],
      ]),
    );
    // The name `github` is free (only none/builtin/gitea are reserved); a renamed GitHub keeps its kind.
    const renamed = await api('PATCH', '/git/providers/github', { name: 'gh-acme' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({ name: 'gh-acme', kind: 'github' });
  });

  it('kind defaults to gitea; unknown kinds are rejected', async () => {
    const plain = await api('POST', '/git/providers', {
      name: 'gitea-home',
      url: 'http://gitea.lan:3000',
      token_secret: { value: 'gitea-token-0123456789' },
    });
    expect(plain.statusCode, plain.body).toBe(201);
    expect(plain.json()).toMatchObject({ kind: 'gitea', token_secret: 'GITEA_TOKEN_GITEA_LAN' });
    const bad = await api('POST', '/git/providers', {
      name: 'bb',
      kind: 'bitbucket',
      url: 'https://bitbucket.org',
      token_secret: { value: 'x' },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('GitProviderService with hosted kinds (VM-16)', () => {
  it('builds GitHub/GitLab rows with createHosted, and refuses them when this master has no factory', async () => {
    const db = memoryDb();
    try {
      const registry = new ExtensionRegistry();
      registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
      const env = { gitProvider: 'builtin', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: 'T' };
      const built: { kind: string; url: string; owner: string | null; tokenSecret: string | null }[] = [];
      const svc = new GitProviderService({
        repos: db.repos,
        registry,
        env,
        createGitea: () => new NamedFake('gitea'),
        createHosted: (cfg) => {
          built.push(cfg);
          return cfg.kind === 'github'
            ? new GitHubProvider({ url: cfg.url, token: () => 't' })
            : new GitLabProvider({ url: cfg.url, token: () => 't' });
        },
      });
      svc.seed();
      svc.create({ name: 'gh', kind: 'github', url: 'https://github.com/', token_secret: 'GH' }, 'owner');
      svc.create({ name: 'gl', kind: 'gitlab', url: 'https://gitlab.com', owner: 'g', token_secret: 'GL' }, 'owner');
      expect(svc.get('gh')).toBeInstanceOf(GitHubProvider);
      expect(svc.get('gl')).toBeInstanceOf(GitLabProvider);
      expect(built).toEqual([
        { kind: 'github', url: 'https://github.com', owner: null, tokenSecret: 'GH', name: 'gh' },
        { kind: 'gitlab', url: 'https://gitlab.com', owner: 'g', tokenSecret: 'GL', name: 'gl' },
      ]);
      svc.setDefault('gh', 'owner');
      expect(svc.forNewProject().git).toBeInstanceOf(GitHubProvider);

      const bare = new GitProviderService({
        repos: db.repos,
        registry,
        env,
        createGitea: () => new NamedFake('gitea'),
      });
      expect(() =>
        bare.create({ name: 'gh2', kind: 'github', url: 'https://github.com', token_secret: 'GH' }, 'owner'),
      ).toThrow(/github providers are not available/);
    } finally {
      db.close();
    }
  });
});
