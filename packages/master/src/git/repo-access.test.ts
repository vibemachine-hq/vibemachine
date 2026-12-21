// "Test access" of a repo (VM-2176): ssh with the repo's key and the pinned hosts only, an unknown or changed host
// key offered with its fingerprints and pinned only on the owner's matching fingerprint, git errors in plain words.
import type { Repo } from '@vibem/shared';
import { openSshPrivateKey } from '@vibem/node';
import { describe, expect, it, vi } from 'vitest';
import type { KnownHostRow } from '../db/index.js';
import { FakeGitProvider } from './fake.js';
import { classifyGitError, sshPublicKey, testRepoAccess, type RepoAccessDeps } from './repo-access.js';
import { generateDeployKey, lineFingerprint, publicKeyOf } from './ssh.js';

const HOST_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKOaxc5Dcu9p6UKU539ak0eZWYRxsO2cJbL5Aqxko8R6';
const HOST_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGmQ0bHxRhVuMQqsU+CjwXYoNo1n5dRzTUMnCSy1uGhu';
const KEY = generateDeployKey();

const repo = (over: Partial<Repo> = {}): Repo =>
  ({
    id: 'r1',
    project_id: 'p1',
    name: 'app',
    remote: 'git@git.example.com:me/app.git',
    credential: 'APP_SSH',
    provider_access: false,
    readonly: false,
    role: 'code',
    merge_to: 'main',
    integration: 'direct',
    ...over,
  }) as Repo;

function deps(over: Partial<RepoAccessDeps> = {}, offered = [HOST_A]) {
  const rows = new Map<string, KnownHostRow>();
  const hosts = {
    get: (h: string) => rows.get(h),
    pin: (h: string, keys: string[]) => {
      const row = { host: h, keys, pending_keys: null, pinned_at: 'now', changed_at: null };
      rows.set(h, row);
      return row;
    },
  };
  const lsRemoteSsh = vi.fn(async () => ({ heads: { main: 'a'.repeat(40), dev: 'b'.repeat(40) } }));
  const d: RepoAccessDeps = {
    hosts,
    keyscan: vi.fn(async () => offered),
    sshKey: (r) => ({ key: KEY, secret: r.credential }),
    lsRemoteSsh,
    lsRemoteHttp: vi.fn(async () => ({ heads: { main: 'c'.repeat(40) } })),
    ...over,
  };
  return { d, rows, lsRemoteSsh };
}

