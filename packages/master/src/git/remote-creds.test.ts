import type { Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { parseCredential, REMOTE_CREDS_ENV, remoteCredentialsEnv } from './remote-creds.js';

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
