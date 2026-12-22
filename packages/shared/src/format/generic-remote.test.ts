import { describe, expect, it } from 'vitest';
import { deployKeyPage, genericRemoteInfo, isSshRemoteUrl, repoSshKeyName } from './generic-remote.js';

describe('generic remotes (VM-833)', () => {
  it('tells ssh remotes from others', () => {
    expect(isSshRemoteUrl('git@git.example.com:o/r.git')).toBe(true);
    expect(isSshRemoteUrl('ssh://git@git.example.com:2222/o/r.git')).toBe(true);
    expect(isSshRemoteUrl('https://git.example.com/o/r.git')).toBe(false);
    expect(isSshRemoteUrl('gitea:o/r')).toBe(false);
  });

  it('says how a generic remote authenticates and what it does not get; provider repos are none', () => {
    const r = (remote: string, credential: string | null, provider_access = false) => ({
      remote,
      credential,
      provider_access,
    });
    expect(genericRemoteInfo(r('', null))).toBeNull();
    expect(genericRemoteInfo(r('https://gitea.example.com/o/r.git', null, true))).toBeNull();
    const keyed = genericRemoteInfo(r('git@git.example.com:o/r.git', 'OWNER_SSH'))!;
    expect(keyed.auth).toBe('ssh key OWNER_SSH (vault)');
    expect(keyed.missing).toContain('pull requests and issue sync');
    expect(keyed.missing).toContain('external-push events');
    expect(genericRemoteInfo(r('ssh://git@git.example.com/o/r.git', null))!.auth).toBe('the project deploy key');
    const basic = genericRemoteInfo(r('https://git.example.com/o/r.git', 'BOT', true))!;
    expect(basic.auth).toBe('credential BOT (vault)');
    expect(basic.missing).toContain('push webhooks (polled instead)');
    expect(genericRemoteInfo(r('https://git.example.com/o/r.git', null))!.auth).toBe('anonymous');
  });
});

describe('deployKeyPage / repoSshKeyName (VM-2176)', () => {
  it('links the deploy-key page of known hosts', () => {
    expect(deployKeyPage('git@github.com:acme/app.git')).toEqual({
      provider: 'GitHub',
      url: 'https://github.com/acme/app/settings/keys',
    });
    expect(deployKeyPage('https://gitlab.com/group/sub/app.git')?.url).toBe(
      'https://gitlab.com/group/sub/app/-/settings/repository#js-deploy-keys-settings',
    );
    expect(deployKeyPage('ssh://git@bitbucket.org/ws/app.git')?.url).toBe(
      'https://bitbucket.org/ws/app/admin/access-keys/',
    );
    expect(deployKeyPage('ssh://git@gitea.example.com:2222/me/app.git')).toEqual({
      provider: 'Gitea',
      url: 'https://gitea.example.com/me/app/settings/keys',
    });
    expect(deployKeyPage('git@codeberg.org:me/app.git')?.provider).toBe('Forgejo');
    expect(deployKeyPage('git@git.example.com:me/app.git')).toBeNull();
    expect(deployKeyPage('gitea:me/app')).toBeNull();
  });

  it('suggests an env-var-safe vault name', () => {
    expect(repoSshKeyName('sync-music', 'app.web')).toBe('SYNC_MUSIC_APP_WEB_SSH');
    expect(repoSshKeyName('2fa', 'x')).toBe('R_2FA_X_SSH');
    expect(repoSshKeyName('Квартирна', 'lib')).toBe('LIB_SSH');
  });
});
