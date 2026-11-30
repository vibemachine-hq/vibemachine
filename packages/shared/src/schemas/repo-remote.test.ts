import { describe, expect, it } from 'vitest';
import { parseProviderRef, RepoCreate, repoRemoteProblem } from './repo.js';

describe('repo remotes (task 235)', () => {
  it('accepts http(s)/ssh URLs, scp-like ssh and provider refs', () => {
    for (const ok of [
      '',
      'https://gitea.lan:3000/org/repo.git',
      'https://gitea.example.com/o/r.git',
      'https://user@host/o/r.git',
      'ssh://git@gitea.example.com:2222/o/r.git',
      'git@github.com:o/r.git',
      'gitea:owner/syncmusic-internal',
      // Named providers (task VM-48); the master resolves the ref against the project's provider on save.
      'home-gitea:agent/app',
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
      'Host:o/r.git',
      'host:o/r/x',
    ]) {
      expect(repoRemoteProblem(bad), bad).toBeTruthy();
    }
    expect(RepoCreate.safeParse({ name: 'x', remote: 'ext::sh' }).success).toBe(false);
  });

  it('refuses ssh hosts and users starting with "-" (option injection, task 244)', () => {
    for (const bad of [
      'ssh://-oProxyCommand=touch/x',
      'ssh://git@-oProxyCommand=x/o/r.git',
      'ssh://-oProxyCommand=x@host/o/r.git',
      'ssh://%2DoProxyCommand=x@host/o/r.git',
      'ssh://%2doProxyCommand=x@host/o/r.git',
      '-o@host:p',
      'git@-oProxyCommand=x:o/r.git',
    ]) {
      expect(repoRemoteProblem(bad), bad).toBeTruthy();
    }
  });

  it('refuses "." and ".." as owner or repo of a provider ref (task 244)', () => {
    for (const bad of ['gitea:../..', 'gitea:./x', 'gitea:o/..', 'github:.../r']) {
      expect(repoRemoteProblem(bad), bad).toBeTruthy();
    }
    // Dots inside names stay fine.
    for (const ok of [
      'gitea:my.org/repo.js',
      'gitea:o/.github',
      'ssh://%ZZ@host/o/r.git',
      'git-user@host-1.lan:o/r.git',
    ]) {
      expect(repoRemoteProblem(ok), ok).toBeUndefined();
    }
  });

  it('parses provider refs by provider name or kind (task VM-48)', () => {
    expect(parseProviderRef('home-gitea:agent/app')).toEqual({ provider: 'home-gitea', owner: 'agent', repo: 'app' });
    expect(parseProviderRef('gitea:o/r.js')).toEqual({ provider: 'gitea', owner: 'o', repo: 'r.js' });
    for (const no of ['git@host:o/r', 'https://h/o/r', 'Gitea:o/r', 'gitea:o', 'gitea:o/r/x', '1x:o/r']) {
      expect(parseProviderRef(no), no).toBeNull();
    }
  });
});
