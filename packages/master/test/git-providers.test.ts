// Git providers at runtime (decision 59, task 411): seeding from env, several providers, one default for new projects,
// each project keeps its provider, explicit choice at creation, owner-only management.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionRegistry, NoGitProvider, type GitProvider, type GitProviderEntry } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { newId } from '../src/db/ids.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/bus.js';
import { FakeGitProvider } from '../src/git/fake.js';
import type { GitProviderService } from '../src/git/providers.js';
import { RepoService } from '../src/projects/repos.js';
import { ProjectSecretNeeds } from '../src/projects/secret-needs.js';
import { ProjectService } from '../src/projects/service.js';
import { memoryDb } from './db.js';
import { gitHosts } from './git-hosts.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

const ENV = {
  gitProvider: 'builtin',
  giteaUrl: undefined,
  giteaOwner: undefined,
  giteaTokenSecret: 'GITEA_ADMIN_TOKEN',
};

describe('GitProviderService (task 411)', () => {
  let db: MasterDatabase;
  let builtin: NamedFake;
  let added: Map<string, NamedFake>;
  let providers: GitProviderService;
  let bus: EventBus | undefined;
  const setup = (env = ENV) => {
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NoGitProvider());
    registry.registerBuiltin('git', builtin);
    // The env Gitea is registered only with its URL (extensions.ts).
    if (env.giteaUrl) registry.registerBuiltin('git', new NamedFake('gitea'));
    ({ providers } = gitHosts({
      db,
      registry,
      env,
      events: bus,
      build: (cfg) => {
        const git = new NamedFake('gitea');
        added.set(cfg.url!, git);
        return git;
      },
    }));
    providers.seed();
    providers.storeDefault();
  };
  beforeEach(() => {
    db = memoryDb();
    builtin = new NamedFake('builtin');
    added = new Map();
    bus = undefined;
  });
  afterEach(() => db.close());

  it('a fresh install seeds the env providers; VIBEM_GIT_PROVIDER is the default; old projects are pinned', () => {
    const old = db.repos.projects.create({ slug: 'old', name: 'Old' });
    setup();
    expect(providers.list().map((p) => [p.name, p.kind, p.is_default, p.env])).toEqual([
      ['builtin', 'builtin', true, true],
      ['none', 'none', false, true],
    ]);
    expect(db.repos.projects.get(old.id)?.git_provider).toBe('builtin');
    // A provider that knows its URL without a check (the built-in one) lists it (task 430).
    Object.defineProperty(builtin, 'url', { value: 'http://master:3100/git/' });
    expect(providers.list().find((p) => p.name === 'builtin')?.url).toBe('http://master:3100/git/');
    expect(providers.list().find((p) => p.name === 'none')?.url).toBeNull();
    // A restart with another env keeps the stored default (the env only seeds it).
    setup({ ...ENV, gitProvider: 'none' });
    expect(providers.defaultName()).toBe('builtin');
  });

  it('an env Gitea that loses its URL (the removed bundled profile) stays as an added Gitea with its projects (VM-1453)', async () => {
    const bundled = { ...ENV, gitProvider: 'gitea', giteaUrl: 'http://gitea:3000' } as typeof ENV & {
      giteaUrl: string;
    };
    const row = () => db.repos.integrations.byName('gitea');
    setup(bundled);
    expect(providers.defaultName()).toBe('gitea');
    expect(row()).toMatchObject({ source: 'env', url: 'http://gitea:3000' });
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    await projects.create({ name: 'On gitea' }, 'owner');
    const id = db.repos.projects.getBySlug('on-gitea')!.id;
    expect(db.repos.projects.get(id)?.git_provider).toBe('gitea');

    // The update: no VIBEM_GITEA_URL any more (the master falls back to builtin for its env default).
    setup();
    expect(row()).toMatchObject({
      source: 'owner',
      url: 'http://gitea:3000',
      auth: { secret: 'GITEA_ADMIN_TOKEN' },
    });
    expect(providers.defaultName()).toBe('gitea');
    // Built from its row now, like a Gitea the owner added: the project keeps its provider.
    expect(providers.forProject(id)).toBe(added.get('http://gitea:3000'));
    expect(providers.list().find((p) => p.name === 'gitea')).toMatchObject({ env: false, error: null });
    // A second start changes nothing; VIBEM_GITEA_URL set again hands the row back to the env.
    setup();
    expect(row()?.source).toBe('owner');
    setup(bundled);
    expect(row()?.source).toBe('env');
  });

  it('a Gitea added and made default hosts new projects; older ones keep builtin; an explicit choice wins', async () => {
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    const before = await projects.create({ name: 'Before' }, 'owner');
    expect(before.git_provider).toBe('builtin');
    expect(builtin.calls).toContain('createRepo:before-workspace');

    providers.create(
      { name: 'gitea-home', kind: 'gitea', url: 'http://gitea.lan:3000/', token_secret: 'GITEA_HOME_TOKEN' },
      'owner',
    );
    expect(providers.list().find((p) => p.name === 'gitea-home')).toMatchObject({
      url: 'http://gitea.lan:3000',
      is_default: false,
      projects: 0,
    });
    providers.setDefault('gitea-home', 'owner');
    const after = await projects.create({ name: 'After' }, 'owner');
    expect(after.git_provider).toBe('gitea-home');
    const gitea = added.get('http://gitea.lan:3000')!;
    expect(gitea.calls).toContain('createRepo:after-workspace');
    expect(providers.forProject(before.id)).toBe(builtin);
    expect(providers.forProject(after.id)).toBe(gitea);

    const explicit = await projects.create({ name: 'Explicit', git_provider: 'builtin' }, 'owner');
    expect(explicit.git_provider).toBe('builtin');
    await expect(projects.create({ name: 'Nope', git_provider: 'missing' }, 'owner')).rejects.toThrow(
      /unknown git integration missing/,
    );
    expect(db.repos.projects.list().map((p) => p.slug)).not.toContain('nope');
  });

  it('a check is remembered in the list row until the provider changes (task 461)', async () => {
    setup();
    providers.create({ name: 'gitea-home', kind: 'gitea', url: 'http://gitea.lan:3000', token_secret: 'T' }, 'owner');
    const row = () => providers.list().find((p) => p.name === 'gitea-home')!;
    expect(row().last_check).toBeNull();
    const gitea = added.get('http://gitea.lan:3000')!;
    gitea.check = async () => ({ kind: 'gitea', ok: false, error: 'connect ECONNREFUSED' });
    await providers.check('gitea-home');
    expect(row().last_check).toMatchObject({ ok: false, error: 'connect ECONNREFUSED', version: null });
    providers.patch('gitea-home', { owner: 'me' }, undefined, 'owner');
    expect(row().last_check).toBeNull();
  });

  it('renames an added provider: projects follow, the old name still resolves, audited; names checked (VM-46)', async () => {
    bus = new EventBus({ repos: db.repos, transaction: db.transaction });
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    providers.create({ name: 'home-gitea', kind: 'gitea', url: 'http://gitea.lan', token_secret: 'T' }, 'owner');
    providers.setDefault('home-gitea', 'owner');
    const p = await projects.create({ name: 'On home' }, 'owner');

    expect(() => providers.patch('home-gitea', { name: 'builtin' }, undefined, 'o')).toThrow(/reserved/);
    expect(() => providers.patch('home-gitea', { name: 'gitea' }, undefined, 'o')).toThrow(/reserved/);
    expect(() => providers.patch('builtin', { name: 'mine' }, undefined, 'o')).toThrow(/built in/);
    const renamed = providers.patch('home-gitea', { name: 'gitea-home' }, undefined, 'owner');
    expect(renamed).toMatchObject({ name: 'gitea-home', is_default: true, projects: 1, url: 'http://gitea.lan' });
    expect(db.repos.projects.get(p.id)?.git_provider).toBe('gitea-home');
    expect(providers.forProject(p.id)).toBe(added.get('http://gitea.lan'));
    expect(providers.list().map((e) => e.name)).toEqual(['builtin', 'none', 'gitea-home']);
    const [ev] = db.repos.events.list({ type: 'integration.renamed' });
    expect(ev).toMatchObject({ data: { from: 'home-gitea', name: 'gitea-home' } });
    // The old name still addresses it (test, set, default) until another provider takes it.
    expect(providers.resolve('home-gitea')).toBe('gitea-home');
    expect((await providers.check('home-gitea')).url).toBe('http://gitea.lan');
    expect(providers.patch('home-gitea', { owner: 'me' }, undefined, 'owner')).toMatchObject({
      name: 'gitea-home',
      owner: 'me',
    });
    // A rename chain follows through; a rename plus other fields applies both.
    expect(providers.patch('gitea-home', { name: 'g3', owner: 'org' }, undefined, 'owner')).toMatchObject({
      name: 'g3',
      owner: 'org',
    });
    expect(providers.resolve('home-gitea')).toBe('g3');
    providers.create({ name: 'home-gitea', kind: 'gitea', url: 'http://other', token_secret: 'T' }, 'owner');
    expect(providers.resolve('home-gitea')).toBe('home-gitea');
    expect(providers.resolve('nope')).toBe('nope');
  });

  it('delete honours If-Match (VM-2366)', () => {
    setup();
    const { version } = providers.create({ name: 'g2', kind: 'gitea', url: 'http://g2', token_secret: 'T' }, 'owner');
    const changed = providers.patch('g2', { owner: 'me' }, undefined, 'owner');
    expect(() => providers.delete('g2', 'owner', { ifMatch: [version] })).toThrow(/stale version/);
    expect(providers.delete('g2', 'owner', { ifMatch: [changed.version] })).toMatchObject({ ok: true });
  });

  it('guards: env providers are not edited or removed; the default and used providers are not removed', async () => {
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    expect(() => providers.patch('builtin', { url: 'http://x' }, undefined, 'owner')).toThrow(/built in/);
    expect(() => providers.delete('builtin', 'owner')).toThrow(/cannot be changed or removed/);
    providers.create({ name: 'g2', kind: 'gitea', url: 'http://g2', token_secret: 'T' }, 'owner');
    expect(() => providers.create({ name: 'g2', kind: 'gitea', url: 'http://g2', token_secret: 'T' }, 'o')).toThrow(
      /already exists/,
    );
    // Reserved built-in names (not listed without their env) get their own message (VM-45).
    expect(() =>
      providers.create({ name: 'gitea', kind: 'gitea', url: 'http://gitea.lan', token_secret: 'T' }, 'o'),
    ).toThrow(/name gitea is reserved for the Gitea of the environment .*choose another name/);
    expect(providers.list().map((p) => p.name)).not.toContain('gitea');
    expect(() => providers.create({ name: 'none', kind: 'gitea', url: 'http://g', token_secret: 'T' }, 'o')).toThrow(
      /reserved for no git host/,
    );
    providers.setDefault('g2', 'owner');
    expect(() => providers.delete('g2', 'owner')).toThrow(/is used by .*repo_host/);
    await projects.create({ name: 'On g2' }, 'owner');
    providers.setDefault('builtin', 'owner');
    expect(() => providers.delete('g2', 'owner')).toThrow(/g2 hosts the project/);
    const first = providers.forProject(db.repos.projects.getBySlug('on-g2')!.id);
    const patched = providers.patch('g2', { owner: 'team' }, [1], 'owner');
    expect(patched).toMatchObject({ owner: 'team', version: 2 });
    // A changed row gets a fresh instance.
    expect(providers.forProject(db.repos.projects.getBySlug('on-g2')!.id)).not.toBe(first);
  });

  it("the projects count leaves out the master's internal project; removal still counts it (VM-421)", async () => {
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    await projects.create({ name: 'Shop' }, 'owner');
    db.repos.projects.create({
      slug: 'global-controller',
      name: 'Global',
      internal: true,
      git_provider: 'builtin',
    } as never);
    expect(providers.list().find((p) => p.name === 'builtin')).toMatchObject({ projects: 1 });
    providers.create({ name: 'g2', kind: 'gitea', url: 'http://g2', token_secret: 'T' }, 'owner');
    db.repos.projects.create({ slug: 'internal-g2', name: 'Internal', internal: true, git_provider: 'g2' } as never);
    expect(providers.list().find((p) => p.name === 'g2')).toMatchObject({ projects: 0 });
    expect(() => providers.delete('g2', 'owner')).toThrow(/g2 hosts the project/);
  });

  it('moves a project to another provider once its repos live there; tasks and repos stay, old links go (VM-1355)', async () => {
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    const p = await projects.create(
      {
        name: 'Mover',
        repos: [
          { name: 'workspace', role: 'workspace' },
          { name: 'internal', role: 'code', path: 'internal' },
          { name: 'ext', role: 'reference', remote: 'https://elsewhere.example.com/x/ext.git' },
        ],
      },
      'owner',
    );
    expect(p.git_provider).toBe('builtin');
    const task = db.repos.tasks.create({ project_id: p.id, title: 'kept', key: 'MOV-1' } as never);
    const ws = db.repos.repos.list(p.id).find((r) => r.name === 'workspace')!;
    db.repos.gitLinks.create({
      project_id: p.id,
      repo_id: ws.id,
      kind: 'issue',
      number: 5,
      url: 'http://git.fake/vibem/mover-workspace/issues/5',
      title: 'old issue',
      task_ids: [task.id],
    });
    providers.create({ name: 'gh', kind: 'gitea', url: 'https://gh.example.com', token_secret: 'T' }, 'owner');
    const gh = providers.get('gh') as NamedFake;
    const events: unknown[] = [];
    bus = new EventBus({ repos: db.repos });
    bus.subscribe((e) => events.push(e));
    const mover = new ProjectService({ db, git: builtin, gitFor: providers, events: bus });

    // Nothing moved yet: both provider repos block; the external one (bound by the owner, so with the provider's
    // access) does not: the old provider does not host it either, it only loses that access.
    const dry = await mover.moveGitProvider(p, 'gh', { dryRun: true });
    expect(dry).toMatchObject({ dry_run: true, from: 'builtin', to: 'gh', blocking: ['workspace', 'internal'] });
    expect(dry.links_removed).toBe(1);
    await expect(mover.moveGitProvider(p, 'gh')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'not_hosted' },
    });
    expect(db.repos.projects.get(p.id)?.git_provider).toBe('builtin');

    // The owner pushed both repos to the new provider and pointed the remotes there (by hand, decision 59).
    for (const r of db.repos.repos.list(p.id).filter((x) => x.name !== 'ext')) {
      const created = await gh.createRepo({ name: r.name === 'workspace' ? 'mover' : 'mover-internal' });
      db.repos.repos.update(r.id, { remote: created.cloneUrl });
    }
    const moved = await mover.moveGitProvider(db.repos.projects.get(p.id)!, 'gh', { actor: 'owner' });
    expect(moved).toMatchObject({ dry_run: false, to: 'gh', blocking: [], links_removed: 1 });
    expect(moved.project.git_provider).toBe('gh');
    expect(providers.forProject(p.id)).toBe(gh);
    expect(
      db.repos.repos
        .list(p.id)
        .map((r) => [r.name, r.provider_access])
        .sort(),
    ).toEqual([
      ['ext', false],
      ['internal', true],
      ['workspace', true],
    ]);
    // Tasks stay; the old provider's issue link is gone (issue 5 on the new provider is another object).
    expect(db.repos.tasks.get(task.id)?.title).toBe('kept');
    expect(db.repos.gitLinks.list({ project_id: p.id })).toEqual([]);
    const moveEvent = JSON.stringify(events);
    expect(moveEvent).toContain('"type":"project.updated"');
    expect(moveEvent).toContain('"from":"builtin","to":"gh"');
    expect(moveEvent).toContain('"links_removed":1');
    // Again: it is there already; the internal project never moves this way.
    await expect(mover.moveGitProvider(moved.project, 'gh')).rejects.toMatchObject({ statusCode: 409 });
    await expect(mover.moveGitProvider(p, 'missing')).rejects.toThrow(/unknown git integration/);
  });

  it('a move gives access only to repos whose remote the owner set, and the check names the others (VM-2856)', async () => {
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    const p = await projects.create({ name: 'Mover', repos: [{ name: 'workspace', role: 'workspace' }] }, 'owner');
    providers.create({ name: 'gh', kind: 'gitea', url: 'https://gh.example.com', token_secret: 'T' }, 'owner');
    const gh = providers.get('gh') as NamedFake;
    const ws = db.repos.repos.list(p.id)[0]!;
    db.repos.repos.update(ws.id, { remote: (await gh.createRepo({ name: 'mover' })).cloneUrl });
    const lib = db.repos.repos.create({
      project_id: p.id,
      name: 'lib',
      role: 'reference',
      remote: (await gh.createRepo({ name: 'lib' })).cloneUrl,
    });
    const access = (r: { provider_access: boolean } | undefined) => r?.provider_access;

    const dry = await projects.moveGitProvider(p, 'gh', { dryRun: true });
    expect(dry.repos).toEqual([
      expect.objectContaining({ name: 'workspace', hosted: true, provider_access: true, remote_trusted: true }),
      expect.objectContaining({ name: 'lib', hosted: true, provider_access: false, remote_trusted: false }),
    ]);
    expect(dry.blocking).toEqual([]);
    const moved = await projects.moveGitProvider(p, 'gh', { actor: 'owner' });
    expect(access(db.repos.repos.get(ws.id))).toBe(true);
    expect(access(db.repos.repos.get(lib.id))).toBe(false);
    // Connecting again changes nothing for it, and says what does; once the owner set its remote it gets access.
    await expect(projects.moveGitProvider(moved.project, 'gh')).rejects.toThrow(
      /already; to connect lib, set the same remote again as the owner/,
    );
    // The dry run onto its own provider reports it all the same (VM-3021).
    const again = await projects.moveGitProvider(moved.project, 'gh', { dryRun: true });
    expect(again).toMatchObject({ dry_run: true, from: 'gh', to: 'gh', blocking: [], links_removed: 0 });
    expect(again.repos[1]).toMatchObject({ name: 'lib', hosted: true, provider_access: false, remote_trusted: false });
    db.repos.repos.update(lib.id, { remote_trusted: true });
    await projects.moveGitProvider(moved.project, 'gh');
    expect(access(db.repos.repos.get(lib.id))).toBe(true);
  });

  it('a move leaves repos on a host of their own there, links included; one on the new provider joins it (VM-3117)', async () => {
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    const p = await projects.create({ name: 'Mover', repos: [{ name: 'workspace', role: 'workspace' }] }, 'owner');
    for (const name of ['gh', 'other']) {
      providers.create({ name, kind: 'gitea', url: `https://${name}.example.com`, token_secret: 'T' }, 'owner');
    }
    const gh = providers.get('gh') as NamedFake;
    const ws = db.repos.repos.list(p.id)[0]!;
    db.repos.repos.update(ws.id, { remote: (await gh.createRepo({ name: 'mover' })).cloneUrl });
    const add = (name: string, host: string, remote: string) =>
      db.repos.repos.create({ project_id: p.id, name, host, remote, provider_access: true, remote_trusted: true });
    const port = add('port', 'other', 'https://other.example.com/me/port.git');
    const lib = add('lib', 'gh', (await gh.createRepo({ name: 'lib' })).cloneUrl);
    db.repos.gitLinks.create({
      project_id: p.id,
      repo_id: port.id,
      kind: 'issue',
      number: 1,
      url: 'https://other.example.com/me/port/issues/1',
      title: 'stays',
      task_ids: [],
    });
    const moved = await projects.moveGitProvider(p, 'gh', { actor: 'owner' });
    expect(moved.links_removed).toBe(0);
    expect(db.repos.repos.get(port.id)).toMatchObject({ host: 'other', provider_access: true });
    expect(db.repos.repos.get(lib.id)).toMatchObject({ host: null, provider_access: true });
    expect(db.repos.gitLinks.list({ project_id: p.id })).toHaveLength(1);
  });

  it('an imported project names a provider not here yet: held until it exists, move-git onto it connects (VM-1544)', async () => {
    setup();
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    const remote = 'https://gitea.example.com/vibem/shop.git';
    const p = await projects.create(
      { name: 'Shop', repos: [{ name: 'workspace', role: 'workspace', remote }] },
      'owner',
    );
    // What the import leaves (VM-1544): the archived provider's name, the repos linked by URL without its access.
    db.repos.projects.update(p.id, { git_provider: 'home-gitea' });
    const ws = db.repos.repos.list(p.id)[0]!;
    expect(ws.provider_access).toBe(false);
    db.repos.gitLinks.create({
      project_id: p.id,
      repo_id: ws.id,
      kind: 'issue',
      number: 7,
      url: 'https://gitea.example.com/vibem/shop/issues/7',
      title: 'imported',
      task_ids: [],
    });
    const needs = new ProjectSecretNeeds({ repos: db.repos, secrets: { get: () => 'x' }, gitProviders: providers });
    expect(needs.missing(db.repos.projects.get(p.id)!)).toEqual([
      { name: 'home-gitea', kind: 'git_provider', where: ['the project’s git provider'] },
    ]);

    providers.create(
      { name: 'home-gitea', kind: 'gitea', url: 'https://gitea.example.com', token_secret: 'T' },
      'owner',
    );
    const gitea = providers.get('home-gitea') as NamedFake;
    const hosted = await gitea.createRepo({ name: 'shop' });
    db.repos.repos.update(ws.id, { remote: hosted.cloneUrl });
    expect(needs.missing(db.repos.projects.get(p.id)!)).toEqual([]);
    const done = await projects.moveGitProvider(db.repos.projects.get(p.id)!, 'home-gitea');
    expect(done).toMatchObject({ from: 'home-gitea', to: 'home-gitea', blocking: [], links_removed: 0 });
    expect(db.repos.repos.get(ws.id)?.provider_access).toBe(true);
    // The same provider's issue link names the same issue: it stays.
    expect(db.repos.gitLinks.list({ project_id: p.id })).toHaveLength(1);
    // Nothing left to connect: on that provider already.
    await expect(projects.moveGitProvider(done.project, 'home-gitea')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a password or token in a provider URL is never shown; the masked URL sent back changes nothing (VM-3027)', () => {
    bus = new EventBus({ repos: db.repos, transaction: db.transaction });
    const seen: unknown[] = [];
    bus.subscribe((e) => seen.push(e));
    setup();
    const url = 'https://gitea.example.com/?token=madeup';
    const shown = 'https://gitea.example.com/?token=***';
    expect(providers.create({ name: 'q', kind: 'gitea', url, token_secret: 'T' }, 'owner').url).toBe(shown);
    expect(providers.list().find((p) => p.name === 'q')?.url).toBe(shown);
    providers.patch('q', { url: shown, owner: 'team' }, undefined, 'owner');
    expect(db.repos.integrations.byName('q')).toMatchObject({ url, settings: { owner: 'team' } });
    // From VIBEM_GITEA_URL, where nothing refuses a user part.
    db.repos.integrations.update(db.repos.integrations.byName('q')!.id, {
      url: 'https://bot:madeup@gitea.example.com',
    }); // secret-scan: allow (fake)
    expect(providers.list().find((p) => p.name === 'q')?.url).toBe('https://***@gitea.example.com');
    expect(seen.length).toBeGreaterThan(1);
    expect(JSON.stringify(seen)).not.toContain('madeup');
  });

  it('provider refs resolve against the project provider: gitea:… and <name>:… on an added Gitea (task VM-48)', async () => {
    setup();
    providers.create({ name: 'home-gitea', kind: 'gitea', url: 'http://gitea.lan:3000', token_secret: 'T' }, 'owner');
    const gitea = providers.get('home-gitea') as NamedFake;
    await gitea.createRepo({ name: 'app' });
    await gitea.createRepo({ name: 'lib' });
    await gitea.createRepo({ name: 'docs' });
    const projects = new ProjectService({ db, git: builtin, gitFor: providers });
    const p = await projects.create(
      {
        name: 'Refs',
        git_provider: 'home-gitea',
        repos: [
          { name: 'workspace', role: 'workspace', remote: 'gitea:vibem/app' },
          { name: 'lib', role: 'code', remote: 'home-gitea:VIBEM/lib' },
        ],
      },
      'owner',
    );
    const stored = () => new Map(db.repos.repos.list(p.id).map((r) => [r.name, r]));
    expect(stored().get('workspace')).toMatchObject({
      remote: 'http://git.fake/vibem/app.git',
      provider_access: true,
    });
    expect(stored().get('lib')?.remote).toBe('http://git.fake/vibem/lib.git');

    const repos = new RepoService({ db, git: builtin, gitFor: providers });
    const added = await repos.create(p, { name: 'docs', role: 'reference', remote: 'home-gitea:vibem/docs' }, 'owner');
    expect(added).toMatchObject({ remote: 'http://git.fake/vibem/docs.git', provider_access: true });
    const lib = stored().get('lib')!;
    await repos.update(p, lib, { remote: 'http://other.lan/x/lib.git' }, 'owner');
    expect((await repos.update(p, stored().get('lib')!, { remote: 'gitea:vibem/lib' }, 'owner')).remote).toBe(
      'http://git.fake/vibem/lib.git',
    );

    // Unresolvable refs are refused at save time with a clear 400 and nothing is saved.
    const refused = async (remote: string, message: RegExp) => {
      const err = await repos.create(p, { name: 'x', role: 'code', remote }, 'owner').then(
        () => null,
        (e: unknown) => e as { statusCode: number; message: string; details?: Record<string, unknown> },
      );
      expect(err, remote).toMatchObject({ statusCode: 400, details: { reason: 'provider_ref_unresolvable' } });
      expect(err!.message, remote).toMatch(message);
      expect(stored().has('x')).toBe(false);
    };
    await refused('gitea:vibem/missing', /home-gitea has no repo vibem\/missing/);
    await refused('gitea:someone/app', /has no repo someone\/app \(refs resolve to repos of the provider owner vibem/);
    await refused('builtin:vibem/app', /"builtin" is not this project's git provider \(home-gitea\)/);
    await refused('github:vibem/app', /"github" is not this project's git provider/);
    await expect(repos.update(p, stored().get('lib')!, { remote: 'gitea:vibem/nope' }, 'owner')).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(stored().get('lib')?.remote).toBe('http://git.fake/vibem/lib.git');
    await expect(
      projects.create(
        { name: 'Bad', git_provider: 'home-gitea', repos: [{ name: 'c', role: 'code', remote: 'gitea:vibem/nope' }] },
        'owner',
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(db.repos.projects.getBySlug('bad')).toBeUndefined();
    // A provider without repos resolves nothing.
    const none = await projects.create({ name: 'Plain', git_provider: 'none' }, 'owner');
    await expect(repos.create(none, { name: 'c', role: 'code', remote: 'none:vibem/app' }, 'owner')).rejects.toThrow(
      /git provider none hosts no repos/,
    );
  });
});

describe('git providers API (task 411)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let dir: string;
  const tok: Record<string, string> = {};
  beforeEach(async () => {
    db = memoryDb();
    dir = await mkdtemp(join(tmpdir(), 'vibem-gitprov-'));
    const tokens = new TokenService({ repos: db.repos });
    tok.owner = tokens.create({ scope: 'owner' }).secret;
    tok.ctl = tokens.create({ scope: 'controller:global' }).secret;
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, VIBEM_GIT_PROVIDER: 'builtin' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      extensions: registry,
    });
    await app.ready();
    // Named token secrets must exist in the vault (task VM-65).
    const secret = await app.inject({
      method: 'POST',
      url: '/api/v1/secrets',
      headers: { authorization: `Bearer ${tok.owner}` },
      payload: { name: 'GITEA_HOME_TOKEN', value: 'hand-made-token' },
    });
    expect(secret.statusCode, secret.body).toBe(201);
  });
  afterEach(async () => {
    await app.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = (method: string, url: string, who: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${tok[who]}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });

  it('owner adds a Gitea; the global controller picks the default, renames, tests and deletes, never URL or token (VM-346)', async () => {
    const list = (await api('GET', '/git/providers', 'ctl')).json().items as GitProviderEntry[];
    expect(list.map((p) => p.name)).toEqual(['builtin', 'none']);
    expect(list.find((p) => p.is_default)?.name).toBe('builtin');
    const body = { name: 'gitea-home', kind: 'gitea', url: 'http://gitea.lan:3000', token_secret: 'GITEA_HOME_TOKEN' };
    expect((await api('POST', '/git/providers', 'ctl', body)).statusCode).toBe(403);
    const added = await api('POST', '/git/providers', 'owner', body);
    expect(added.statusCode, added.body).toBe(201);
    const def = await api('POST', '/git/providers/gitea-home/default', 'ctl');
    expect(def.statusCode, def.body).toBe(200);
    expect(def.json()).toMatchObject({ name: 'gitea-home', is_default: true });
    // Where the admin token goes stays the owner's: no URL or secret changes, no secret deletion.
    for (const patch of [{ url: 'http://elsewhere.example.com' }, { token_secret: 'OTHER' }]) {
      expect((await api('PATCH', '/git/providers/gitea-home', 'ctl', patch)).statusCode).toBe(403);
    }
    const owned = await api('PATCH', '/git/providers/gitea-home', 'ctl', { owner: 'team' });
    expect(owned.statusCode, owned.body).toBe(200);
    expect(db.repos.events.list({}).find((e) => e.actor === 'controller:global')).toBeDefined();
    expect((await api('GET', '/git/provider', 'owner')).json().kind).toBe('gitea');
    // A controller creating a project cannot choose the provider.
    expect((await api('POST', '/projects', 'ctl', { name: 'X', git_provider: 'builtin' })).statusCode).toBe(403);
    // The owner can: the project records it.
    const p = await api('POST', '/projects', 'owner', { name: 'Shop', git_provider: 'builtin' });
    expect(p.statusCode, p.body).toBe(201);
    expect(p.json().git_provider).toBe('builtin');
    expect((await api('DELETE', '/git/providers/gitea-home', 'owner')).statusCode).toBe(409); // the default
    await api('POST', '/git/providers/builtin/default', 'owner');
    // The global controller's delete is destructive: the owner confirms it first (task 147); even then the handler
    // refuses `delete_secret` from a controller.
    const asked = await api('DELETE', '/git/providers/gitea-home', 'ctl');
    expect(asked.statusCode, asked.body).toBe(409);
    expect(asked.json().error.code).toBe('confirmation_required');
    expect((await api('DELETE', '/git/providers/gitea-home', 'owner')).statusCode).toBe(200);
    expect((await api('DELETE', '/git/providers/builtin', 'owner')).statusCode).toBe(409);
  });

  it('only http(s) URLs without credentials; a corrupt stored row is listed with an error; git_provider is not patchable (task 415)', async () => {
    const base = { kind: 'gitea', token_secret: 'GITEA_HOME_TOKEN' };
    for (const [name, url] of [
      ['p1', 'file:///etc/passwd'],
      ['p2', 'javascript:alert(1)'],
      ['p3', 'ftp://x.invalid'],
      ['p4', 'http://u:pw@gitea.lan:3000'],
    ] as const) {
      const res = await api('POST', '/git/providers', 'owner', { ...base, name, url });
      expect(res.statusCode, `${url}: ${res.body}`).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
      expect(db.repos.integrations.byName(name)).toBeUndefined();
    }
    expect(
      (await api('POST', '/git/providers', 'owner', { ...base, name: 'ok', url: 'https://g.lan' })).statusCode,
    ).toBe(201);
    expect((await api('PATCH', '/git/providers/ok', 'owner', { url: 'file:///x' })).statusCode).toBe(400);
    // A row stored before validation existed: listing still works and names the problem.
    const ok = db.repos.integrations.byName('ok')!;
    db.repos.integrations.update(ok.id, { name: 'bad', url: 'file:///etc/passwd' });
    db.repos.integrations.create({ ...ok, id: newId() });
    const list = await api('GET', '/git/providers', 'owner');
    expect(list.statusCode, list.body).toBe(200);
    const bad = (list.json().items as GitProviderEntry[]).find((p) => p.name === 'bad');
    expect(bad?.error).toMatch(/http/);
    expect((list.json().items as GitProviderEntry[]).find((p) => p.name === 'ok')?.error).toBeNull();
    const project = (await api('POST', '/projects', 'owner', { name: 'Keep' })).json() as { id: string };
    const patched = await api('PATCH', `/projects/${project.id}`, 'owner', { git_provider: 'ok' });
    expect(patched.statusCode).toBe(400);
    expect(patched.body).toContain('POST /projects/:id/git-provider');
    // The move is the owner's (VM-1355): a controller is refused, a dry run reports.
    expect((await api('POST', `/projects/${project.id}/git-provider`, 'ctl', { provider: 'ok' })).statusCode).toBe(403);
    // The new provider is asked which repos it hosts: one that cannot answer stops even a dry run.
    const dry = await api('POST', `/projects/${project.id}/git-provider`, 'owner', { provider: 'ok', dry_run: true });
    expect(dry.statusCode, dry.body).toBe(502);
    expect(dry.json().error.code).toBe('unavailable');
    expect(db.repos.projects.get(project.id)?.git_provider).toBe('builtin');
  });
});
