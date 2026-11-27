// project.purge on a node (task 452): labelled Docker resources and the project's directories, idempotent.
import { describe, expect, it } from 'vitest';
import { purgeProject, type PurgeDocker, type PurgeFs } from './purge.js';

const layout = {
  workspaces: '/d/workspaces',
  cache: '/d/cache',
  browserProfiles: '/d/browser-profiles',
  nix: '/d/nix',
};
const ID = '01M8FD2YBBFN4Y9QTKJAJ10JQJ';

function fakes(paths: string[], failVolume = false) {
  const existing = new Set(paths);
  const removed: string[] = [];
  const fs: PurgeFs = {
    exists: async (p) => existing.has(p),
    remove: async (p) => {
      existing.delete(p);
      removed.push(p);
    },
  };
  const gone: string[] = [];
  const docker: PurgeDocker = {
    containers: async (id) => (id === ID ? [{ id: 'c1' }, { id: 'c2' }] : []),
    removeContainer: async (id) => void gone.push(`container ${id}`),
    images: async () => [{ id: 'sha256:img' }],
    removeImage: async (id) => void gone.push(`image ${id}`),
    volumes: async () => [{ name: 'vibem-vol' }],
    removeVolume: async (name) => {
      if (failVolume) throw new Error('volume in use');
      gone.push(`volume ${name}`);
    },
  };
  return { fs, docker, removed, gone };
}

describe('project purge on a node (task 452)', () => {
  it('removes labelled containers, images, volumes and every project directory', async () => {
    const f = fakes([
      '/d/workspaces/shop',
      `/d/cache/${ID}`,
      `/d/browser-profiles/${ID}`,
      `/d/nix/var/vibem/profiles/project-${ID}`,
    ]);
    const r = await purgeProject(layout, f.fs, f.docker, { project_id: ID, slug: 'shop' });
    expect(f.gone).toEqual(['container c1', 'container c2', 'image sha256:img', 'volume vibem-vol']);
    expect(r).toMatchObject({ containers: 2, images: 1, volumes: 1, errors: [] });
    expect(f.removed).toEqual([
      '/d/workspaces/shop',
      `/d/cache/${ID}`,
      `/d/browser-profiles/${ID}`,
      `/d/nix/var/vibem/profiles/project-${ID}`,
    ]);
    // Idempotent: nothing left on the second pass.
    const again = await purgeProject(layout, f.fs, undefined, { project_id: ID, slug: 'shop' });
    expect(again.dirs).toEqual([]);
  });

  it('reports a failing step and goes on; refuses path-like ids and slugs', async () => {
    const f = fakes(['/d/workspaces/shop'], true);
    const r = await purgeProject(layout, f.fs, f.docker, { project_id: ID, slug: 'shop' });
    expect(r.errors).toEqual(['volume vibem-vol: volume in use']);
    expect(r.dirs).toEqual(['workspaces/shop']);
    await expect(purgeProject(layout, f.fs, f.docker, { project_id: ID, slug: '../etc' })).rejects.toThrow(/invalid/);
  });
});
