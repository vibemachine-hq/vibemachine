// VM-2222 (core bug hunt 2026-12-22): the node's disk cleanup deletes the package cache a running session has mounted.
// NodeDiskMonitor.gcInput() calls every project that is not `active` inactive, also a paused one whose runs go on, and
// runDiskGc() removes the caches of inactive projects without looking at `active_runs`. Expected: "caches of inactive
// projects (no run in the master's activity window, archived or unknown projects)" (disk.ts); nothing a live run uses is
// removed ("Images used by a container and workspaces with an active session are never removed").
import { afterEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { NodeDiskMonitor } from '../../../../packages/master/src/nodes/disk.js';
import { runDiskGc, type DiskDocker, type DiskFs } from '../../../../packages/node/src/disk.js';

const dbs: ReturnType<typeof memoryDb>[] = [];
afterEach(() => dbs.splice(0).forEach((d) => d.close()));

async function cleanup(projectStatus: 'active' | 'paused', runAgeDays = 0) {
  const mdb = memoryDb();
  dbs.push(mdb);
  const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const run = mdb.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    node_id: node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as { id: string; created_at: string };
  mdb.repos.projects.update(shop.id, { status: projectStatus });
  const monitor = new NodeDiskMonitor({
    repos: mdb.repos,
    now: () => Date.parse(run.created_at) + runAgeDays * 86_400_000 + 1000,
    gc: () => Promise.reject(new Error('not used')),
  });
  const removed: string[] = [];
  const dirs: Record<string, string[]> = {
    '/d/cache': [shop.id],
    '/d/workspaces': ['shop'],
    '/d/workspaces/shop/sessions': [run.id],
  };
  const fs: DiskFs = {
    du: () => Promise.resolve(1024 * 1024 * 1000),
    list: (path) => Promise.resolve(dirs[path] ?? []),
    remove: (path) => {
      removed.push(path);
      return Promise.resolve();
    },
  };
  const docker: DiskDocker = {
    images: () => Promise.resolve([]),
    containers: () => Promise.resolve([]),
    removeImage: () => Promise.resolve(),
  };
  await runDiskGc({ cache: '/d/cache', workspaces: '/d/workspaces' }, fs, docker, monitor.gcInput(node.id, 0, false));
  return removed.map((p) => p.replace(shop.id, '<project>'));
}

it('control: an active project with a run keeps its cache', async () => {
  expect(await cleanup('active')).toEqual([]);
});

it('a paused project keeps the cache its running run works with', async () => {
  expect(await cleanup('paused')).toEqual([]);
});

it('so does a project whose only session, a controller, was started 8 days ago and is at work', async () => {
  expect(await cleanup('active', 8)).toEqual([]);
});