describe('testRepoAccess (VM-2176)', () => {
  it('offers an unknown host key, pins it only on the matching fingerprint, then lists with the repo key', async () => {
    const { d, rows, lsRemoteSsh } = deps();
    const first = await testRepoAccess(repo(), {}, d);
    expect(first).toMatchObject({
      ok: false,
      transport: 'ssh',
      error: { code: 'host_key_unknown' },
      host_key: { host: 'git.example.com', state: 'unknown', fingerprints: [lineFingerprint(HOST_A)] },
      key: { secret: 'APP_SSH', public_key: publicKeyOf(KEY, '').public_key.trimEnd() },
    });
    expect(lsRemoteSsh).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);

    const wrong = await testRepoAccess(repo(), { accept_host_key: lineFingerprint(HOST_B) }, d);
    expect(wrong).toMatchObject({ ok: false, error: { code: 'host_key_unknown' }, host_key: { state: 'unknown' } });
    expect(wrong.error?.message).toContain('offers no key with fingerprint');
    expect(rows.size).toBe(0);

    const ok = await testRepoAccess(repo(), { accept_host_key: lineFingerprint(HOST_A) }, d);
    expect(ok).toMatchObject({ ok: true, heads: 2, error: null, host_key: null });
    expect(rows.get('git.example.com')?.keys).toEqual([HOST_A]);
    expect(lsRemoteSsh).toHaveBeenCalledWith({
      remote: 'git@git.example.com:me/app.git',
      key: KEY,
      knownHosts: `git.example.com ${HOST_A}\n`,
    });
  });

  it('a pinned host goes straight to ls-remote; a changed key is offered as changed, re-pinned on its fingerprint', async () => {
    const { d, rows } = deps({}, [HOST_B]);
    d.hosts.pin('[git.example.com]:2222', [HOST_A]);
    const r = repo({ remote: 'ssh://git@git.example.com:2222/me/app.git' });
    // A pinned host with no pending key is not scanned.
    const scan = d.keyscan as ReturnType<typeof vi.fn>;
    rows.get('[git.example.com]:2222')!.pending_keys = [HOST_B];
    const changed = await testRepoAccess(r, {}, d);
    expect(changed).toMatchObject({
      error: { code: 'host_key_changed' },
      host_key: { state: 'changed', fingerprints: [lineFingerprint(HOST_B)] },
    });
    const ok = await testRepoAccess(r, { accept_host_key: lineFingerprint(HOST_B) }, d);
    expect(ok.ok).toBe(true);
    expect(rows.get('[git.example.com]:2222')?.keys).toEqual([HOST_B]);
    scan.mockClear();
    expect((await testRepoAccess(r, {}, d)).ok).toBe(true);
    expect(scan).not.toHaveBeenCalled();
  });

  it('names the failure: auth, not found, unreachable, a host key failure through the rescan flow', async () => {
    const fail = (msg: string) => deps({ lsRemoteSsh: vi.fn(async () => Promise.reject(new Error(msg))) });
    const auth = fail(
      'git ls-remote x failed: git@git.example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
    );
    auth.d.hosts.pin('git.example.com', [HOST_A]);
    const res = await testRepoAccess(repo({ credential: null }), {}, auth.d);
    expect(res).toMatchObject({ ok: false, error: { code: 'auth_failed' }, key: { secret: null } });
    expect(res.error?.message).toBe(
      'the remote refused the key or credential: git@git.example.com: Permission denied (publickey).',
    );

    const hk = fail('Host key verification failed.');
    hk.d.hosts.pin('git.example.com', [HOST_A]);
    hk.d.recheck = vi.fn(async () => {
      hk.rows.get('git.example.com')!.pending_keys = [HOST_B];
    });
    expect(await testRepoAccess(repo(), {}, hk.d)).toMatchObject({
      error: { code: 'host_key_changed' },
      host_key: { state: 'changed', fingerprints: [lineFingerprint(HOST_B)] },
    });
    expect(hk.d.recheck).toHaveBeenCalledWith('git@git.example.com:me/app.git', 'p1');

    const down = deps({ keyscan: vi.fn(async () => Promise.reject(new Error('ssh-keyscan found no host keys'))) });
    expect((await testRepoAccess(repo(), {}, down.d)).error?.code).toBe('unreachable');
  });

  it('http(s) remotes list with the credential; no remote says so', async () => {
    const { d } = deps();
    const r = repo({ remote: 'https://git.example.com/me/app.git', credential: 'TOKEN' });
    expect(await testRepoAccess(r, {}, d)).toMatchObject({ ok: true, transport: 'http', heads: 1, key: null });
    d.lsRemoteHttp = vi.fn(async () => Promise.reject(new Error('fatal: Authentication failed for https://…')));
    expect((await testRepoAccess(r, {}, d)).error?.code).toBe('auth_failed');
    expect(await testRepoAccess(repo({ remote: '' }), {}, d)).toMatchObject({
      ok: false,
      transport: 'none',
      error: { code: 'no_remote' },
    });
  });
});

describe('classifyGitError / sshPublicKey (VM-2176)', () => {
  it('classifies git and ssh messages', () => {
    expect(classifyGitError("remote: Repository not found.\nfatal: repository 'x' not found")).toBe('not_found');
    expect(classifyGitError('ssh: Could not resolve hostname nope: Name or service not known')).toBe('unreachable');
    expect(classifyGitError('fatal: could not read Username for https://x: terminal prompts disabled')).toBe(
      'auth_failed',
    );
    expect(classifyGitError('something odd')).toBe('failed');
  });

  it('reads the public key of an ed25519 PEM and of an OpenSSH private key', () => {
    const pem = generateDeployKey();
    const want = publicKeyOf(pem, '');
    expect(sshPublicKey(pem)).toEqual({ public_key: want.public_key.trimEnd(), fingerprint: want.fingerprint });
    expect(sshPublicKey(openSshPrivateKey(pem))).toEqual(sshPublicKey(pem));
    expect(sshPublicKey('user:password')).toBeNull();
  });
});

