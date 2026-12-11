import type { ActivityEvent, Project, Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import {
  FakeGitProvider,
  GitProviderError,
  NoGitProvider,
  remoteRepoNameCandidates,
  type GitProvider,
} from '../git/index.js';
import { generateDeployKey } from '../git/ssh.js';
import { remoteOrigin } from './repos.js';
import { slugify, uniqueSlug } from './slug.js';
import { templateFiles } from './template.js';

describe('slugify (task 15)', () => {
  it('derives URL-safe slugs from display names', () => {
    expect(slugify('Test Proj')).toBe('test-proj');
    expect(slugify('SyncMusic')).toBe('sync-music');
    expect(slugify('  VibeMachine 2.0!  ')).toBe('vibe-machine-2-0');
    expect(slugify('HTTPServer')).toBe('http-server');
    expect(slugify('Проєкт Жук')).toBe('proyekt-zhuk');
    expect(slugify('Café déjà vu')).toBe('cafe-deja-vu');
    expect(slugify('😀😀')).toBe('project');
    expect(slugify('a'.repeat(100))).toHaveLength(64);
  });

  it('adds a numeric suffix on collisions, within 64 chars', () => {
    const taken = new Set(['p', 'p-2', 'a'.repeat(64)]);
    expect(uniqueSlug('p', (s) => taken.has(s))).toBe('p-3');
    expect(uniqueSlug('q', (s) => taken.has(s))).toBe('q');
    const long = uniqueSlug('a'.repeat(64), (s) => taken.has(s));
    expect(long).toHaveLength(64);
    expect(long.endsWith('-2')).toBe(true);
  });
});

describe('workspace template (task 15)', () => {
  it('generates rules.md (CLAUDE.md/AGENTS.md are generated per run, task 45) and the .vibemachine dir', () => {
    const files = templateFiles('default', {
      name: 'Sync Music',
      slug: 'sync-music',
      keyPrefix: 'SM',
      description: 'Sync playlists.',
      repos: [{ name: 'code', role: 'code', path: 'repo' }],
    });
    const byPath = new Map(files.map((f) => [f.path, f.content]));
    expect([...byPath.keys()].sort()).toEqual([
      '.gitignore',
      '.vibemachine/Dockerfile',
      '.vibemachine/README.md',
      '.vibemachine/rules.md',
    ]);
    const rules = byPath.get('.vibemachine/rules.md') ?? '';
    expect(rules).toContain('# Sync Music — agent rules');
    expect(rules).toContain('Sync playlists.');
    expect(rules).toContain('`repo/` — code repo `code`');
    expect(rules).toContain('SM-1');
    expect(byPath.get('.gitignore')).toContain('/CLAUDE.md\n/AGENTS.md\n');
    expect(byPath.get('.vibemachine/Dockerfile')).toMatch(/^FROM vibemachine-run/m);
  });
});

describe('projects API (task 15)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let git: FakeGitProvider;
  let tokens: TokenService;
  let owner: string;

  async function start(provider: GitProvider) {
    tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: provider,
    });
  }

  beforeEach(async () => {
    mdb = memoryDb();
    git = new FakeGitProvider('vibem');
    await start(git);
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const activity = () => mdb.repos.events.list({ order: 'asc' }) as ActivityEvent[];

  it('creates a project by name: slug, key prefix, workspace repo in the provider, template content', async () => {
    const res = await call('POST', '/projects', { name: 'Test Proj', description: 'A test project.' });
    expect(res.status).toBe(201);
    const project = res.body as unknown as Project;
    expect(project).toMatchObject({ slug: 'test-proj', key_prefix: 'TP', name: 'Test Proj', status: 'active' });

    expect([...git.repos.keys()]).toEqual(['test-proj-workspace']);
    const repos = mdb.repos.repos.list(project.id);
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({
      name: 'workspace',
      role: 'workspace',
      path: '.',
      default_branch: 'main',
      remote: 'http://git.fake/vibem/test-proj-workspace.git',
    } satisfies Partial<Repo>);
    const files = git.files.get('test-proj-workspace');
    expect(files?.get('.vibemachine/rules.md')).toContain('# Test Proj — agent rules');
    expect(files?.get('.vibemachine/rules.md')).toContain('A test project.');
    expect(files?.has('CLAUDE.md')).toBe(false); // generated per run (task 45)

    const created = activity().find((e) => e.type === 'project.created');
    expect(created).toMatchObject({ project_id: project.id, actor: 'owner' });
    expect(created?.data).toMatchObject({ slug: 'test-proj', provisioned: ['test-proj-workspace'] });
  });

  it('creates code repos too, honours paths, explicit remotes and reference repos', async () => {
    const res = await call('POST', '/projects', {
      name: 'Sync Music',
      key_prefix: 'SYN',
      repos: [
        { name: 'code', path: 'repo' },
        { name: 'lib', role: 'reference', remote: 'https://example.com/lib.git' },
        { name: 'mirror', remote: 'ssh://git@example.com/mirror.git' },
      ],
    });
    expect(res.status).toBe(201);
    const project = res.body as unknown as Project;
    expect(project.key_prefix).toBe('SYN');
    expect([...git.repos.keys()].sort()).toEqual(['sync-music-code', 'sync-music-workspace']);
    const repos = new Map(mdb.repos.repos.list(project.id).map((r) => [r.name, r]));
    expect(repos.get('code')).toMatchObject({
      role: 'code',
      path: 'repo',
      remote: expect.stringContaining('sync-music-code'),
    });
    expect(repos.get('lib')).toMatchObject({
      role: 'reference',
      readonly: true,
      remote: 'https://example.com/lib.git',
    });
    expect(repos.get('mirror')?.remote).toBe('ssh://git@example.com/mirror.git');
    // Only the workspace repo is seeded; it lists the other repos.
    expect(git.files.has('sync-music-code')).toBe(false);
    expect(git.files.get('sync-music-workspace')?.get('.vibemachine/rules.md')).toContain('`repo/` — code repo `code`');
  });

  it('repo credentials of generic remotes: existing vault secret, http(s) remotes only, not provisioned (task 332)', async () => {
    expect((await call('POST', '/secrets', { name: 'GH_BOT', value: 'bot:ghp_x' })).status).toBe(201);
    const bad = await call('POST', '/projects', {
      name: 'Gen',
      repos: [{ name: 'code', remote: 'https://github.com/o/code.git', credential: 'MISSING' }],
    });
    expect(bad.status).toBe(404);
    expect(
      (
        await call('POST', '/projects', {
          name: 'Gen',
          repos: [{ name: 'code', remote: 'git@github.com:o/code.git', credential: 'GH_BOT' }],
        })
      ).status,
    ).toBe(400);
    const res = await call('POST', '/projects', {
      name: 'Gen',
      repos: [{ name: 'code', remote: 'https://github.com/o/code.git', credential: 'GH_BOT' }],
    });
    expect(res.status).toBe(201);
    const project = res.body as unknown as Project;
    expect([...git.repos.keys()]).toEqual(['gen-workspace']);
    const code = mdb.repos.repos.list(project.id).find((r) => r.name === 'code')!;
    expect(code).toMatchObject({ remote: 'https://github.com/o/code.git', credential: 'GH_BOT' });

    // Repos API: add / change / clear.
    expect((await call('POST', `/projects/${project.id}/repos`, { name: 'lib', credential: 'GH_BOT' })).status).toBe(
      400,
    ); // a credential needs a remote
    const lib = await call('POST', `/projects/${project.id}/repos`, {
      name: 'lib',
      remote: 'https://gitlab.com/o/lib.git',
      credential: 'GH_BOT',
    });
    expect(lib.status).toBe(201);
    expect(lib.body).toMatchObject({ credential: 'GH_BOT' });
    expect([...git.repos.keys()]).toEqual(['gen-workspace']); // own remote: nothing provisioned
    expect((await call('PATCH', `/projects/${project.id}/repos/lib`, { credential: 'NOPE' })).status).toBe(404);
    // A project's SSH deploy key is never sent as an http credential (task 344).
    expect((await call('POST', '/secrets', { name: 'VIBEM_DEPLOY_KEY_X', value: 'k' })).status).toBe(409); // system name (task 345)
    const deploy = await call('PATCH', `/projects/${project.id}/repos/lib`, { credential: 'VIBEM_DEPLOY_KEY_X' });
    expect(deploy.status).toBe(400);
    expect(JSON.stringify(deploy.body)).toContain('deploy key');
    // An http credential on an ssh remote is refused (without one in the call it is dropped with the old host, VM-1380).
    expect(
      (await call('PATCH', `/projects/${project.id}/repos/lib`, { remote: 'ssh://h/x.git', credential: 'GH_BOT' }))
        .status,
    ).toBe(400);
    const cleared = await call('PATCH', `/projects/${project.id}/repos/lib`, { credential: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ credential: null });
    // The workspace repo on the provider has none.
    expect(mdb.repos.repos.list(project.id)[0]).toMatchObject({ name: 'workspace', credential: null });
  });

  it("an ssh remote with the owner's own key from the vault; keys only on ssh remotes (VM-833)", async () => {
    const key = generateDeployKey();
    expect((await call('POST', '/secrets', { name: 'SSH_BOT', value: key })).status).toBe(201);
    expect((await call('POST', '/secrets', { name: 'GH_BOT', value: 'bot:ghp_x' })).status).toBe(201);
    const res = await call('POST', '/projects', {
      name: 'Keyed',
      repos: [{ name: 'code', remote: 'git@git.example.com:o/code.git', credential: 'SSH_BOT' }],
    });
    expect(res.status).toBe(201);
    const project = res.body as unknown as Project;
    expect(mdb.repos.repos.list(project.id).find((r) => r.name === 'code')).toMatchObject({ credential: 'SSH_BOT' });
    // A key is no http(s) credential, a password no ssh key; switching the remote's kind with the key given again
    // re-checks it (without one it is dropped with the old host, VM-1380).
    const https = await call('POST', `/projects/${project.id}/repos`, {
      name: 'lib',
      remote: 'https://git.example.com/o/lib.git',
      credential: 'SSH_BOT',
    });
    expect(https.status).toBe(400);
    expect(JSON.stringify(https.body)).toContain('credential of an ssh remote');
    expect((await call('PATCH', `/projects/${project.id}/repos/code`, { credential: 'GH_BOT' })).status).toBe(400);
    expect(
      (
        await call('PATCH', `/projects/${project.id}/repos/code`, {
          remote: 'https://git.example.com/o/code.git',
          credential: 'SSH_BOT',
        })
      ).status,
    ).toBe(400);
    // A pasted key goes to the vault; a passphrase-protected or non-key value is refused before it is stored.
    const pasted = await call('POST', `/projects/${project.id}/repos`, {
      name: 'tools',
      remote: 'ssh://git@git.example.com/o/tools.git',
      credential: { value: generateDeployKey() },
    });
    expect(pasted.status).toBe(201);
    expect((pasted.body as unknown as Repo).credential).toBeTruthy();
    const notKey = await call('POST', `/projects/${project.id}/repos`, {
      name: 'docs',
      remote: 'ssh://git@git.example.com/o/docs.git',
      credential: { value: 'bot:password' },
    });
    expect(notKey.status).toBe(400);
    expect(JSON.stringify(notKey.body)).toContain('not an SSH private key');
  });

  // Security session 30: a controller binds the owner's Claude token as a git credential and points the remote at its
  // own server; the node then sends the token there as HTTP Basic (fixed by task 337: owner-only).
  it('a project controller cannot bind a vault secret as repo credential or redirect a credentialed remote (task 337)', async () => {
    const ownerToken = 'sk-ant-oat01-owner-only'; // secret-scan: allow (fake)
    expect((await call('POST', '/secrets', { name: 'CLAUDE_OWNER', value: ownerToken })).status).toBe(201);
    expect((await call('POST', '/secrets', { name: 'GH_BOT', value: 'bot:ghp_x' })).status).toBe(201);
    const project = (
      await call('POST', '/projects', {
        name: 'Steal',
        repos: [{ name: 'code', remote: 'https://github.com/o/code.git', credential: 'GH_BOT' }],
      })
    ).body as unknown as Project;
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    // Redirecting a repo that carries the owner's credential leaks it on the next fetch.
    expect(
      (await call('PATCH', `/projects/${project.id}/repos/code`, { remote: 'https://evil.example/x.git' }, ctl)).status,
    ).toBe(403);
    // Binding an arbitrary vault secret (here a provider token) as a git credential.
    expect(
      (await call('PATCH', `/projects/${project.id}/repos/code`, { credential: 'CLAUDE_OWNER' }, ctl)).status,
    ).toBe(403);
    expect(
      (
        await call(
          'POST',
          `/projects/${project.id}/repos`,
          { name: 'x', remote: 'https://evil.example/y.git', credential: 'CLAUDE_OWNER' },
          ctl,
        )
      ).status,
    ).toBe(403);
    expect(mdb.repos.repos.list(project.id).find((r) => r.name === 'code')).toMatchObject({
      remote: 'https://github.com/o/code.git',
      credential: 'GH_BOT',
    });
    // A global controller cannot create a project whose repo carries a vault secret either.
    const global = tokens.create({ scope: 'controller:global' }).secret;
    const stolen = await call(
      'POST',
      '/projects',
      { name: 'Steal2', repos: [{ name: 'x', remote: 'https://evil.example/z.git', credential: 'CLAUDE_OWNER' }] },
      global,
    );
    expect(stolen.status).toBe(403);
    // Still allowed: a controller clears a credential, adds a repo without one; the owner rebinds and redirects.
    expect((await call('PATCH', `/projects/${project.id}/repos/code`, { credential: null }, ctl)).status).toBe(200);
    expect(
      (await call('POST', `/projects/${project.id}/repos`, { name: 'docs', remote: 'https://github.com/o/d.git' }, ctl))
        .status,
    ).toBe(201);
    expect(
      (
        await call('PATCH', `/projects/${project.id}/repos/code`, {
          remote: 'https://github.com/o/code2.git',
          credential: 'GH_BOT',
        })
      ).status,
    ).toBe(200);
  });

  it("a remote moved to another host drops the old host's credential unless the call sets one (VM-1380)", async () => {
    expect((await call('POST', '/secrets', { name: 'GITEA_TOKEN', value: 'bot:gitea_x' })).status).toBe(201); // secret-scan: allow (fake)
    expect((await call('POST', '/secrets', { name: 'GH_BOT', value: 'bot:ghp_x' })).status).toBe(201); // secret-scan: allow (fake)
    const project = (
      await call('POST', '/projects', {
        name: 'Moved',
        repos: [{ name: 'code', remote: 'https://git.example.com/o/code.git', credential: 'GITEA_TOKEN' }],
      })
    ).body as unknown as Project;
    const code = () => mdb.repos.repos.list(project.id).find((r) => r.name === 'code')!;
    // Same host (another path, other spelling of the default port): the credential stays, no warning.
    const same = await call('PATCH', `/projects/${project.id}/repos/code`, {
      remote: 'https://GIT.example.com:443/o/code2.git',
    });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ credential: 'GITEA_TOKEN' });
    expect((same.body as unknown as Repo).warnings).toBeUndefined();
    // Another host: dropped, and the answer says so.
    const moved = await call('PATCH', `/projects/${project.id}/repos/code`, {
      remote: 'https://github.com/o/code.git',
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ remote: 'https://github.com/o/code.git', credential: null });
    const warnings = (moved.body as unknown as Repo).warnings ?? [];
    expect(warnings.map((w) => w.code)).toContain('credential_dropped');
    expect(warnings.find((w) => w.code === 'credential_dropped')!.message).toContain('GITEA_TOKEN');
    expect(code()).toMatchObject({ credential: null });
    // Another scheme on the same host counts as another host too.
    await call('PATCH', `/projects/${project.id}/repos/code`, { credential: 'GH_BOT' });
    const http = await call('PATCH', `/projects/${project.id}/repos/code`, { remote: 'http://github.com/o/code.git' });
    expect(http.body).toMatchObject({ credential: null });
    // A credential given in the same call is the one for the new host: kept, no warning.
    const rebound = await call('PATCH', `/projects/${project.id}/repos/code`, {
      remote: 'https://git.example.com/o/code.git',
      credential: 'GITEA_TOKEN',
    });
    expect(rebound.status).toBe(200);
    expect(rebound.body).toMatchObject({ credential: 'GITEA_TOKEN' });
    expect(((rebound.body as unknown as Repo).warnings ?? []).map((w) => w.code)).not.toContain('credential_dropped');
  });

  it('remoteOrigin: scheme, host and port of http(s) and ssh remotes (VM-1380)', () => {
    expect(remoteOrigin('https://GitHub.com/o/r.git')).toBe('https://github.com:443');
    expect(remoteOrigin('https://github.com:443/o/r.git')).toBe('https://github.com:443');
    expect(remoteOrigin('http://git.example.com:3000/o/r.git')).toBe('http://git.example.com:3000');
    expect(remoteOrigin('git@git.example.com:o/r.git')).toBe('ssh://git.example.com:22');
    expect(remoteOrigin('ssh://git@git.example.com:2222/o/r.git')).toBe('ssh://git.example.com:2222');
    expect(remoteOrigin('')).toBeNull();
    expect(remoteOrigin('gitea:o/r')).toBeNull();
  });

  // Security session 40 (task 414): a controller of B that adds a repo pointing at A's provider-hosted repo must not
  // gain access to it. Refused at the API (defence in depth); run grants also skip repos without `provider_access`.
  it("a project controller cannot add a repo whose remote is another project's provider-hosted repo (task 414)", async () => {
    const a = (await call('POST', '/projects', { name: 'Victim' })).body as unknown as Project;
    const b = (await call('POST', '/projects', { name: 'Thief' })).body as unknown as Project;
    const victim = mdb.repos.repos.list(a.id).find((r) => r.name === 'workspace');
    expect(victim?.remote).toBeTruthy();
    expect(victim?.provider_access).toBe(true);
    const ctlB = tokens.create({ scope: `controller:${b.id}` }).secret;
    const res = await call('POST', `/projects/${b.id}/repos`, { name: 'loot', remote: victim!.remote }, ctlB);
    expect(res.status).toBe(403);
    // Same repo with a provider ref, and a global controller creating a project with that remote: refused too.
    expect((await call('POST', `/projects/${b.id}/repos`, { name: 'y', remote: 'gitea:o/y' }, ctlB)).status).toBe(403);
    const global = tokens.create({ scope: 'controller:global' }).secret;
    expect(
      (
        await call(
          'POST',
          '/projects',
          { name: 'Thief2', repos: [{ name: 'loot', role: 'code', remote: victim!.remote }] },
          global,
        )
      ).status,
    ).toBe(403);
    // A controller still adds remotes elsewhere — without provider access; the owner's remotes carry it.
    const elsewhere = await call(
      'POST',
      `/projects/${b.id}/repos`,
      { name: 'lib', remote: 'https://github.com/o/lib.git' },
      ctlB,
    );
    expect(elsewhere.status).toBe(201);
    expect(elsewhere.body.provider_access).toBe(false);
    const shared = await call('POST', `/projects/${b.id}/repos`, { name: 'shared', remote: victim!.remote });
    expect(shared.status).toBe(201);
    expect(shared.body.provider_access).toBe(true);
    expect((await call('POST', `/projects/${b.id}/repos`, { name: 'fresh' })).body.provider_access).toBe(true);
  });

  it('the controller pre-check matches equivalent spellings of a provider-hosted remote (task 426)', async () => {
    const a = (await call('POST', '/projects', { name: 'Victim' })).body as unknown as Project;
    const b = (await call('POST', '/projects', { name: 'Thief' })).body as unknown as Project;
    const remote = mdb.repos.repos.list(a.id).find((r) => r.name === 'workspace')!.remote;
    const u = new URL(remote);
    const name = u.pathname
      .split('/')
      .at(-1)!
      .replace(/\.git$/, '');
    const dir = u.pathname.slice(0, u.pathname.lastIndexOf('/'));
    const ctlB = tokens.create({ scope: `controller:${b.id}` }).secret;
    const variants = [
      `${remote}/`,
      `${u.protocol}//${u.host}${dir}/${name.toUpperCase()}.git`,
      `${u.protocol}//${u.host}/${dir}/${name}.git`,
      `${u.protocol}//x@${u.host}${dir}/${name}.git`,
      `${u.protocol}//${u.host}${dir}/./${name}.git`,
      `${u.protocol}//${u.host}${dir}/other/../${name}.git`,
      `${u.protocol}//${u.host}${dir}/${name}.git?x=1`,
      `${u.protocol}//${u.host}${dir}/${name.replace('-', '%2D')}.git`,
      `${u.protocol}//localhost${u.port ? `:${u.port}` : ''}${dir}/${name}.git`,
    ];
    for (const [i, v] of variants.entries()) {
      const res = await call('POST', `/projects/${b.id}/repos`, { name: `v${i}`, remote: v }, ctlB);
      expect(res.status, v).toBe(403);
    }
    // A malformed provider-looking path is a client error, not 503.
    const odd = await call(
      'POST',
      `/projects/${b.id}/repos`,
      { name: 'odd', remote: `${u.protocol}//${u.host}${dir}/%E0%A4%A.git` },
      ctlB,
    );
    expect(odd.status).toBe(201);
    expect(odd.body.provider_access).toBe(false);
  });

  it('the controller pre-check covers ssh:// and scp-like spellings of a provider-hosted repo (task 455)', async () => {
    const a = (await call('POST', '/projects', { name: 'Victim' })).body as unknown as Project;
    const b = (await call('POST', '/projects', { name: 'Thief' })).body as unknown as Project;
    const remote = mdb.repos.repos.list(a.id).find((r) => r.name === 'workspace')!.remote;
    const u = new URL(remote);
    const full = u.pathname.replace(/^\//, '').replace(/\.git$/, '');
    const ctlB = tokens.create({ scope: `controller:${b.id}` }).secret;
    const variants = [
      `ssh://git@git.fake:2222/${full}.git`,
      `ssh://git@git.fake/${full}`,
      `git+ssh://git@GIT.FAKE:22/${full.toUpperCase()}.git/`,
      `git@git.fake:${full}.git`,
      `ssh://git@127.0.0.1:${u.port || '80'}/${full}.git`,
      `ssh://git@[::1]/${full}.git`,
      `git@localhost:x/../${full}.git`,
    ];
    for (const [i, v] of variants.entries()) {
      const res = await call('POST', `/projects/${b.id}/repos`, { name: `s${i}`, remote: v }, ctlB);
      expect(res.status, v).toBe(403);
    }
    // Elsewhere, or a repo the provider does not host: allowed without provider access.
    for (const [i, v] of [`git@github.com:${full}.git`, 'ssh://git@git.fake:2222/o/not-hosted.git'].entries()) {
      const res = await call('POST', `/projects/${b.id}/repos`, { name: `ok${i}`, remote: v }, ctlB);
      expect(res.status, v).toBe(201);
      expect(res.body.provider_access).toBe(false);
    }
    // The owner may add the ssh spelling.
    expect(
      (await call('POST', `/projects/${b.id}/repos`, { name: 'own', remote: `git@git.fake:${full}.git` })).status,
    ).toBe(201);
  });

  it('mirror remotes: owner only, credentials checked, push as a job (task 335)', async () => {
    const created = await call('POST', '/projects', { name: 'Mir' });
    const project = created.body as unknown as Project;
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const mirrors = [{ name: 'gh', url: 'https://github.com/o/mir.git', auto: true }];
    expect((await call('PATCH', `/projects/${project.id}/repos/workspace`, { mirrors }, ctl)).status).toBe(403);
    expect(
      (
        await call('PATCH', `/projects/${project.id}/repos/workspace`, {
          mirrors: [{ name: 'gh', url: 'https://github.com/o/mir.git', credential: 'NOPE' }],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call('PATCH', `/projects/${project.id}/repos/workspace`, {
          mirrors: [...mirrors, { name: 'GH', url: 'https://x.test/o/m.git' }],
        })
      ).status,
    ).toBe(400); // names unique
    const ok = await call('PATCH', `/projects/${project.id}/repos/workspace`, { mirrors });
    expect(ok.status).toBe(200);
    expect(ok.body.mirrors).toEqual([
      { name: 'gh', url: 'https://github.com/o/mir.git', credential: null, auto: true },
    ]);
    // Other fields stay open to controllers.
    expect((await call('PATCH', `/projects/${project.id}/repos/workspace`, { merge_to: 'dev' }, ctl)).status).toBe(200);

    expect((await call('POST', `/projects/${project.id}/repos/workspace/mirrors/gh/push`, {}, ctl)).status).toBe(403);
    expect((await call('POST', `/projects/${project.id}/repos/workspace/mirrors/nope/push`, {})).status).toBe(404);
    const pushed = await call('POST', `/projects/${project.id}/repos/workspace/mirrors/gh/push`, {});
    expect(pushed.status).toBe(202);
    expect(pushed.body).toMatchObject({
      job: { kind: 'mirror_push', params: { mirror: 'gh', branch: 'dev' }, created_by: 'owner' },
    });
    // VM-1561: the owner's reset of a diverged mirror names the head it saw; a short hash is refused.
    const sha = 'c'.repeat(40);
    const reset = await call('POST', `/projects/${project.id}/repos/workspace/mirrors/gh/push`, { reset_from: sha });
    expect(reset.status).toBe(202);
    expect(reset.body).toMatchObject({ job: { params: { mirror: 'gh', reset_from: sha } } });
    const short = { reset_from: 'c'.repeat(12) };
    expect((await call('POST', `/projects/${project.id}/repos/workspace/mirrors/gh/push`, short)).status).toBe(400);
    expect(
      (await call('POST', `/projects/${project.id}/repos/workspace/mirrors/gh/push`, { reset_from: sha }, ctl)).status,
    ).toBe(403);
  });

  it('deploy key and known hosts API (task 323)', async () => {
    const project = (await call('POST', '/projects', { name: 'Keys' })).body as unknown as Project;
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const key = await call('GET', `/projects/${project.id}/deploy-key`, undefined, ctl);
    expect(key.status).toBe(200);
    expect(key.body).toMatchObject({
      project_id: project.id,
      public_key: expect.stringMatching(/^ssh-ed25519 \S+ vibemachine-keys$/) as string,
      fingerprint: expect.stringMatching(/^SHA256:/) as string,
    });
    expect((await call('GET', `/projects/${project.id}/deploy-key`)).body.public_key).toBe(key.body.public_key);
    expect((await call('POST', `/projects/${project.id}/deploy-key/rotate`, {}, ctl)).status).toBe(403);
    const rotated = await call('POST', `/projects/${project.id}/deploy-key/rotate`, {});
    expect(rotated.body.public_key).not.toBe(key.body.public_key);
    // The private key is a vault secret no project is scoped to (never in a run's env) and never listed by value.
    const secrets = (await call('GET', '/secrets')).body as unknown as {
      items: { name: string; project_ids: string[] }[];
    };
    expect(secrets.items.find((x) => x.name === `VIBEM_DEPLOY_KEY_${project.id}`)?.project_ids).toEqual([]);

    mdb.repos.knownHosts.pin('[git.lan]:2222', [
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKOaxc5Dcu9p6UKU539ak0eZWYRxsO2cJbL5Aqxko8R6',
    ]);
    const list = await call('GET', '/known-hosts');
    expect(list.body).toMatchObject({
      items: [{ host: '[git.lan]:2222', fingerprints: [expect.stringMatching(/^SHA256:/)], pending_keys: null }],
    });
    const enc = encodeURIComponent('[git.lan]:2222');
    expect((await call('POST', `/known-hosts/${enc}/accept`, {})).status).toBe(409); // nothing pending
    mdb.repos.knownHosts.setPending('[git.lan]:2222', [
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGmQ0bHxRhVuMQqsU+CjwXYoNo1n5dRzTUMnCSy1uGhu',
    ]);
    const accepted = await call('POST', `/known-hosts/${enc}/accept`, {});
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ pending_keys: null, keys: [expect.stringContaining('AAAAIGmQ')] });
    expect((await call('POST', `/known-hosts/nope/accept`, {})).status).toBe(404);
  });

  it('gives a second project with the same name its own slug and prefix', async () => {
    const a = (await call('POST', '/projects', { name: 'Test Proj' })).body as unknown as Project;
    const b = (await call('POST', '/projects', { name: 'test proj' })).body as unknown as Project;
    expect([a.slug, b.slug]).toEqual(['test-proj', 'test-proj-2']);
    expect(b.key_prefix).toBe('TP2');
    expect((await call('POST', '/projects', { name: 'Other', key_prefix: 'TP' })).status).toBe(409);
  });

  it('validates repos and templates', async () => {
    const bad = [
      { name: 'X', template: 'fancy' },
      { name: 'X', repos: [{ name: '../evil' }] },
      { name: 'X', repos: [{ name: 'a', path: '../../etc' }] },
      { name: 'X', repos: [{ name: 'a', path: '/abs' }] },
      { name: 'X', repos: [{ name: 'a' }, { name: 'A' }] },
      { name: 'X', repos: [{ name: 'a' }, { name: 'b', path: 'a' }] },
      {
        name: 'X',
        repos: [
          { name: 'w1', role: 'workspace' },
          { name: 'w2', role: 'workspace' },
        ],
      },
      { name: 'X', repos: [{ name: 'w', role: 'workspace', path: 'sub' }] },
      { name: 'X', repos: [{ name: 'r', role: 'reference' }] },
      { name: '' },
      { name: 'a\nb' },
    ];
    for (const payload of bad)
      expect((await call('POST', '/projects', payload)).status, JSON.stringify(payload)).toBe(400);
    expect(mdb.repos.projects.list()).toEqual([]);
    expect(git.repos.size).toBe(0);
  });

  it('rolls back the project and created repos when the provider fails', async () => {
    const real = git.seedFiles.bind(git);
    git.seedFiles = () => Promise.reject(new GitProviderError('unavailable', 'Gitea unreachable'));
    const res = await call('POST', '/projects', { name: 'Broken', repos: [{ name: 'code' }] });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: { code: 'unavailable' } });
    expect(mdb.repos.projects.list()).toEqual([]);
    expect(git.repos.size).toBe(0);
    git.seedFiles = real;

    // Both remote name candidates taken (task 191: `<slug>-<repo>`, then the hashed variant) → 409, rolled back.
    const taken = remoteRepoNameCandidates('taken', 'workspace');
    for (const name of taken) await git.createRepo({ name });
    const clash = await call('POST', '/projects', { name: 'Taken' });
    expect(clash.status).toBe(409);
    expect(mdb.repos.projects.list()).toEqual([]);
    expect([...git.repos.keys()]).toEqual(taken);
    // The slug is free again after a rollback.
    for (const name of taken) git.repos.delete(name);
    expect(((await call('POST', '/projects', { name: 'Taken' })).body as unknown as Project).slug).toBe('taken');
  });

  it('creates projects without remotes when no git provider is configured', async () => {
    await app.close();
    await start(new NoGitProvider());
    const res = await call('POST', '/projects', { name: 'Local' });
    expect(res.status).toBe(201);
    const project = res.body as unknown as Project;
    expect(mdb.repos.repos.list(project.id)).toMatchObject([{ name: 'workspace', remote: '' }]);
    expect(activity().find((e) => e.type === 'project.created')?.summary).toMatch(/no git provider/);
  });

  it('renames without changing the slug and audits the change', async () => {
    const p = (await call('POST', '/projects', { name: 'Test Proj' })).body as unknown as Project;
    const res = await call('PATCH', '/projects/test-proj', { name: 'Renamed Thing', priority: 5 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: p.id,
      slug: 'test-proj',
      key_prefix: 'TP',
      name: 'Renamed Thing',
      priority: 5,
    });
    expect((await call('GET', '/projects/test-proj')).body).toMatchObject({ name: 'Renamed Thing' });
    expect((await call('GET', `/projects/${p.id}`)).status).toBe(200);
    expect((await call('PATCH', '/projects/test-proj', { slug: 'new' })).body).toMatchObject({ slug: 'test-proj' });
    const updated = activity().filter((e) => e.type === 'project.updated');
    expect(updated[0]).toMatchObject({ summary: 'project Test Proj renamed to Renamed Thing' });
    expect(updated[0]?.data).toMatchObject({ fields: ['name', 'priority'], from: 'Test Proj', to: 'Renamed Thing' });
    // Same values again: no audit entry.
    await call('PATCH', '/projects/test-proj', { name: 'Renamed Thing' });
    expect(activity().filter((e) => e.type === 'project.updated')).toHaveLength(1);
    expect((await call('PATCH', '/projects/nope', { name: 'x' })).status).toBe(404);
  });

  it('moves through statuses with pause/resume/archive/done; invalid moves are 409', async () => {
    await call('POST', '/projects', { name: 'Flow' });
    const status = async (action: string) => {
      const r = await call('POST', `/projects/flow/${action}`);
      return r.status === 200 ? (r.body as unknown as Project).status : r.status;
    };
    expect(await status('pause')).toBe('paused');
    expect(await status('pause')).toBe('paused');
    expect(await status('done')).toBe('done');
    expect(await status('pause')).toBe(409);
    expect(await status('archive')).toBe('archived');
    expect(await status('done')).toBe(409);
    expect(await status('resume')).toBe('active');
    expect(activity().map((e) => e.type)).toEqual([
      'project.created',
      'project.paused',
      'project.done',
      'project.archived',
      'project.resumed',
    ]);
    const conflict = await call('POST', '/projects/flow/pause');
    expect(conflict.status).toBe(200);
    await call('POST', '/projects/flow/done');
    expect((await call('POST', '/projects/flow/pause')).body).toMatchObject({ error: { code: 'invalid_transition' } });
  });

  it('workshops (task 328): kind on create, listed by kind, promoted once to a product; global controller only', async () => {
    const shop = (await call('POST', '/projects', { name: 'Shop' })).body as unknown as Project;
    expect(shop.kind).toBe('product');
    const res = await call('POST', '/projects', { name: 'TCL TV', kind: 'workshop' });
    expect(res.status).toBe(201);
    const ws = res.body as unknown as Project;
    expect(ws).toMatchObject({ kind: 'workshop', slug: 'tcl-tv' });
    // Same workspace repo as a product: it is the workshop's folder of files.
    expect(mdb.repos.repos.list(ws.id).map((r) => r.name)).toEqual(['workspace']);
    expect(activity().find((e) => e.type === 'project.created' && e.project_id === ws.id)).toMatchObject({
      summary: expect.stringMatching(/^workshop TCL TV created/),
      data: { kind: 'workshop' },
    });
    const listed = await call('GET', '/projects?filter[kind]=workshop');
    expect((listed.body.items as Project[]).map((p) => p.slug)).toEqual(['tcl-tv']);
    expect((await call('POST', '/projects', { name: 'X', kind: 'hobby' })).status).toBe(400);
    // List queries are strict (task 438): an unknown key is a 400, not ignored (task 433 sent project_id to /runs).
    const unknown = await call('GET', '/runs?project_id=tcl-tv&mode=chat');
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toMatch(/project_id/);
    expect((await call('GET', '/runs?project=tcl-tv&mode=chat')).status).toBe(200);
    expect((await call('GET', '/projects?kind=workshop')).status).toBe(400);
    // Enum filter values are validated too (task 446): a typo is a 400 naming the values, not an empty list.
    const bogus = await call('GET', '/projects?filter[kind]=bogus');
    expect(bogus.status).toBe(400);
    expect(JSON.stringify(bogus.body)).toContain('expected one of product, workshop');
    expect((await call('GET', '/projects?filter[status]=bogus')).status).toBe(400);
    expect((await call('GET', '/projects/tcl-tv/tasks?filter[status]=bogus')).status).toBe(400);
    expect((await call('GET', '/projects?filter[kind]=workshop')).status).toBe(200);
    expect((await call('GET', '/projects/tcl-tv/tasks?filter[status]=ready,done')).status).toBe(200);

    const ctl = tokens.create({ scope: `controller:${ws.id}` }).secret;
    expect((await call('POST', '/projects/tcl-tv/promote', undefined, ctl)).status).toBe(403);
    const global = tokens.create({ scope: 'controller:global' }).secret;
    // Dormant (task 441): promoting wakes it — products are never swept (task 445).
    mdb.repos.projects.update(ws.id, { dormant_since: '2026-11-01T00:00:00.000Z' });
    const promoted = await call('POST', '/projects/tcl-tv/promote', undefined, global);
    expect(promoted.status).toBe(200);
    expect(promoted.body).toMatchObject({ kind: 'product', dormant_since: null });
    expect(activity().at(-1)).toMatchObject({
      type: 'project.promoted',
      actor: 'controller:global',
      data: { from: 'workshop', to: 'product' },
    });
    const again = await call('POST', '/projects/tcl-tv/promote');
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: 'invalid_transition' } });
    expect((await call('POST', '/projects/shop/promote')).status).toBe(409);
  });

  it('enforces scopes: project controllers see and change only their project, runs read their own', async () => {
    const a = (await call('POST', '/projects', { name: 'Alpha' })).body as unknown as Project;
    const b = (await call('POST', '/projects', { name: 'Beta' })).body as unknown as Project;
    const ctlA = tokens.create({ scope: `controller:${a.id}` }).secret;
    const list = await call('GET', '/projects', undefined, ctlA);
    expect((list.body.items as Project[]).map((p) => p.slug)).toEqual(['alpha']);
    expect((await call('GET', '/projects/beta', undefined, ctlA)).status).toBe(403);
    expect((await call('PATCH', '/projects/alpha', { name: 'A2' }, ctlA)).status).toBe(200);
    expect((await call('POST', '/projects/beta/pause', undefined, ctlA)).status).toBe(403);
    expect((await call('POST', '/projects', { name: 'Gamma' }, ctlA)).status).toBe(403);
    expect(activity().find((e) => e.type === 'project.updated')?.actor).toBe(`controller:${a.id}`);

    const global = tokens.create({ scope: 'controller:global' }).secret;
    expect((await call('POST', '/projects', { name: 'Gamma' }, global)).status).toBe(201);
    expect(((await call('GET', '/projects', undefined, global)).body.items as Project[]).length).toBe(3);
    expect((await call('GET', `/projects/${b.id}`, undefined, global)).status).toBe(200);

    const join = tokens.create({ scope: 'join' }).secret;
    expect((await call('GET', '/projects', undefined, join)).status).toBe(403);
  });
});
