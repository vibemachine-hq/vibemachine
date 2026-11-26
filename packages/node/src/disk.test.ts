import { describe, expect, it } from 'vitest';
import { measureDisk, runDiskGc, type DiskContainer, type DiskDocker, type DiskFs, type DiskImage } from './disk.js';

const MB = 1024 * 1024;
const layout = { cache: '/d/cache', workspaces: '/d/workspaces' };

/** A fake tree: path → bytes of that directory itself; `du` sums the subtree. */
function fakeFs(tree: Record<string, number>): DiskFs & { removed: string[] } {
  const removed: string[] = [];
  const within = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
  return {
    removed,
    du: (path) => Promise.resolve(Object.entries(tree).reduce((s, [p, b]) => (within(p, path) ? s + b * MB : s), 0)),
    list: (path) =>
      Promise.resolve([
        ...new Set(
          Object.keys(tree)
            .filter((p) => p.startsWith(`${path}/`))
            .map((p) => p.slice(path.length + 1).split('/')[0]!),
        ),
      ]),
    remove: (path) => {
      removed.push(path);
      for (const p of Object.keys(tree)) if (within(p, path)) delete tree[p];
      return Promise.resolve();
    },
  };
}

function fakeDocker(images: DiskImage[], containers: DiskContainer[] = []): DiskDocker & { removed: string[] } {
  const removed: string[] = [];
  return {
    removed,
    images: () => Promise.resolve(images.filter((i) => !removed.includes(i.id))),
    containers: () => Promise.resolve(containers),
    removeImage: (id) => {
      if (containers.some((c) => c.image_id === id)) return Promise.reject(new Error('image is in use'));
      removed.push(id);
      return Promise.resolve();
    },
  };
}

const img = (id: string, project: string | null, tags: string[], mb: number, created: number): DiskImage => ({
  id,
  tags,
  size: mb * MB,
  created,
  labels: project ? { 'vibem.project': project } : {},
});

