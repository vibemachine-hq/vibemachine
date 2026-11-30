// The global controller's internal project lives on the master's own git (task VM-178): a broken default provider
// (e.g. an added Gitea that is down or mints no run tokens) never takes the global controller down.
import { ExtensionRegistry, NoGitProvider } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { FakeGitProvider, GitProviderError } from '../git/index.js';
import { GitProviderService } from '../git/providers.js';
import { ProjectService } from '../projects/service.js';
import { GlobalController } from './global-controller.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

describe('GlobalController internal project git (task VM-178)', () => {
  let db: MasterDatabase;
  let builtin: NamedFake;
  let home: NamedFake;
  let providers: GitProviderService;
  let projects: ProjectService;
  let logged: string[];

  const setup = (withBuiltin = true) => {
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NoGitProvider());
    if (withBuiltin) registry.registerBuiltin('git', builtin);
    providers = new GitProviderService({
      repos: db.repos,
      registry,
      env: { gitProvider: 'none', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: 'T' },
      createGitea: () => home,
    });
    providers.seed();
    providers.create(
      { name: 'home-gitea', kind: 'gitea', url: 'http://gitea.example.com', token_secret: 'T' },
      'owner',
    );
    providers.setDefault('home-gitea', 'owner');
    projects = new ProjectService({ db, git: new NoGitProvider(), gitFor: providers });
    return new GlobalController({
      repos: db.repos,
      projects,
      runs: {} as never,
      // As app.ts wires it.
      gitProvider: (current) =>
        current === 'builtin' || current === 'none'
          ? current
          : providers.defaultName() !== 'none' && providers.get('builtin')
            ? 'builtin'
            : 'none',
      log: (msg) => logged.push(msg),
    });
  };

  beforeEach(() => {
    db = memoryDb();
    builtin = new NamedFake('builtin');
    home = new NamedFake('gitea');
    logged = [];
  });
  afterEach(() => db.close());

  it('is created on the built-in git even when the default provider is down', async () => {
    const gc = setup();
    home.failWith = new GitProviderError('unavailable', 'connection refused');
    const p = await gc.ensure();
    expect(p).toMatchObject({ internal: true, git_provider: 'builtin' });
    const ws = db.repos.repos.list(p.id).find((r) => r.role === 'workspace')!;
    expect(ws).toMatchObject({ provider_access: true, credential: null });
    expect(ws.remote).toBe(builtin.repos.get(`${p.slug}-workspace`)!.cloneUrl);
    expect(home.calls).toEqual([]);
    // An owner project still gets the default.
    home.failWith = undefined;
    expect((await projects.create({ name: 'Owner thing' }, 'owner')).git_provider).toBe('home-gitea');
  });

  it('without a built-in git it has no provider and no repos', async () => {
    const gc = setup(false);
    const p = await gc.ensure();
    expect(p.git_provider).toBe('none');
    expect(db.repos.repos.list(p.id)).toEqual([]);
  });

  it('an internal project from before on the default provider moves once; its old repos leave the project', async () => {
    const gc = setup();
    // As on prod: created when home-gitea was the default, with the credential workaround on its workspace.
    const old = await projects.create({ name: 'Global controller' }, 'system', { internal: true });
    expect(old.git_provider).toBe('home-gitea');
    const oldWs = db.repos.repos.list(old.id).find((r) => r.role === 'workspace')!;
    db.repos.repos.update(oldWs.id, { credential: 'GITEA_ADMIN_TOKEN' });
    db.repos.repos.create({
      project_id: old.id,
      name: 'notes',
      role: 'code',
      remote: 'http://gitea.example.com/agent/notes.git',
      provider_access: true,
    });
    home.failWith = new GitProviderError('unavailable', 'connection refused');

    const moved = await gc.ensure();
    expect(moved).toMatchObject({ id: old.id, git_provider: 'builtin' });
    const rows = db.repos.repos.list(old.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: oldWs.id,
      role: 'workspace',
      remote: builtin.repos.get(`${old.slug}-workspace`)!.cloneUrl,
      provider_access: true,
      credential: null,
    });
    // Seeded like a new project's workspace.
    expect(builtin.calls.some((c) => c.startsWith('seedFiles'))).toBe(true);
    // The old repos stay on the old provider (nothing deleted there).
    expect(home.calls.filter((c) => c.startsWith('deleteRepo'))).toEqual([]);
    // Once.
    const calls = builtin.calls.length;
    expect((await gc.ensure()).git_provider).toBe('builtin');
    expect(builtin.calls).toHaveLength(calls);
    // A later default change does not move it again.
    providers.setDefault('none', 'owner');
    expect((await gc.ensure()).git_provider).toBe('builtin');
  });

  it('with no git provider configured (default none) it needs none either', async () => {
    const gc = setup();
    providers.setDefault('none', 'owner');
    const p = await gc.ensure();
    expect(p.git_provider).toBe('none');
    expect(db.repos.repos.list(p.id)).toEqual([]);
  });

  it('a failed move keeps the project as it was and logs why', async () => {
    const gc = setup();
    const old = await projects.create({ name: 'Global controller' }, 'system', { internal: true });
    builtin.failWith = new GitProviderError('unavailable', 'disk full');
    const p = await gc.ensure();
    expect(p).toMatchObject({ id: old.id, git_provider: 'home-gitea' });
    expect(logged.join('\n')).toMatch(/builtin git provider failed: .*disk full/);
    builtin.failWith = undefined;
    expect((await gc.ensure()).git_provider).toBe('builtin');
  });
});
