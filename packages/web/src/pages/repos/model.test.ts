import type { Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { repoBody, repoForm, repoHosting } from './model.js';

const repo = {
  id: 'R1',
  version: 3,
  name: 'app',
  role: 'code',
  remote: 'https://github.com/me/app.git',
  path: 'repos/app',
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  credential: 'GH_BOT',
  mirrors: [],
  push_allow: [],
  push_deny: [],
  agent_branch_pattern: 'vibem/*',
} as unknown as Repo;

describe('repo form (task 339)', () => {
  it('a new repo sends only what was filled in', () => {
    const f = { ...repoForm(null), name: ' docs ', role: 'reference' as const };
    expect(repoBody(f, null)).toEqual({ name: 'docs', role: 'reference' });
    expect(repoBody({ ...f, remote: 'git@github.com:me/d.git', readonly: true, credential: '' }, null)).toEqual({
      name: 'docs',
      role: 'reference',
      remote: 'git@github.com:me/d.git',
      readonly: true,
    });
  });

  it('a pasted credential is sent as {value} (VM-68)', () => {
    const f = repoForm(null);
    expect(repoBody({ ...f, name: 'lib', credentialValue: 'u:p' }, null)).toMatchObject({
      credential: { value: 'u:p' },
    });
    expect(repoBody({ ...repoForm(repo), credentialValue: 'new' }, repo)).toEqual({ credential: { value: 'new' } });
  });

  it('an edit sends changed fields; clearing the credential sends null', () => {
    const f = repoForm(repo);
    expect(repoBody(f, repo)).toEqual({});
    expect(repoBody({ ...f, merge_to: 'develop', credential: '' }, repo)).toEqual({
      merge_to: 'develop',
      credential: null,
    });
  });
});

describe('repoHosting (task 324)', () => {
  const builtin = { kind: 'builtin', url: 'http://10.0.0.2:3100/git', poll_minutes: 5 };
  it('tells provider-hosted repos from generic remotes', () => {
    expect(
      repoHosting({ remote: 'http://10.0.0.2:3100/git/shop-workspace.git', credential: null }, builtin),
    ).toMatchObject({
      label: 'builtin',
      generic: false,
    });
    const gh = repoHosting({ remote: 'https://github.com/o/r.git', credential: 'GH_BOT' }, builtin);
    expect(gh).toMatchObject({ label: 'generic', generic: true });
    expect(gh.features).toContain('credential GH_BOT');
    expect(gh.features).toContain('polled every 5 min');
    expect(repoHosting({ remote: 'git@github.com:o/r.git', credential: null }, builtin).label).toBe('generic · ssh');
    expect(repoHosting({ remote: 'gitea:me/app', credential: null }, { ...builtin, kind: 'gitea' }).label).toBe(
      'gitea',
    );
    expect(repoHosting({ remote: '', credential: null }, builtin).label).toBe('local only');
  });
});
