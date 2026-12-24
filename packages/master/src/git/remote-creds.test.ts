import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { parseCredential, REMOTE_CREDS_ENV, remoteCredentialsEnv, repoCredential } from './remote-creds.js';

const repo = (over: Partial<Repo>): Repo =>
  ({
    name: 'code',
    role: 'code',
    remote: 'https://github.com/o/code.git',
    credential: null,
    ...over,
  }) as Repo;

describe('remote credentials of generic remotes (task 332)', () => {
  it('parses user:password and bare tokens', () => {
    expect(parseCredential('bot:s3:cr3t')).toEqual({ username: 'bot', password: 's3:cr3t' });
    expect(parseCredential('ghp_abc\n')).toEqual({ username: 'git', password: 'ghp_abc' });
    expect(parseCredential(':tok')).toEqual({ username: 'git', password: ':tok' });
  });

  it('lists the http(s) repos naming a readable secret; others are skipped and reported', () => {
    const values: Record<string, string> = { GH: 'bot:pw', TOK: 'glpat-1' };
    const vault = {
      reveal: (name: string) => {
        if (!(name in values)) throw new Error('secret not found');
        return values[name]!;
      },
    };
    const errors: string[] = [];
    const env = remoteCredentialsEnv(
      [
        repo({ name: 'workspace', role: 'workspace', remote: 'http://gitea/o/ws.git' }),
        repo({ name: 'code', credential: 'GH' }),
        repo({ name: 'lib', remote: 'https://gitlab.com/o/lib.git', credential: 'TOK' }),
        repo({ name: 'ssh', remote: 'git@host:o/x.git', credential: 'GH' }),
        repo({ name: 'gone', credential: 'MISSING' }),
      ],
      vault,
      (r, m) => errors.push(`${r}: ${m}`),
    );
    expect(JSON.parse(env[REMOTE_CREDS_ENV]!)).toEqual([
      { repo: 'code', remote: 'https://github.com/o/code.git', username: 'bot', password: 'pw' },
      { repo: 'lib', remote: 'https://gitlab.com/o/lib.git', username: 'git', password: 'glpat-1' },
    ]);
    expect(errors).toEqual(['gone: secret not found']);
    expect(remoteCredentialsEnv([repo({})], vault)).toEqual({});
  });
});

describe('the credential at a repo remote (VM-2429)', () => {
  const login = { username: 'vibem', password: 'provider' };
  const of = (over: Partial<Repo>, secret: string | null = 'bot:own') =>
    repoCredential(repo(over), { reveal: () => secret, provider: async () => login });

  it('own secret, else the provider with provider access, else none', async () => {
    const own = { username: 'bot', password: 'own' };
    expect(await of({ credential: 'S', provider_access: true })).toEqual(own);
    expect(await of({ credential: 'S', provider_access: false })).toEqual(own);
    expect(await of({ provider_access: true })).toEqual(login);
    expect(await of({ provider_access: false })).toBeNull();
    // A secret that is gone never opens the provider's to a repo without access.
    expect(await of({ credential: 'S', provider_access: false }, null)).toBeNull();
    expect(await of({ credential: 'S', provider_access: true }, null)).toEqual(login);
  });

  it('nothing else asks a provider for its credential', () => {
    const src = join(import.meta.dirname, '..');
    const direct = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .flatMap((f) =>
        readFileSync(join(src, f), 'utf8')
          .split('\n')
          .filter((line) => /\.gitCredential\b/.test(line) && !/^\s*\*/.test(line) && !/\bprovider: \(\) =>/.test(line))
          .map(() => f.replaceAll('\\', '/')),
      )
      .sort();
    // A new reader of a repo goes through `repoCredential`. These five check the remote themselves:
    expect(direct).toEqual([
      'api/git.ts', // a remote the provider says it hosts, before its project exists
      'app.ts', // a remote given as a provider ref (`inspectRemote`)
      'projects/folder-import.ts', // pushes into the workspace repo the provider just provisioned (`fill`)
      'projects/history.ts', // pushes into a repo the provider just provisioned
      'runs/dispatch.ts', // node credentials, only for repos with provider access
    ]);
  });
});
