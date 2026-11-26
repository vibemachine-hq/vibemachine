import { describe, expect, it } from 'vitest';
import { usableWithGit } from './service.js';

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
