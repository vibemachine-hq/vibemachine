// Built-in repos stored with a loopback clone URL follow the master to its real base URL at start (VM-2906).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { BuiltinGitProvider } from './builtin.js';
import { moveLoopbackRemotes } from './builtin-remotes.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-builtin-remotes-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const provider = (baseUrl: string) => new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl });

it('moves only its own repos on a loopback host and its port, once it has a real base URL', async () => {
  const { repos, projects } = memoryDb().repos;
  const project = projects.create({ slug: 'shop', name: 'Shop' }).id;
  const old = provider('http://127.0.0.1:3100');
  await old.createRepo({ name: 'shop-workspace' });
  await old.createRepo({ name: 'shop-app' });
  const add = (name: string, remote: string, credential: string | null = null) =>
    repos.create({ project_id: project, name, remote, credential, provider_access: true });
  const own = add('workspace', old.cloneUrl('shop-workspace'));
  const byName = add('app', 'http://localhost:3100/git/shop-app.git');
  const kept = [
    add('gone', 'http://127.0.0.1:3100/git/shop-gone.git'),
    add('port', 'http://127.0.0.1:8080/git/shop-app.git'),
    add('other', 'http://192.0.2.7:3100/git/shop-app.git'),
    add('creds', 'http://127.0.0.1:3100/git/shop-app.git', 'GIT_TOKEN'),
    add('ssh', 'git@git.example.com:shop/app.git'),
  ];

  // Still loopback only: nothing to move to.
  expect(moveLoopbackRemotes(repos, old, 3100)).toEqual([]);

  const real = provider('http://192.0.2.10:3100');
  expect(moveLoopbackRemotes(repos, real, 3100).map((r) => r.name)).toEqual(['app', 'workspace']);
  expect(repos.get(own.id)).toMatchObject({
    remote: 'http://192.0.2.10:3100/git/shop-workspace.git',
    provider_access: true,
    remote_trusted: true,
  });
  expect(repos.get(byName.id)?.remote).toBe('http://192.0.2.10:3100/git/shop-app.git');
  for (const r of kept) expect(repos.get(r.id)?.remote).toBe(r.remote);
  expect(moveLoopbackRemotes(repos, real, 3100)).toEqual([]);
});
