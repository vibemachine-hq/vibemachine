// POST /git/remote-access (VM-2185): a remote tested before its project exists, with the credential New project holds
// (a vault name or a pasted value, never stored): http(s) auth / not found in words with git's message masked, the
// provider's credential for a remote it hosts, an ssh host offered with its fingerprints and pinned only on the
// owner's, an ssh remote without a key checked for its host only; owner only.
import type { RepoAccessResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider, type LsRemote } from '../git/index.js';
import type { SshUpstream } from '../git/ssh-bridge.js';
import { generateDeployKey, lineFingerprint } from '../git/ssh.js';

const HOST = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKOaxc5Dcu9p6UKU539ak0eZWYRxsO2cJbL5Aqxko8R6';
const KEY = generateDeployKey();

describe('POST /git/remote-access (VM-2185)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let controller: string;
  const git = new FakeGitProvider('vibem');
  const http: { url: string; username: string; password: string }[] = [];
  const lsRemote: LsRemote = (url, c) => {
    http.push({ url, ...c });
    if (url.includes('missing')) return Promise.reject(new Error(`git ls-remote ${url} failed: remote: Not Found`));
    if (url.includes('private') && c.password !== 's3cret' && c.password !== 'fake-admin-token') {
      return Promise.reject(
        new Error(`git ls-remote ${url} failed: fatal: Authentication failed for '${url}' (${c.password})`),
      );
    }
    return Promise.resolve({ main: 'a'.repeat(40) });
  };
  const ssh: SshUpstream[] = [];
  const lsRemoteSsh = vi.fn(async (up: SshUpstream) => {
    ssh.push(up);
    return { heads: { main: 'a'.repeat(40), dev: 'b'.repeat(40) } };
  });
  // VM-2184: push probes; a credential named `reader` may only read.
  const pushProbeHttp = vi.fn(async (_remote: string, c: { username: string; password: string }) =>
    c.username === 'reader' ? { status: 403, smart: false } : { status: 200, smart: true },
  );
  const pushProbeSsh = vi.fn(async (_up: SshUpstream) => undefined);

  beforeAll(async () => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    controller = tokens.create({ scope: 'controller:global' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
      lsRemote,
      pipelineSsh: { keyscan: async () => [HOST] },
      lsRemoteSsh,
      pushProbeHttp,
      pushProbeSsh,
    });
    await git.createRepo({ name: 'private-hosted' });
  });
  afterAll(async () => {
    await app.close();
    mdb.close();
  });
  beforeEach(() => {
    http.length = 0;
    ssh.length = 0;
  });

  const call = async (payload: object, bearer = owner) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/git/remote-access',
      headers: { authorization: `Bearer ${bearer}` },
      payload,
    });
    return { status: res.statusCode, body: res.json() as RepoAccessResult & { error: { code: string } } };
  };

  it('tests an http(s) remote anonymously, with a pasted or a vault credential; failures in words, masked', async () => {
    expect((await call({ remote: 'https://x.dev/o/open.git' })).body).toMatchObject({
      ok: true,
      transport: 'http',
      heads: 1,
      error: null,
    });
    expect(http[0]).toMatchObject({ username: '', password: '' });

    const noCred = await call({ remote: 'https://x.dev/o/private.git' });
    expect(noCred.body).toMatchObject({ ok: false, error: { code: 'auth_failed' } });

    const wrong = await call({ remote: 'https://x.dev/o/private.git', credential: { value: 'bot:nope-pass' } }); // secret-scan: allow (fake)
    expect(wrong.body.error.code).toBe('auth_failed');
    expect(JSON.stringify(wrong.body)).not.toContain('nope-pass');

    const pasted = await call({ remote: 'https://x.dev/o/private.git', credential: { value: 'bot:s3cret' } }); // secret-scan: allow (fake)
    expect(pasted.body).toMatchObject({ ok: true, heads: 1 });
    expect(http.at(-1)).toMatchObject({ username: 'bot', password: 's3cret' });

    const typo = await call({ remote: 'https://x.dev/o/missing.git' });
    expect(typo.body).toMatchObject({ ok: false, error: { code: 'not_found' } });

    const put = await app.inject({
      method: 'POST',
      url: '/api/v1/secrets',
      headers: { authorization: `Bearer ${owner}` },
      payload: { name: 'APP_HTTP', value: 'bot:s3cret' }, // secret-scan: allow (fake)
    });
    expect(put.statusCode).toBe(201);
    expect((await call({ remote: 'https://x.dev/o/private.git', credential: 'APP_HTTP' })).body.ok).toBe(true);
    // Nothing pasted was stored.
    expect(mdb.repos.secrets.list().map((s) => s.name)).toEqual(['APP_HTTP']);
  });

  it('a pasted token or ssh key the vault already holds arrives intact, not as [REDACTED] (VM-2448)', async () => {
    const token = 'fake-access-token-0123456789'; // secret-scan: allow (fake)
    const key = generateDeployKey().trim();
    for (const [name, value] of Object.entries({ TEAM_GIT: token, TEAM_KEY: key })) {
      const stored = await app.inject({
        method: 'POST',
        url: '/api/v1/secrets',
        headers: { authorization: `Bearer ${owner}` },
        payload: { name, value },
      });
      expect(stored.statusCode, stored.body).toBe(201);
    }
    expect((await call({ remote: 'https://x.dev/o/team.git', credential: { value: token } })).body.ok).toBe(true);
    expect(http[0]).toMatchObject({ password: token });
    // Redacted, the key is no key: 400 "an ssh remote needs an SSH private key".
    const res = await call({ remote: 'ssh://git@keys.example.com/team/app.git', credential: { value: key } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it("uses the provider's credential for a remote the provider hosts", async () => {
    const res = await call({ remote: 'http://git.fake/vibem/private-hosted.git' });
    expect(res.body).toMatchObject({ ok: true });
    expect(http[0]).toMatchObject({ password: 'fake-admin-token' });
  });

  it('offers an unknown ssh host, pins it on the fingerprint, then lists with the pasted key', async () => {
    const remote = 'git@git.example.com:me/app.git';
    const first = await call({ remote, credential: { value: KEY } });
    expect(first.body).toMatchObject({
      ok: false,
      transport: 'ssh',
      error: { code: 'host_key_unknown' },
      host_key: { host: 'git.example.com', state: 'unknown', fingerprints: [lineFingerprint(HOST)] },
      key: { secret: null },
    });
    expect(lsRemoteSsh).not.toHaveBeenCalled();
    const trusted = await call({ remote, credential: { value: KEY }, accept_host_key: lineFingerprint(HOST) });
    expect(trusted.body).toMatchObject({ ok: true, heads: 2, error: null });
    expect(ssh[0]).toMatchObject({ remote, key: KEY.trim() });
    expect(ssh[0]!.knownHosts).toContain(HOST);

    // Without a key: only the host is checked (runs use the deploy key, which exists after creating).
    lsRemoteSsh.mockClear();
    const keyless = await call({ remote });
    expect(keyless.body).toMatchObject({ ok: false, key: null, error: { code: 'no_key' } });
    expect(lsRemoteSsh).not.toHaveBeenCalled();
  });

  it('refuses a key of the wrong kind, unknown secrets, deploy keys and controllers', async () => {
    expect((await call({ remote: 'https://x.dev/o/r.git', credential: { value: KEY } })).status).toBe(400);
    expect((await call({ remote: 'git@git.example.com:me/app.git', credential: { value: 'bot:pw' } })).status).toBe(
      400,
    );
    expect((await call({ remote: 'https://x.dev/o/r.git', credential: 'MISSING' })).status).toBe(404);
    expect((await call({ remote: 'https://x.dev/o/r.git', credential: 'VIBEM_DEPLOY_KEY_X' })).status).toBe(400);
    expect((await call({ remote: 'https://x.dev/o/r.git' }, controller)).status).toBe(403);
    expect(http).toHaveLength(0);
  });

  it('also checks push rights: a read-only credential or key reads but is refused (VM-2184)', async () => {
    const remote = 'https://git.example.com/me/app.git';
    const ro = await call({ remote, credential: { value: 'reader:s3cret' } });
    expect(ro.body).toMatchObject({
      ok: false,
      error: null,
      heads: 1,
      write: { state: 'refused', message: 'push refused (403): the credential cannot write' },
    });
    expect(pushProbeHttp).toHaveBeenLastCalledWith(remote, { username: 'reader', password: 's3cret' });
    expect((await call({ remote, credential: { value: 'bot:pw' } })).body).toMatchObject({
      ok: true,
      write: { state: 'ok' },
    });
    const sshRemote = 'git@git.example.com:me/app.git';
    pushProbeSsh.mockRejectedValueOnce(new Error('git-receive-pack x: Gitea: Deploy key: 3 has no write access'));
    const key = await call({ remote: sshRemote, credential: { value: KEY } });
    expect(key.body).toMatchObject({ ok: false, error: null, write: { state: 'refused' } });
    expect(pushProbeSsh).toHaveBeenLastCalledWith(expect.objectContaining({ remote: sshRemote }));
  });
});
