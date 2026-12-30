// A repo on a git host of its own (VM-3117): its provider, never the project's credential for a host that is gone.
import { ExtensionRegistry, type GitProvider } from '@vibem/shared';
import { expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { FakeGitProvider } from './fake.js';
import { GitProviderService, repoGit } from './providers.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

it('resolves the host per repo, follows a rename and keeps the provider while a repo uses it', () => {
  const db = memoryDb();
  const registry = new ExtensionRegistry();
  const none = new NamedFake('none') as GitProvider;
  const builtin = new NamedFake('builtin') as GitProvider;
  registry.registerBuiltin('git', none);
  registry.registerBuiltin('git', builtin);
  const hosted = new NamedFake('github') as GitProvider;
  const service = new GitProviderService({
    repos: db.repos,
    registry,
    env: { gitProvider: 'builtin', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: 'T' },
    createHosted: () => hosted,
  });
  service.seed();
  db.repos.gitProviders.create({ name: 'personal', kind: 'github', url: 'https://github.com' });
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop', key_prefix: 'SH', git_provider: 'builtin' });
  const own = db.repos.repos.create({ project_id: project.id, name: 'app' });
  const other = db.repos.repos.create({ project_id: project.id, name: 'port', host: 'personal' });

  expect(repoGit(service, own)).toBe(builtin);
  expect(repoGit(service, other)).toBe(hosted);
  expect(service.forProject(project.id)).toBe(builtin);
  expect(() => service.delete('personal', 'owner')).toThrow(/personal hosts shop\/port/);

  service.patch('personal', { name: 'mine' }, undefined, 'owner');
  expect(db.repos.repos.get(other.id)?.host).toBe('mine');
  expect(repoGit(service, { project_id: project.id, host: 'gone' })).toBe(none);
  db.close();
});
