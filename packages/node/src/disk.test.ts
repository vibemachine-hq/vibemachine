import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  engineDiskDocker,
  hostDiskFs,
  measureDisk,
  runDiskGc,
  type DiskContainer,
  type DiskDocker,
  type DiskFs,
  type DiskImage,
} from './disk.js';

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
    removeImage: ({ id }) => {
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
      '/d/workspaces/shop/browse/app.git': 50,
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
      '/d/workspaces/gone/browse/x.git': 70, // unknown → archived, but holds an active session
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

  it('keeps the cache of a project with a live session, whatever its state (VM-2421)', async () => {
    const fs = fakeFs({
      '/d/cache/P1/npm': 100,
      '/d/cache/P2/npm': 100,
      '/d/workspaces/shop/sessions/R1/ws': 1,
      '/d/workspaces/tools/sessions/R2/ws': 1,
    });
    const projects = [
      { id: 'P1', slug: 'shop', state: 'inactive' as const },
      { id: 'P2', slug: 'tools', state: 'inactive' as const },
    ];
    await runDiskGc(layout, fs, fakeDocker([]), { target_mb: 0, projects, active_runs: ['R1'] });
    expect(fs.removed).toEqual(['/d/cache/P2']);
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

describe('an unknown size is not 0 MB (VM-2433)', () => {
  let dir: string;
  const PATH = process.env.PATH;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-disk-'));
    for (const d of ['bin', 'cache', 'workspaces']) mkdirSync(join(dir, d));
  });
  afterEach(() => {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  });
  /** Replaces `du` by a script. */
  const du = (script: string) => {
    writeFileSync(join(dir, 'bin', 'du'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, 'bin', 'du'), 0o755);
    process.env.PATH = `${join(dir, 'bin')}:${PATH}`;
  };
  const total = `printf '52428800\\t%s\\n' "$2"`;
  const measure = (timeoutMs?: number, docker: DiskDocker = fakeDocker([])) =>
    measureDisk({ cache: join(dir, 'cache'), workspaces: join(dir, 'workspaces') }, hostDiskFs(timeoutMs), docker);

  it('a du that finishes counts, also one that could not read some entries (exit 1)', async () => {
    du(total);
    expect((await measure()).total_mb).toBe(102_400);
    // Millions of unreadable entries: its complaints do not end it.
    du(`head -c 3000000 /dev/zero >&2; ${total}; exit 1`);
    expect((await measure()).total_mb).toBe(102_400);
  });

  it('a du killed at its limit or without a total is no measurement', async () => {
    du(`exec sleep 30`);
    await expect(measure(100)).rejects.toThrow(/measuring .* took longer than/);
    du('exit 1');
    await expect(measure()).rejects.toThrow(/cannot measure .*: du printed no total/);
    process.env.PATH = join(dir, 'none');
    await expect(measure()).rejects.toThrow(/cannot measure .*ENOENT/);
  });

  it('a missing path is 0 with the real du', async () => {
    const fs = hostDiskFs();
    expect(await fs.du(join(dir, 'none'))).toBe(0);
    writeFileSync(join(dir, 'cache', 'f'), Buffer.alloc(MB, 1));
    expect(await fs.du(join(dir, 'cache'))).toBeGreaterThanOrEqual(MB);
  });

  it('no Docker means no images; a Docker that does not answer is no measurement', async () => {
    const failing = (err: Error): DiskDocker => ({
      images: () => Promise.reject(err),
      containers: () => Promise.reject(err),
      removeImage: () => Promise.resolve(),
    });
    const none = failing(Object.assign(new Error('connect ENOENT /var/run/docker.sock'), { code: 'ENOENT' }));
    expect((await measure(undefined, none)).images_mb).toBe(0);
    await expect(measure(undefined, failing(new Error('docker GET /images/json timed out')))).rejects.toThrow(
      /timed out/,
    );
    // A node without Docker can still free its caches.
    const fs = fakeFs({ '/d/cache/P9/npm': 50 });
    await runDiskGc(layout, fs, none, { target_mb: 0, projects: [], active_runs: [] });
    expect(fs.removed).toEqual(['/d/cache/P9']);
  });

  it('a GC reports what it removed when the disk cannot be measured afterwards', async () => {
    const fs = fakeFs({ '/d/cache/P9/npm': 50 });
    const real = fs.du;
    fs.du = (p) => (fs.removed.length ? Promise.reject(new Error('too slow')) : real(p));
    const r = await runDiskGc(layout, fs, fakeDocker([]), { target_mb: 0, projects: [], active_runs: [] });
    expect(r).toMatchObject({ before_mb: 50, after_mb: 0, items: [{ step: 'inactive_cache', freed_mb: 50 }] });
  });
});

describe("VibeMachine's own published images (VM-2483)", () => {
  const GHCR = 'ghcr.io/vibemachine-hq';
  type Api = { id: string; RepoTags?: string[]; RepoDigests?: string[]; Labels?: Record<string, string> };
  const title = (t: string) => ({ 'org.opencontainers.image.title': t, 'org.opencontainers.image.version': 'x' });
  const run = (version: string, over: Partial<Api> = {}): Api => ({
    id: `sha256:${version}`,
    RepoTags: [`${GHCR}/vibemachine-run:${version}`],
    ...over,
  });
  /** An image pulled by its digest (or one whose tag moved on): no tag. */
  const pinned = (version: string, name = 'vibemachine-run'): Api =>
    run(version, { RepoTags: [], RepoDigests: [`${GHCR}/${name}@sha256:${version}`], Labels: title(name) });

  /** Docker's own answers for `images` (3000 MB each, oldest first), its rules for DELETE; records what is removed. */
  function docker(images: Api[], usedIds: string[] = []) {
    const removed: string[] = [];
    const left = images.map((i) => ({ RepoTags: [], RepoDigests: [], ...i }));
    const fail = (status: number, message: string) => Promise.reject(Object.assign(new Error(message), { status }));
    const repo = (ref: string) => ref.replace(/@.*$/, '').replace(/:[^/:]*$/, '');
    const json = (method: string, path: string) => {
      if (method === 'DELETE') {
        const ref = decodeURIComponent(path.split(/[/?]/)[2]!);
        const i = left.find((x) => x.id === ref || x.RepoTags.includes(ref) || x.RepoDigests.includes(ref));
        if (!i) return fail(404, `No such image: ${ref}`);
        if (i.id === ref) {
          const repos = new Set([...i.RepoTags, ...i.RepoDigests].map(repo));
          if (i.RepoTags.length > 1 || repos.size > 1) return fail(409, 'image is referenced in multiple repositories');
          i.RepoTags = i.RepoDigests = [];
        } else {
          i.RepoTags = i.RepoTags.filter((t) => t !== ref);
          i.RepoDigests = i.RepoDigests.filter((d) => d !== ref);
          if (!i.RepoTags.length && i.RepoDigests.every((d) => repo(d) === repo(ref))) i.RepoDigests = [];
        }
        if (!i.RepoTags.length && !i.RepoDigests.length) {
          left.splice(left.indexOf(i), 1);
          removed.push(i.id);
        }
        return Promise.resolve();
      }
      if (path.startsWith('/containers'))
        return Promise.resolve(usedIds.map((id, n) => ({ Id: `c${n}`, ImageID: id })));
      return Promise.resolve(
        left.map((i) => ({
          Id: i.id,
          RepoTags: i.RepoTags,
          RepoDigests: i.RepoDigests,
          Size: 3000 * MB,
          Created: images.findIndex((x) => x.id === i.id),
          Labels: i.Labels ?? title('vibemachine-run'),
        })),
      );
    };
    return { disk: engineDiskDocker({ json } as never), removed };
  }
  const gc = (d: DiskDocker, target_mb: number, runImages: string[] = [], fs = fakeFs({})) =>
    runDiskGc({ ...layout, runImages: () => runImages }, fs, d, { target_mb, projects: [], active_runs: [] });

  it.each([
    ['a run image built on the machine', run('a', { RepoTags: ['vibemachine-run:dev'] })],
    ['a published run image', run('1.4.0')],
    ['one pulled by its digest', pinned('1.4.0')],
    ['a published node image', pinned('1.4.0', 'vibemachine')],
  ])('the disk use counts %s', async (_name, image) => {
    expect((await measureDisk(layout, fakeFs({}), docker([image]).disk)).images_mb).toBe(3000);
  });

  it('removes the run images of earlier releases, oldest first', async () => {
    const { disk, removed } = docker([run('1.2.0'), run('1.3.0'), run('1.4.0')]);
    const r = await gc(disk, 4000);
    expect(removed).toEqual(['sha256:1.2.0', 'sha256:1.3.0']);
    expect(r.items.map((i) => i.label)).toEqual([
      `${GHCR}/vibemachine-run:1.2.0`,
      `${GHCR}/vibemachine-run:1.3.0 (previous release)`,
    ]);
  });

  it('removes a run image that lost its tag to a newer one', async () => {
    const { disk, removed } = docker([run('old', { RepoTags: [] }), run('nightly')]);
    await gc(disk, 4000);
    expect(removed).toEqual(['sha256:old']);
  });

  it('a project image that lost its tag is a leftover, also when it still has a digest', async () => {
    const labels = { ...title('vibemachine-run'), 'vibem.project': 'P1' };
    const lost = run('p', { RepoTags: [], RepoDigests: ['registry.example.com/shop-run@sha256:p'], Labels: labels });
    const r = await gc(docker([lost, run('1.4.0')]).disk, 4000);
    expect(r.items.map((i) => [i.step, i.target])).toEqual([['dangling_image', 'sha256:p']]);
  });

  it('the release before the current one goes after the caches and before workspaces', async () => {
    const tree = () => fakeFs({ '/d/cache/P9/npm': 500, '/d/workspaces/gone/browse/x': 100 });
    const images = [pinned('1.2.0'), pinned('1.3.0'), pinned('1.4.0')];
    const a = docker(images);
    const fsA = tree();
    await gc(a.disk, 6200, [], fsA);
    expect(a.removed).toEqual(['sha256:1.2.0']);
    expect(fsA.removed).toEqual(['/d/cache/P9']);
    const r = await gc(docker(images).disk, 0, [], tree());
    expect(r.items.map((i) => i.step)).toEqual([
      'old_run_image',
      'inactive_cache',
      'old_run_image',
      'archived_workspace',
    ]);
  });

  it('keeps the run image the node uses, also an older one, and the newest', async () => {
    const images = ['1.1.0', '1.2.0', '1.3.0', '1.4.0'].map((v) => pinned(v));
    const a = docker(images);
    const plan = await gc(a.disk, 0, [`${GHCR}/vibemachine-run:1.2.0@sha256:1.2.0`, 'vibemachine-run:latest']);
    expect(a.removed).toEqual(['sha256:1.3.0', 'sha256:1.1.0']);
    expect(plan.over_target).toBe(true);
    // The image in use is not on the machine: the node's own one counts.
    const b = docker([run('own', { RepoTags: ['vibemachine-run:latest'] }), run('1.3.0'), run('1.4.0')]);
    await gc(b.disk, 0, [`${GHCR}/vibemachine-run:9`, 'vibemachine-run']);
    expect(b.removed).toEqual(['sha256:1.3.0']);
  });

  it('node images: what a container runs on stays, each kind keeps its own', async () => {
    const node = (v: string) => ({ ...pinned(v, 'vibemachine'), id: `node:${v}` });
    const { disk, removed } = docker([node('1'), node('2'), node('3'), node('4'), run('1.4.0')], ['node:3']);
    await gc(disk, 0);
    expect(removed).toEqual(['node:1', 'node:2']);
  });

  it("never removes an owner's image built on the run image (it inherits the title label)", async () => {
    const own = (name: string): Api => run(name, { RepoTags: [`${name}:1`] });
    const byDigest = run('d', { RepoTags: [], RepoDigests: ['registry.example.com/my-run@sha256:d'] });
    const { disk, removed } = docker([
      own('my-run'),
      byDigest,
      own('registry.example.com:5000/team/run'),
      run('1.4.0'),
    ]);
    expect((await gc(disk, 0)).items).toEqual([]);
    expect(removed).toEqual([]);
  });

  it('removes an image with names in several repositories (pulled from the registry, tagged as the master names it)', async () => {
    const both = run('1.2.0', {
      RepoTags: ['registry.example.com:5000/vibem/vibemachine-run:1.2.0', `${GHCR}/vibemachine-run:1.2.0`],
      RepoDigests: ['registry.example.com:5000/vibem/vibemachine-run@sha256:x'],
    });
    const moved = run('1.3.0', {
      RepoTags: ['vibem-test/vibemachine-run:1.3.0'],
      RepoDigests: [`${GHCR}/vibemachine-run@sha256:y`],
    });
    const { disk, removed } = docker([both, moved, run('1.4.0')]);
    const r = await gc(disk, 0);
    expect(r.items.map((i) => i.error)).toEqual([undefined, undefined]);
    expect(removed).toEqual(['sha256:1.2.0', 'sha256:1.3.0']);
  });
});