describe('push rights and branch protection (VM-2184)', () => {
  const pinned = (over: Partial<RepoAccessDeps> = {}) => {
    const x = deps(over);
    x.d.hosts.pin('git.example.com', [HOST_A]);
    return x;
  };

  it('a read-only deploy key: read ok, push refused in the host words; ok false, error null', async () => {
    const refusals = [
      'ERROR: The key you are authenticating with has been marked as read only.',
      'Gitea: Deploy key: 3 has no write access to me/app',
      'remote: ERROR: This deploy key does not have write access to this project.',
    ];
    for (const msg of refusals) {
      const { d } = pinned({
        pushProbeSsh: vi.fn(async () => Promise.reject(new Error(`git-receive-pack x: ${msg}`))),
      });
      const res = await testRepoAccess(repo(), {}, d);
      expect(res).toMatchObject({ ok: false, error: null, heads: 2, write: { state: 'refused' } });
      expect(res.write?.message).toBe(`push refused: the key cannot write (${msg})`);
    }
    const ok = pinned({ pushProbeSsh: vi.fn(async () => undefined) });
    expect(await testRepoAccess(repo(), {}, ok.d)).toMatchObject({ ok: true, write: { state: 'ok' } });
    // A probe that cannot tell (the connection dropped) does not fail the test.
    const flaky = pinned({ pushProbeSsh: vi.fn(async () => Promise.reject(new Error('Connection reset by peer'))) });
    expect(await testRepoAccess(repo(), {}, flaky.d)).toMatchObject({
      ok: true,
      write: { state: 'unknown', message: 'push not checked: Connection reset by peer' },
    });
  });

  it('http(s): 401/403 refuse, a smart 200 is ok, anything else unknown; read-only repos are never probed', async () => {
    const http = repo({ remote: 'https://git.example.com/me/app.git', credential: 'TOKEN' });
    const probe = vi.fn(async () => ({ status: 403, smart: false }));
    const { d } = deps({ pushProbeHttp: probe });
    expect(await testRepoAccess(http, {}, d)).toMatchObject({
      ok: false,
      error: null,
      write: { state: 'refused', message: 'push refused (403): the credential cannot write' },
    });
    probe.mockResolvedValueOnce({ status: 401, smart: false });
    expect((await testRepoAccess(http, {}, d)).write?.message).toBe('push refused (401): the credential cannot write');
    probe.mockResolvedValueOnce({ status: 200, smart: true });
    expect(await testRepoAccess(http, {}, d)).toMatchObject({ ok: true, write: { state: 'ok' } });
    probe.mockResolvedValueOnce({ status: 200, smart: false });
    expect(await testRepoAccess(http, {}, d)).toMatchObject({ ok: true, write: { state: 'unknown' } });
    probe.mockClear();
    for (const r of [
      { ...http, readonly: true },
      { ...http, role: 'reference' as const },
    ]) {
      expect(await testRepoAccess(r, {}, d)).toMatchObject({ ok: true, write: { state: 'skipped' }, protection: null });
    }
    expect(probe).not.toHaveBeenCalled();
    // A failed read is not probed at all.
    d.lsRemoteHttp = vi.fn(async () => Promise.reject(new Error('fatal: Authentication failed')));
    expect(await testRepoAccess(http, {}, d)).toMatchObject({ write: null, protection: null });
    expect(probe).not.toHaveBeenCalled();
  });

  it('with a linked integration: merge_to protected against its user fails the test, its own protection does not', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'app' });
    git.heads.set('app:main', 'c'.repeat(40));
    const http = repo({ remote: 'https://git.example.com/me/app.git', credential: null, provider_access: true });
    const { d } = deps({
      pushProbeHttp: async () => ({ status: 200, smart: true }),
      branchAccess: async (_r, branch) => ({
        provider: 'home-gitea',
        access: await git.branchPushAccess('app', branch),
      }),
    });
    expect(await testRepoAccess(http, {}, d)).toMatchObject({
      ok: true,
      protection: { provider: 'home-gitea', branch: 'main', state: 'open' },
    });
    // VibeMachine's own protection (task 287) lets its user push: merges work.
    await git.protectBranches({ repo: 'app', branches: ['main'] });
    expect(await testRepoAccess(http, {}, d)).toMatchObject({ ok: true, protection: { state: 'protected' } });
    git.pushDenied.add('app:main');
    const blocked = await testRepoAccess(http, {}, d);
    expect(blocked).toMatchObject({ ok: false, error: null, write: { state: 'ok' }, protection: { state: 'blocked' } });
    expect(blocked.protection?.message).toContain("main is protected against home-gitea's user (rule main)");
    // Pull requests merge on the host: a protected merge target is expected there.
    expect(await testRepoAccess({ ...http, integration: 'pull_request' }, {}, d)).toMatchObject({
      ok: true,
      protection: { state: 'blocked' },
    });
    expect(await testRepoAccess({ ...http, merge_to: 'develop' }, {}, d)).toMatchObject({
      ok: true,
      protection: { branch: 'develop', state: 'no_branch' },
    });
    d.branchAccess = async () => Promise.reject(new Error('Gitea refused GET /repos/me/app/branches/main (403)'));
    expect(await testRepoAccess(http, {}, d)).toMatchObject({ ok: true, protection: { state: 'unknown' } });
    d.branchAccess = async () => null;
    expect((await testRepoAccess(http, {}, d)).protection).toBeNull();
  });
});
