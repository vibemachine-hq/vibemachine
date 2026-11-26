import type { Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { repoBody, repoForm } from './model.js';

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

  it('an edit sends changed fields; clearing the credential sends null', () => {
    const f = repoForm(repo);
    expect(repoBody(f, repo)).toEqual({});
    expect(repoBody({ ...f, merge_to: 'develop', credential: '' }, repo)).toEqual({
      merge_to: 'develop',
      credential: null,
    });
  });
});
