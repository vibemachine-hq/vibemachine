// project.purge on a node (task 452): labelled Docker resources and the project's directories, idempotent.
import { describe, expect, it } from 'vitest';
import { enginePurgeDocker, purgeProject, type PurgeContainer, type PurgeDocker, type PurgeFs } from './purge.js';

const layout = {
  workspaces: '/d/workspaces',
  cache: '/d/cache',
  browserProfiles: '/d/browser-profiles',
  files: '/d/files',
  nix: '/d/nix',
};
const ID = '01M8FD2YBBFN4Y9QTKJAJ10JQJ';

const own = (id: string): PurgeContainer => ({
  id,
  name: id,
  project: ID,
  managed: true,
  image: 'sha256:img',
  volumes: ['vibem-vol'],
});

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
    containers: async () => [own('c1'), own('c2'), { ...own('other'), project: 'P2' }],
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
      `/d/files/${ID}`,
      `/d/nix/var/vibem/profiles/project-${ID}`,
    ]);
    const r = await purgeProject(layout, f.fs, f.docker, { project_id: ID, slug: 'shop' });
    expect(f.gone).toEqual(['container c1', 'container c2', 'image sha256:img', 'volume vibem-vol']);
    expect(r).toMatchObject({ containers: 2, images: 1, volumes: 1, errors: [] });
    expect(f.removed).toEqual([
      '/d/workspaces/shop',
      `/d/cache/${ID}`,
      `/d/browser-profiles/${ID}`,
      `/d/files/${ID}`,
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

  it('keeps a container the owner made from a project image, with its image and volume (VM-3089)', async () => {
    const image = { 'vibem.managed': 'true', 'vibem.kind': 'image_build', 'vibem.project': ID };
    const calls: string[] = [];
    const json = async (method: string, path: string): Promise<unknown> => {
      if (method === 'DELETE') return void calls.push(path);
      if (path.startsWith('/containers/json'))
        return [
          { Id: 'run', Names: ['/vibem-run'], ImageID: 'sha256:used', Labels: { ...image, 'vibem.kind': 'run' } },
          {
            Id: 'mine',
            Names: ['/mine'],
            ImageID: 'sha256:used',
            Labels: image,
            Mounts: [{ Type: 'volume', Name: 'used' }, { Type: 'bind' }],
          },
          { Id: 'plain', Names: ['/plain'], ImageID: 'sha256:x', Labels: null },
        ];
      if (path.startsWith('/images/json')) return [{ Id: 'sha256:used' }, { Id: 'sha256:free' }];
      if (path.startsWith('/images/')) return { Config: { Labels: image } };
      return { Volumes: [{ Name: 'used' }, { Name: 'free' }] };
    };
    const docker = enginePurgeDocker({ json: json as never });
    const r = await purgeProject(layout, fakes([]).fs, docker, { project_id: ID, slug: 'shop' });
    expect(calls).toEqual([
      '/containers/run?force=true&v=true',
      '/images/sha256%3Afree?force=true',
      '/volumes/free?force=true',
    ]);
    expect(r).toMatchObject({ containers: 1, images: 1, volumes: 1, errors: [] });
    expect(r.kept).toEqual([
      'container mine (not started by VibeMachine)',
      'image sha256:used (used by container mine)',
      'volume used (used by container mine)',
    ]);
  });
});
