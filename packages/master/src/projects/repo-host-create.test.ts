// A repo created on a git host of its choice (VM-3117): exact name, private unless asked, nothing kept on a refusal.
import type { GitProvider } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { FakeGitProvider } from '../git/index.js';
import type { ProjectGit } from '../git/providers.js';
import { RepoService } from './repos.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

function setup() {
  const own = new FakeGitProvider();
  const personal = new FakeGitProvider();
  const byName: Record<string, GitProvider> = { home: own, personal };
  const gitFor: ProjectGit = {
    forProject: () => own,
    forRepo: (r) => (r.host ? byName[r.host]! : own),
    nameFor: () => 'home',
    forNewProject: () => ({ name: 'home', git: own }),
  };
  const repos = new RepoService({
    db,
    git: own,
    gitFor,
    host: (name) => Promise.resolve({ name, git: byName[name]! }),
  });
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop', key_prefix: 'SH', git_provider: 'home' });
  return { own, personal, repos, project };
}

it('creates it on the chosen host, private, and keeps the other repos on the project host', async () => {
  const t = setup();
  const app = await t.repos.create(t.project, { name: 'app' }, 'owner');
  const port = await t.repos.create(t.project, { name: 'port', host: 'personal', remote_name: 'my-port' }, 'owner');
  expect(app.host).toBeNull();
  expect(port).toMatchObject({ host: 'personal', provider_access: true });
  expect([...t.own.repos.keys()]).toEqual(['shop-app']);
  expect(t.personal.repos.get('my-port')).toMatchObject({ private: true });
  // The project's own host by name is no host of its own.
  expect((await t.repos.create(t.project, { name: 'lib', host: 'home' }, 'owner')).host).toBeNull();
  await t.repos.create(t.project, { name: 'site', host: 'personal', visibility: 'public' }, 'owner');
  expect(t.personal.repos.get('shop-site')).toMatchObject({ private: false });
});

it('a taken name is a 409 that changes nothing; remote_name does not go with a remote', async () => {
  const t = setup();
  await t.personal.createRepo({ name: 'taken' });
  await expect(
    t.repos.create(t.project, { name: 'x', host: 'personal', remote_name: 'taken' }, 'owner'),
  ).rejects.toMatchObject({ statusCode: 409, details: { field: 'remote_name' } });
  expect(db.repos.repos.getByName(t.project.id, 'x')).toBeUndefined();
  expect([...t.personal.repos.keys()]).toEqual(['taken']);
  await expect(
    t.repos.create(t.project, { name: 'x', remote: 'https://git.example.com/a/b.git', remote_name: 'b' }, 'owner'),
  ).rejects.toMatchObject({ statusCode: 400 });
});

it('warns with the cause and the fix when the clone URL of the host does not answer (VM-3176)', async () => {
  const t = setup();
  const asked: string[] = [];
  const probing = (error: string | null) =>
    new RepoService({
      db,
      git: t.own,
      host: (name) => Promise.resolve({ name, git: t.personal }),
      probe: (url) => (asked.push(url), Promise.resolve({ error })),
    });
  Object.assign(t.personal, { name: 'gitea' });
  const down = await probing('its host name could not be resolved').create(
    t.project,
    { name: 'port', host: 'personal' },
    'owner',
  );
  expect(asked).toEqual(['http://git.fake/']);
  expect(down.warnings).toMatchObject([{ code: 'clone_host_unreachable' }]);
  expect(down.warnings![0]!.message).toMatch(
    /http:\/\/git\.fake .*could not be resolved.*ROOT_URL.*vibem repo set port/,
  );
  // The repo stays: fixing the server and its clone URL is enough.
  expect(db.repos.repos.getByName(t.project.id, 'port')).toMatchObject({ host: 'personal' });
  const up = await probing(null).create(t.project, { name: 'site', host: 'personal' }, 'owner');
  expect(up.warnings).toBeUndefined();
});
