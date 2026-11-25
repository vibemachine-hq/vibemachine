import { describe, expect, it } from 'vitest';
import { RepoCreate, repoRemoteProblem } from './repo.js';

describe('repo remotes (task 235)', () => {
  it('accepts http(s)/ssh URLs, scp-like ssh and provider refs', () => {
    for (const ok of [
      '',
      'https://gitea.lan:3000/org/repo.git',
      'http://10.0.1.185:8085/o/r.git',
      'https://user@host/o/r.git',
      'ssh://git@gitea.example.com:2222/o/r.git',
      'git@github.com:o/r.git',
      'gitea:owner/syncmusic-internal',
    ]) {
      expect(repoRemoteProblem(ok), ok).toBeUndefined();
    }
  });

  it('refuses local paths, file://, remote helpers, other schemes and passwords in URLs', () => {
    for (const bad of [
      'ext::sh -c touch% /tmp/pwned',
      'fd::17',
      'file:///srv/repo.git',
      '/srv/repo.git',
      '../other',
      'repo',
      'ftp://host/x',
      'https://user:secret@host/o/r.git',
      'host:o/r.git',
    ]) {
      expect(repoRemoteProblem(bad), bad).toBeTruthy();
    }
    expect(RepoCreate.safeParse({ name: 'x', remote: 'ext::sh' }).success).toBe(false);
  });

  // Task 244 (testing session 15): expected to fail until the fix; then turn these into plain `it`.
  it.fails('refuses ssh hosts and users starting with "-" (option injection, task 244)', () => {
    for (const bad of ['ssh://-oProxyCommand=touch/x', 'ssh://git@-oProxyCommand=x/o/r.git']) {
      expect(repoRemoteProblem(bad), bad).toBeTruthy();
    }
  });

  it.fails('refuses "." and ".." as owner or repo of a provider ref (task 244)', () => {
    for (const bad of ['gitea:../..', 'gitea:./x', 'gitea:o/..']) {
      expect(repoRemoteProblem(bad), bad).toBeTruthy();
    }
  });
});
