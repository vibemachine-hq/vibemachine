// VM-2456 (found by VM-2222): on a node that is not root one read-only folder (Go's module cache is dr-xr-xr-x) could not
// be deleted: the purge, the disk clean-up and the run end left it, and the reaping of sessions stopped at it.
// As root these tests cannot fail: root ignores the mode bits.
import { chmod, lstat, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { hostDiskFs, runDiskGc } from './disk.js';
import { hostPurgeFs, purgeProject } from './purge.js';
import { removeTree } from './remove-tree.js';
import { WorkspaceManager } from './workspace.js';

const PROJECT = '01M8A0000000000000000000P1';
let tmp: string;
beforeEach(async () => (tmp = await mkdtemp(join(tmpdir(), 'nrem-ro-'))));
afterEach(() => {
  execFileSync('chmod', ['-R', 'u+w', tmp]);
  execFileSync('rm', ['-rf', tmp]);
});

/** A module as `go mod download` leaves it: files 0444 in folders 0555 (`readOnly: false` = with -modcacherw). */
async function goModule(root: string, readOnly: boolean): Promise<void> {
  const dir = join(root, 'go', 'mod', 'example.com', 'lib@v1.0.0');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'lib.go'), 'x'.repeat(2 * 1024 * 1024));
  await chmod(join(dir, 'lib.go'), 0o444);
  if (readOnly) await chmod(dir, 0o555);
}

const noDocker = {
  containers: () => Promise.resolve([]),
  images: () => Promise.resolve([]),
  volumes: () => Promise.resolve([]),
  removeContainer: () => Promise.resolve(),
  removeImage: () => Promise.resolve(),
  removeVolume: () => Promise.resolve(),
};
const layout = () => ({ workspaces: join(tmp, 'workspaces'), cache: join(tmp, 'cache') });

const cases = [
  ['control: writable folders', false],
  ['the read-only folders of a Go module cache', true],
] as const;

it.each(cases)('deleting a project deletes its package cache: %s', async (_name, readOnly) => {
  await goModule(join(tmp, 'cache', PROJECT), readOnly);
  const paths = { ...layout(), browserProfiles: join(tmp, 'bp'), files: join(tmp, 'files'), nix: join(tmp, 'nix') };
  const r = await purgeProject(paths, hostPurgeFs(), noDocker, { project_id: PROJECT, slug: 'alpha' });
  expect({ errors: r.errors, left: await readdir(join(tmp, 'cache')) }).toEqual({ errors: [], left: [] });
});

it.each(cases)('the disk cleanup frees the cache of an inactive project: %s', async (_name, readOnly) => {
  await mkdir(join(tmp, 'workspaces'));
  await goModule(join(tmp, 'cache', PROJECT), readOnly);
  const r = await runDiskGc(layout(), hostDiskFs(), noDocker, { target_mb: 0, projects: [], active_runs: [] });
  expect(r.items.map((i) => i.error ?? 'freed')).toEqual(['freed']);
  expect(await readdir(join(tmp, 'cache'))).toEqual([]);
});

it.each(cases)('the folders of ended sessions go at the node start: %s', async (_name, readOnly) => {
  const sessions = join(tmp, 'workspaces', 'alpha', 'sessions');
  for (const id of ['s1', 's2', 's3']) await mkdir(join(sessions, id, 'ws'), { recursive: true });
  await goModule(join(sessions, 's1', 'ws'), readOnly);
  const wm = new WorkspaceManager(join(tmp, 'workspaces'));
  expect((await wm.reapSessions(new Set())).sort()).toEqual(['s1', 's2', 's3']);
  expect(await readdir(sessions)).toEqual([]);
});

it('a session folder that cannot be removed is named and does not keep the others', async () => {
  const sessions = join(tmp, 'workspaces', 'alpha', 'sessions');
  for (const id of ['s1', 's2', 's3']) await mkdir(join(sessions, id, 'ws'), { recursive: true });
  // `sessions` of another project is itself read-only: its entries cannot go.
  const blocked = join(tmp, 'workspaces', 'aaa', 'sessions');
  await mkdir(join(blocked, 'b1'), { recursive: true });
  await chmod(blocked, 0o555);
  const failed: string[] = [];
  const removed = await new WorkspaceManager(join(tmp, 'workspaces')).reapSessions(new Set(), (id, err) =>
    failed.push(`${id} ${(err as NodeJS.ErrnoException).code}`),
  );
  expect(removed.sort()).toEqual(['s1', 's2', 's3']);
  expect(failed).toEqual(['b1 EACCES']);
});

it('removeTree changes nothing behind a link and is quiet about a missing path', async () => {
  const outside = join(tmp, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'keep'), 'x');
  await chmod(outside, 0o555);
  const tree = join(tmp, 'tree');
  await goModule(tree, true);
  await chmod(join(tree, 'go'), 0o755);
  await symlink(outside, join(tree, 'go', 'link'));
  await removeTree(tree);
  await expect(lstat(tree)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(outside)).toEqual(['keep']);
  expect((await lstat(outside)).mode & 0o777).toBe(0o555);
  await removeTree(tree);
});
