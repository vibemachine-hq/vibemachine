// SSH keys of repos (VM-2176): POST /secrets/ssh-key generates a key pair into the vault, an ssh repo without a key
// is answered with an `ssh_key_missing` warning (a controller's says how to ask the owner), and
// POST …/repos/:repo/test-access lists the remote with the repo's key after the owner accepted the host's fingerprint.
import type { Project, Repo, RepoAccessResult, SshKeyGenerated } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import type { SshUpstream } from '../git/ssh-bridge.js';
import { lineFingerprint } from '../git/ssh.js';

const HOST = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKOaxc5Dcu9p6UKU539ak0eZWYRxsO2cJbL5Aqxko8R6';

describe('repo SSH keys (VM-2176)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let ctl: string;
  let project: Project;
  const listed: SshUpstream[] = [];
  const lsRemoteSsh = vi.fn(async (up: SshUpstream) => {
    listed.push(up);
    return { heads: { main: 'a'.repeat(40) } };
  });
  // VM-2184: push probes (none refuse until a test says so) and the project's provider.
  const pushProbeSsh = vi.fn(async (_up: SshUpstream) => undefined);
  const pushProbeHttp = vi.fn(async (_remote: string, _c: { username: string; password: string }) => ({
    status: 200,
    smart: true,
  }));
  const git = new FakeGitProvider('vibem');

  beforeAll(async () => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
      pipelineSsh: { keyscan: async () => [HOST] },
      lsRemoteSsh,
      pushProbeSsh,
      pushProbeHttp,
      lsRemote: async () => ({ main: 'c'.repeat(40) }),
    });
    project = (await call('POST', '/projects', { name: 'Keys' })).body as unknown as Project;
    ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  });
  afterAll(async () => {
    await app.close();
    mdb.close();
  });

  async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer?: string) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer ?? owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  }

  it('generates a key pair into the vault under a free name; owner only', async () => {
    const first = await call('POST', '/secrets/ssh-key', { name: 'KEYS_APP_SSH' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      name: 'KEYS_APP_SSH',
      public_key: expect.stringMatching(/^ssh-ed25519 \S+ vibemachine-keys_app_ssh$/) as string,
      fingerprint: expect.stringMatching(/^SHA256:/) as string,
    });
    const second = await call('POST', '/secrets/ssh-key', { name: 'KEYS_APP_SSH', comment: 'deploy@app' });
    expect(second.body).toMatchObject({ name: 'KEYS_APP_SSH_2', public_key: expect.stringMatching(/ deploy@app$/) });
    const secrets = (await call('GET', '/secrets')).body as unknown as { items: { name: string; project_ids: [] }[] };
    expect(secrets.items.find((s) => s.name === 'KEYS_APP_SSH')?.project_ids).toEqual([]);
    expect((await call('POST', '/secrets/ssh-key', { name: 'X_SSH' }, ctl)).status).toBe(403);
    expect((await call('POST', '/secrets/ssh-key', { name: 'bad-name' })).status).toBe(400);
  });

  it('warns about an ssh repo without a key; a controller learns how to ask the owner', async () => {
    const add = await call('POST', `/projects/${project.id}/repos`, {
      name: 'lib',
      remote: 'git@git.example.com:me/lib.git',
    });
    expect(add.status).toBe(201);
    const w = (add.body as unknown as Repo).warnings ?? [];
    expect(w.find((x) => x.code === 'ssh_key_missing')?.message).toContain(
      `vibem repo set lib --project ${project.slug} --generate-key`,
    );

    const ctlAdd = await call(
      'POST',
      `/projects/${project.id}/repos`,
      { name: 'other', remote: 'ssh://git@git.example.com/me/other.git' },
      ctl,
    );
    expect(ctlAdd.status).toBe(201);
    const msg = ((ctlAdd.body as unknown as Repo).warnings ?? []).find((x) => x.code === 'ssh_key_missing')?.message;
    expect(msg).toContain(`vibem chat request secret '{"name":"KEYS_OTHER_SSH","type":"ssh_private_key"`);
    expect(msg).toContain(`vibem repo set other --project ${project.slug} --credential KEYS_OTHER_SSH`);

    // A key of its own: no warning; an unrelated change of a keyless ssh repo repeats none either.
    const keyed = await call('PATCH', `/projects/${project.id}/repos/lib`, { credential: 'KEYS_APP_SSH' });
    expect(keyed.status).toBe(200);
    expect((keyed.body as unknown as Repo).warnings ?? []).toEqual([]);
    const plain = await call('PATCH', `/projects/${project.id}/repos/other`, { readonly: true });
    expect(((plain.body as unknown as Repo).warnings ?? []).map((x) => x.code)).not.toContain('ssh_key_missing');
    // https → ssh without a key warns.
    const https = await call('POST', `/projects/${project.id}/repos`, {
      name: 'web',
      remote: 'https://git.example.com/me/web.git',
    });
    expect(https.status).toBe(201);
    const moved = await call('PATCH', `/projects/${project.id}/repos/web`, {
      remote: 'git@git.example.com:me/web.git',
    });
    expect(((moved.body as unknown as Repo).warnings ?? []).map((x) => x.code)).toContain('ssh_key_missing');
  });

  it('tests access: the unknown host is offered, accepted by fingerprint, then listed with the repo key', async () => {
    const url = `/projects/${project.id}/repos/lib/test-access`;
    const first = (await call('POST', url, {})).body as unknown as RepoAccessResult;
    expect(first).toMatchObject({
      ok: false,
      error: { code: 'host_key_unknown' },
      host_key: { host: 'git.example.com', fingerprints: [lineFingerprint(HOST)] },
    });
    const generated = (await call('POST', '/secrets/ssh-key', { name: 'KEYS_PROBE' }))
      .body as unknown as SshKeyGenerated;
    expect(generated.name).toBe('KEYS_PROBE');
    expect(lsRemoteSsh).not.toHaveBeenCalled();
    expect((await call('POST', url, {}, ctl)).status).toBe(403);

    const ok = (await call('POST', url, { accept_host_key: lineFingerprint(HOST) }))
      .body as unknown as RepoAccessResult;
    expect(ok).toMatchObject({ ok: true, heads: 1, key: { secret: 'KEYS_APP_SSH' } });
    expect(listed.at(-1)).toMatchObject({
      remote: 'git@git.example.com:me/lib.git',
      knownHosts: `git.example.com ${HOST}\n`,
      key: expect.stringContaining('PRIVATE KEY') as string,
    });
    expect(mdb.repos.knownHosts.get('git.example.com')?.keys).toEqual([HOST]);
    // The public key shown is the generated one.
    const gen = (await call('GET', '/secrets')).body as unknown as { items: { name: string }[] };
    expect(gen.items.map((s) => s.name)).toContain('KEYS_APP_SSH');
    expect(ok.key?.public_key).toMatch(/^ssh-ed25519 /);
    // A keyless repo uses the project deploy key.
    const other = (await call('POST', `/projects/${project.id}/repos/other/test-access`, {}))
      .body as unknown as RepoAccessResult;
    expect(other).toMatchObject({ ok: true, key: { secret: null } });
    const deploy = (await call('GET', `/projects/${project.id}/deploy-key`)).body as { public_key: string };
    expect(deploy.public_key.startsWith(other.key!.public_key!)).toBe(true);
  });

  it('reports push rights and, for provider repos, merge_to protection against the provider user (VM-2184)', async () => {
    const url = `/projects/${project.id}/repos/lib/test-access`;
    pushProbeSsh.mockRejectedValueOnce(
      new Error('git-receive-pack x: ERROR: The key you are authenticating with has been marked as read only.'),
    );
    const ro = (await call('POST', url, {})).body as unknown as RepoAccessResult;
    expect(ro).toMatchObject({ ok: false, error: null, write: { state: 'refused' }, protection: null });
    expect(ro.write?.message).toMatch(/^push refused: the key cannot write \(ERROR: The key/);
    expect(pushProbeSsh.mock.calls.at(-1)?.[0]).toMatchObject({ remote: 'git@git.example.com:me/lib.git' });

    await git.createRepo({ name: 'hosted' });
    git.heads.set('hosted:main', 'c'.repeat(40));
    git.pushDenied.add('hosted:main');
    mdb.repos.repos.create({
      project_id: project.id,
      name: 'hosted',
      remote: 'http://git.fake/vibem/hosted.git',
      provider_access: true,
      merge_to: 'main',
    });
    const hosted = (await call('POST', `/projects/${project.id}/repos/hosted/test-access`, {}))
      .body as unknown as RepoAccessResult;
    expect(hosted).toMatchObject({
      ok: false,
      transport: 'http',
      error: null,
      write: { state: 'ok' },
      protection: { provider: git.name, branch: 'main', state: 'blocked' },
    });
    expect(pushProbeHttp.mock.calls.at(-1)?.[0]).toBe('http://git.fake/vibem/hosted.git');
    git.pushDenied.clear();
    expect((await call('POST', `/projects/${project.id}/repos/hosted/test-access`, {})).body).toMatchObject({
      ok: true,
      protection: { state: 'open' },
    });
  });
});