describe('disk accounting (task 132)', () => {
  it('measures images, caches, workspaces and per-run usage (session dir + writable layer)', async () => {
    const fs = fakeFs({
      '/d/cache/P1/npm': 100,
      '/d/cache/shared': 10,
      '/d/workspaces/shop/mirrors/app.git': 50,
      '/d/workspaces/shop/sessions/R1/ws': 30,
      '/d/workspaces/blog/sessions/R2/ws': 5,
    });
    const docker = fakeDocker(
      [
        img('sha256:a', 'P1', ['vibem-project-shop:k1'], 400, 1),
        img('sha256:base', null, ['vibemachine-run:latest'], 900, 1),
        img('sha256:other', null, ['postgres:16'], 300, 1),
      ],
      [{ id: 'c1', image_id: 'sha256:a', labels: { 'vibem.run': 'R1' }, size_rw: 20 * MB }],
    );
    const r = await measureDisk(layout, fs, docker, () => new Date('2026-11-25T10:00:00Z'));
    expect(r).toEqual({
      measured_at: '2026-11-25T10:00:00.000Z',
      images_mb: 1300,
      caches_mb: 110,
      workspaces_mb: 85,
      total_mb: 1300 + 110 + 85 + 20,
      runs: { R1: 50, R2: 5 },
    });
  });

  it('GC frees in SPEC order and stops at the target, keeping used and newest images and active sessions', async () => {
    const fs = fakeFs({
      '/d/cache/P1/npm': 100, // active project
      '/d/cache/P2/npm': 200, // inactive
      '/d/cache/P9/npm': 50, // unknown project
      '/d/cache/shared': 10,
      '/d/workspaces/shop/sessions/R1/ws': 30, // active
      '/d/workspaces/old/sessions/R7/ws': 300, // archived
      '/d/workspaces/gone/mirrors/x.git': 70, // unknown → archived, but holds an active session
      '/d/workspaces/gone/sessions/R8/ws': 1,
    });
    const images = [
      img('sha256:dang', 'P1', [], 40, 1),
      img('sha256:old1', 'P1', ['vibem-project-shop:k1'], 400, 2),
      img('sha256:new1', 'P1', ['vibem-project-shop:k2'], 400, 3),
      img('sha256:used', 'P2', ['vibem-project-tools:k0'], 300, 1),
      img('sha256:new2', 'P2', ['vibem-project-tools:k1'], 300, 4),
      img('sha256:pg', null, ['postgres:16'], 300, 1),
    ];
    const docker = fakeDocker(images, [{ id: 'c', image_id: 'sha256:used', labels: {}, size_rw: 0 }]);
    const projects = [
      { id: 'P1', slug: 'shop', state: 'active' as const },
      { id: 'P2', slug: 'tools', state: 'inactive' as const },
      { id: 'P3', slug: 'old', state: 'archived' as const },
    ];
    // Before: images 40+400+400+300+300 = 1440, caches 360, workspaces 401 → 2201.
    const plan = await runDiskGc(layout, fs, docker, {
      target_mb: 1520,
      projects,
      active_runs: ['R1', 'R8'],
      dry_run: true,
    });
    expect(plan.before_mb).toBe(2201);
    expect(plan.items.map((i) => [i.step, i.label])).toEqual([
      ['dangling_image', 'dang'],
      ['old_run_image', 'vibem-project-shop:k1'],
      ['inactive_cache', 'tools'],
      ['inactive_cache', 'P9'],
    ]);
    expect(plan).toMatchObject({ dry_run: true, after_mb: 1511, over_target: false });
    expect(docker.removed).toEqual([]);
    expect(fs.removed).toEqual([]);

    const done = await runDiskGc(layout, fs, docker, { target_mb: 1200, projects, active_runs: ['R1', 'R8'] });
    expect(done.items.map((i) => i.step)).toEqual([
      'dangling_image',
      'old_run_image',
      'inactive_cache',
      'inactive_cache',
      'archived_workspace',
    ]);
    expect(docker.removed).toEqual(['sha256:dang', 'sha256:old1']);
    expect(fs.removed).toEqual(['/d/cache/P2', '/d/cache/P9', '/d/workspaces/old']);
    expect(done).toMatchObject({ after_mb: 1211, over_target: true });
    // Nothing is removed below the target.
    const idle = await runDiskGc(layout, fs, docker, { target_mb: 5000, projects, active_runs: [] });
    expect(idle).toMatchObject({ items: [], over_target: false, before_mb: 1211, after_mb: 1211 });
  });

  it('the Nix store counts toward the total; its unreferenced paths are collected first (task 297)', async () => {
    const tree = { '/d/nix/store/a': 500, '/d/cache/P9/x': 100 };
    const fs = fakeFs(tree);
    const docker = fakeDocker([img('sha256:d', 'P1', [], 100, 1)]);
    const nixLayout = {
      ...layout,
      nix: '/d/nix',
      nixGc: async () => {
        tree['/d/nix/store/a'] = 200;
        return { freed_mb: 300 };
      },
    };
    expect(await measureDisk(nixLayout, fs, docker)).toMatchObject({ nix_mb: 500, total_mb: 700 });
    // A dry run cannot know what Nix would free: not listed.
    const plan = await runDiskGc(nixLayout, fs, docker, {
      target_mb: 450,
      projects: [],
      active_runs: [],
      dry_run: true,
    });
    expect(plan.items.map((i) => i.step)).not.toContain('nix_store');
    const r = await runDiskGc(nixLayout, fs, docker, { target_mb: 450, projects: [], active_runs: [] });
    expect(r.items).toEqual([
      { step: 'nix_store', target: '/d/nix', label: 'unreferenced Nix store paths', freed_mb: 300 },
    ]);
    expect(r).toMatchObject({ before_mb: 700, after_mb: 400, over_target: false });
    expect(docker.removed).toEqual([]);
  });

  it('records a failed removal without counting it as freed', async () => {
    const fs = fakeFs({});
    const docker = fakeDocker([img('sha256:d', 'P1', [], 100, 1)]);
    docker.removeImage = () => Promise.reject(new Error('conflict: in use'));
    const r = await runDiskGc(layout, fs, docker, { target_mb: 10, projects: [], active_runs: [] });
    expect(r.items).toEqual([
      { step: 'dangling_image', target: 'sha256:d', label: 'd', freed_mb: 0, error: 'conflict: in use' },
    ]);
    expect(r.over_target).toBe(true);
  });
});
