// Extension interfaces and registry (task 152, SPEC §17.4): core code depends only on the interfaces; an
// implementation registered at runtime is used without core changes; concrete implementations are only named by
// the built-in registration module.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { ExtensionRegistry, type GitProvider, type Project } from '@vibem/shared';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

/** A plugin-style provider the core has never heard of. */
class AcmeGit extends FakeGitProvider {
  override readonly name = 'acme';
}

async function appWith(env: Record<string, string>, registry?: ExtensionRegistry) {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', ...env }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    ...(registry ? { extensions: registry } : {}),
  });
  return { app, db, owner };
}

describe('extension registry in the master', () => {
  it('a git provider registered at runtime is selected by VIBEM_GIT_PROVIDER and used by project creation', async () => {
    const acme = new AcmeGit();
    const { app, db, owner } = await appWith(
      { VIBEM_GIT_PROVIDER: 'acme' },
      new ExtensionRegistry().register('git', acme),
    );
    try {
      expect(app.git).toBe(acme);
      // `builtin` (task 322) is registered whenever the master has a data dir; it is only selected by default when
      // VIBEM_DATA_DIR is set explicitly.
      expect(app.extensions.names('git')).toEqual(['acme', 'none', 'builtin']);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { authorization: `Bearer ${owner}` },
        payload: { name: 'Sync Music' },
      });
      expect(res.statusCode).toBe(201);
      expect((res.json() as Project).slug).toBe('sync-music');
      expect([...acme.repos.keys()]).toContain('sync-music-workspace');
    } finally {
      await app.close();
      db.close();
    }
  });

  it('built-ins: none by default, builtin with VIBEM_DATA_DIR, gitea when configured; an unknown provider name fails at startup', async () => {
    const plain = await appWith({});
    expect(plain.app.git.name).toBe('none');
    expect(plain.app.extensions.describe('git')).toEqual([
      {
        kind: 'git',
        name: 'none',
        builtin: true,
        capabilities: { repos: false, scopedTokens: false, pullRequests: false },
      },
      {
        kind: 'git',
        name: 'builtin',
        builtin: true,
        // mergeCommit (VM-1405): the built-in server merges a given commit, not only a branch head.
        capabilities: {
          repos: true,
          scopedTokens: true,
          pullRequests: false,
          merge: true,
          mergeCommit: true,
          branchProtection: true,
        },
      },
    ]);
    await plain.app.close();
    plain.db.close();
    const gitea = await appWith({ VIBEM_GITEA_URL: 'http://gitea.invalid:3000' });
    expect(gitea.app.git.name).toBe('gitea');
    await gitea.app.close();
    gitea.db.close();
    const dataDir = mkdtempSync(join(tmpdir(), 'vibem-ext-'));
    try {
      const hosted = await appWith({ VIBEM_DATA_DIR: dataDir });
      expect(hosted.app.git.name).toBe('builtin');
      await hosted.app.close();
      hosted.db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
    await expect(appWith({ VIBEM_GIT_PROVIDER: 'github' })).rejects.toThrow(
      'unknown git "github" (registered: none, builtin)',
    );
  });

  it('a plugin can replace a built-in by registering under its name first', async () => {
    const custom: GitProvider = Object.assign(new FakeGitProvider(), { name: 'none' });
    const { app, db } = await appWith({}, new ExtensionRegistry().register('git', custom));
    expect(app.git).toBe(custom);
    await app.close();
    db.close();
  });
});

/**
 * Concrete implementations and the only non-test modules allowed to import them. Everything else (services, routes,
 * the loop) must go through the interfaces from `@vibem/shared` and the registry.
 */
const CONCRETE: Record<string, readonly string[]> = {
  'git/gitea.js': ['git/factory.ts', 'git/index.ts', 'git/gitea-adapter.ts'],
  'git/gitea-adapter.js': ['extensions.ts', 'git/forgejo-adapter.ts'],
  'git/forgejo-adapter.js': ['extensions.ts'],
  'git/github-adapter.js': ['extensions.ts'],
  'git/gitlab-adapter.js': ['extensions.ts'],
  'git/bitbucket-adapter.js': ['extensions.ts'],
  'git/builtin-adapter.js': ['extensions.ts'],
  'git/fake.js': ['git/index.ts'],
  'git/factory.js': ['extensions.ts', 'git/index.ts'],
};
const CONCRETE_NAMES = /\b(GiteaProvider|FakeGitProvider|createGitProvider)\b/;
const NAME_ALLOWED = new Set([
  'extensions.ts',
  'git/index.ts',
  'git/factory.ts',
  'git/gitea.ts',
  'git/gitea-adapter.ts',
  'git/fake.ts',
]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sources(full);
    return entry.endsWith('.ts') && !entry.endsWith('.test.ts') ? [full] : [];
  });
}

describe('core depends on interfaces only', () => {
  const root = join(import.meta.dirname, '../src');
  const files = sources(root).map((f) => ({ path: relative(root, f), text: readFileSync(f, 'utf8') }));

  it('concrete implementation modules are imported only by the registration modules', () => {
    const offenders: string[] = [];
    for (const { path, text } of files) {
      for (const m of text.matchAll(/from '([^']+)'/g)) {
        const spec = m[1] ?? '';
        for (const [module, allowed] of Object.entries(CONCRETE)) {
          if (spec.endsWith(`/${module}`) || spec === `./${module.split('/')[1]}`) {
            if (!allowed.includes(path)) offenders.push(`${path} imports ${spec}`);
          }
        }
      }
      if (!NAME_ALLOWED.has(path) && CONCRETE_NAMES.test(text.replace(/^\s*(\/\/|\*).*$/gm, ''))) {
        offenders.push(`${path} names a concrete implementation`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
