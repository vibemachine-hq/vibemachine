import { describe, expect, it } from 'vitest';
import { repoHostMcp, usableWithGit } from './service.js';

describe('usableWithGit (task 343)', () => {
  const gitea = { env: { GITEA_HOST: '${VIBEM_GITEA_URL}', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' } };
  const plain = { env: { FOO: 'bar' } };

  it('keeps servers that need the Gitea URL only on a gitea provider', () => {
    expect(usableWithGit(gitea, 'gitea')).toBe(true);
    expect(usableWithGit(gitea, 'builtin')).toBe(false);
    expect(usableWithGit(gitea, 'none')).toBe(false);
    expect(usableWithGit(gitea, undefined)).toBe(false);
  });

  it('keeps every other server', () => {
    expect(usableWithGit(plain, 'builtin')).toBe(true);
    expect(usableWithGit({ env: {} }, undefined)).toBe(true);
  });
});

describe('repoHostMcp (VM-1666)', () => {
  const dev = ['context7', 'gitea'];
  it('keeps gitea in the default list for a Gitea repo host', () => {
    const r = repoHostMcp('dev', dev, 'gitea');
    expect(r.names).toEqual(dev);
    expect(r.note).toContain('repo host is gitea');
  });
  it.each([
    ['github', 'the repo host is github'],
    ['gitlab', 'the repo host is gitlab'],
    ['builtin', 'built-in git'],
    ['none', 'no repo host'],
    [undefined, 'no repo host'],
  ])('drops gitea from the default list for %s', (host, why) => {
    const r = repoHostMcp('test', ['playwright', 'gitea'], host);
    expect(r.names).toEqual(['playwright']);
    expect(r.note).toContain('gitea left out of the default list');
    expect(r.note).toContain(why);
  });
  it('keeps a list the owner set as it is', () => {
    expect(repoHostMcp('dev', ['gitea'], 'github')).toEqual({ names: ['gitea'], note: null });
    expect(repoHostMcp('dev', ['gitea', 'context7'], 'github')).toEqual({ names: ['gitea', 'context7'], note: null });
  });
  it('leaves modes without gitea alone', () => {
    expect(repoHostMcp('controller', ['vibem'], 'github')).toEqual({ names: ['vibem'], note: null });
  });
});
