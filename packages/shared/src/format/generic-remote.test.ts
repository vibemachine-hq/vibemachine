import { describe, expect, it } from 'vitest';
import { genericRemoteInfo, isSshRemoteUrl } from './generic-remote.js';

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
