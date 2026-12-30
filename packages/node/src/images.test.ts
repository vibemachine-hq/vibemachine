import { access as exists, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IMAGE_LABELS,
  ImageBuildError,
  DockerCli,
  ProjectImages,
  rebaseDockerfile,
  templateOnly,
  type DockerImages,
  type ImageBuildSpec,
  type ImageInfo,
  type RegistryLogin,
} from './images.js';
import type { RegistryAccess } from '@vibem/shared';

/** In-memory images; `build` records the spec and tags the result. */
class FakeDocker implements DockerImages {
  images = new Map<string, ImageInfo>([['vibemachine-run:latest', { id: 'sha256:base1', labels: {} }]]);
  builds: ImageBuildSpec[] = [];
  /** The Dockerfile each build read (a rebased one is a temp copy, removed afterwards). */
  dockerfiles: string[] = [];
  fail = false;
  gate: Promise<void> | undefined;
  inspect(ref: string) {
    return Promise.resolve(this.images.get(ref));
  }
  async build(spec: ImageBuildSpec) {
    this.builds.push(spec);
    this.dockerfiles.push(await readFile(spec.dockerfile, 'utf8'));
    spec.onLine('#1 FROM vibemachine-run:latest');
    await this.gate;
    if (this.fail) {
      spec.onLine('ERROR: apt-get failed');
      throw new Error('docker build exited with 1');
    }
    for (const t of spec.tags)
      this.images.set(t, { id: `sha256:img${this.builds.length}`, labels: { ...spec.labels } });
  }
}

let ws: string;
let docker: FakeDocker;
let images: ProjectImages;
const write = async (path: string, content: string) => {
  await mkdir(join(ws, path, '..'), { recursive: true });
  await writeFile(join(ws, path), content);
};
const ensure = (extra: { onLine?: (l: string) => void } = {}) =>
  images.ensure({ projectId: '01PROJ', projectSlug: 'Sync-Music', workspaceDir: ws, ...extra });

beforeEach(async () => {
  ws = await mkdtemp(join(tmpdir(), 'vibem-images-'));
  docker = new FakeDocker();
  images = new ProjectImages(docker);
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

describe('ProjectImages (task 34)', () => {
  it('builds once, reuses the cached image on the next run, rebuilds when the Dockerfile changes', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN apt-get install -y ffmpeg\n');
    const lines: string[] = [];
    const first = await ensure({ onLine: (l) => lines.push(l) });
    expect(first).toEqual({
      image: `vibem-project-sync-music:${first.cacheKey}`,
      cacheKey: expect.any(String),
      built: true,
    });
    expect(first.cacheKey).toMatch(/^[0-9a-f]{16}$/);
    expect(lines).toEqual(['#1 FROM vibemachine-run:latest']);
    const spec = docker.builds[0]!;
    // A copy of the checkout's context (VM-2495), gone after the build.
    expect(spec.contextDir.startsWith(ws)).toBe(false);
    expect(spec.dockerfile).toBe(join(spec.contextDir, 'Dockerfile'));
    await expect(exists(spec.contextDir)).rejects.toThrow();
    expect(spec.tags).toEqual([first.image, 'vibem-project-sync-music:latest']);
    expect(spec.labels).toEqual({
      'vibem.managed': 'true',
      'vibem.kind': 'image_build',
      'vibem.created_by': 'system',
      [IMAGE_LABELS.project]: '01PROJ',
      [IMAGE_LABELS.cacheKey]: first.cacheKey,
      [IMAGE_LABELS.baseId]: 'sha256:base1',
    });

    expect(await ensure()).toEqual({ ...first, built: false });
    expect(docker.builds).toHaveLength(1);

    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN apt-get install -y sox\n');
    const changed = await ensure();
    expect(changed.built).toBe(true);
    expect(changed.cacheKey).not.toBe(first.cacheKey);
    expect(docker.builds).toHaveLength(2);
  });

  it('context files and a new base image change the key; rules.md and README.md do not', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nCOPY requirements.txt /tmp/\n');
    await write('.vibemachine/requirements.txt', 'numpy\n');
    await write('.vibemachine/rules.md', '# rules\n');
    const a = await ensure();
    await write('.vibemachine/rules.md', '# rules, edited by the controller\n');
    await write('.vibemachine/README.md', 'changed\n');
    expect((await ensure()).cacheKey).toBe(a.cacheKey);
    await write('.vibemachine/requirements.txt', 'numpy\nscipy\n');
    const b = await ensure();
    expect(b.cacheKey).not.toBe(a.cacheKey);
    await write('.vibemachine/scripts/setup.sh', 'echo hi\n');
    const c = await ensure();
    expect(c.cacheKey).not.toBe(b.cacheKey);
    docker.images.set('vibemachine-run:latest', { id: 'sha256:base2', labels: {} });
    const d = await ensure();
    expect(d.cacheKey).not.toBe(c.cacheKey);
    expect(d.built).toBe(true);
  });

  it('a project without a Dockerfile runs the base image', async () => {
    expect(await ensure()).toEqual({ image: 'vibemachine-run:latest', cacheKey: null, built: false });
    expect(docker.builds).toHaveLength(0);
  });

  it('a missing base image or a failed build is an ImageBuildError with the log tail', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\n');
    docker.fail = true;
    const err = await ensure().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageBuildError);
    expect((err as ImageBuildError).logTail).toEqual(['#1 FROM vibemachine-run:latest', 'ERROR: apt-get failed']);
    docker.images.delete('vibemachine-run:latest');
    await expect(ensure()).rejects.toThrow(/base image vibemachine-run:latest is missing/);
  });

  it('concurrent runs of a project share one build', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\n');
    let release!: () => void;
    docker.gate = new Promise((r) => (release = r));
    const both = Promise.all([ensure(), ensure()]);
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [x, y] = await both;
    expect(docker.builds).toHaveLength(1);
    expect(x.image).toBe(y.image);
    expect([x.built, y.built].sort()).toEqual([false, true]);
  });
});

/** A registry shared by fake nodes: refs → image, one accepted login. */
describe("the image of a project's last run (VM-3083)", () => {
  const project = { id: '01PROJ', slug: 'Sync-Music' };
  it('is unknown before a run, the built image after one, the base when nothing adds to it', async () => {
    expect(await images.current(project)).toBeUndefined();
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN true\n');
    await ensure();
    expect(await images.current(project)).toBe('vibem-project-sync-music:latest');
    // Another project that had this slug before; a restarted node still knows the image.
    expect(await images.current({ ...project, id: '01OTHER' })).toBeUndefined();
    expect(await new ProjectImages(docker).current(project)).toBe('vibem-project-sync-music:latest');
    await rm(join(ws, '.vibemachine'), { recursive: true });
    await ensure();
    expect(await images.current(project)).toBeNull();
  });

  it('a session on the base says nothing about a project known to have its own image (VM-3107)', async () => {
    await ensure();
    expect(await images.current(project)).toBeNull();
    expect(await images.current({ ...project, own_image: true })).toBeUndefined();
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN true\n');
    await ensure();
    await rm(join(ws, '.vibemachine'), { recursive: true });
    await ensure();
    expect(await images.current({ ...project, own_image: true })).toBe('vibem-project-sync-music:latest');
  });

  it('a cache hit moves :latest back to the image the run uses', async () => {
    const tagged: string[] = [];
    Object.assign(docker, {
      tag: (from: string, to: string) => {
        tagged.push(`${from} ${to}`);
        docker.images.set(to, docker.images.get(from)!);
        return Promise.resolve();
      },
    });
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN one\n');
    const one = await ensure();
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN two\n');
    await ensure();
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN one\n');
    expect(await ensure()).toMatchObject({ image: one.image, built: false });
    expect(tagged).toEqual([`${one.image} vibem-project-sync-music:latest`]);
    expect(docker.images.get('vibem-project-sync-music:latest')).toBe(docker.images.get(one.image));
  });
});

class FakeRegistry {
  images = new Map<string, ImageInfo>();
  pulls: string[] = [];
  pushes: string[] = [];
  down = false;
  check(login: RegistryLogin) {
    if (this.down) throw new Error('dial tcp: connection refused');
    if (login.registry !== 'registry.example.com' || login.username !== 'ci' || login.password !== 's3cret') {
      throw new Error('unauthorized: authentication required');
    }
  }
}

/** A node's own Docker (its local images) that pulls from and pushes to the {@link FakeRegistry}. */
class RegistryDocker extends FakeDocker {
  constructor(
    readonly registry: FakeRegistry,
    readonly nodeName: string,
  ) {
    super();
  }
  override async build(spec: ImageBuildSpec) {
    await super.build(spec);
    for (const t of spec.tags) this.images.set(t, { ...this.images.get(t)!, id: `sha256:${this.nodeName}-build` });
  }
  pull(ref: string, login: RegistryLogin) {
    this.registry.check(login);
    const img = this.registry.images.get(ref);
    if (!img) return Promise.reject(new Error(`manifest for ${ref} not found`));
    this.registry.pulls.push(`${this.nodeName}:${ref}`);
    this.images.set(ref, img);
    return Promise.resolve();
  }
  push(ref: string, login: RegistryLogin) {
    this.registry.check(login);
    const img = this.images.get(ref);
    if (!img) return Promise.reject(new Error(`no local image ${ref}`));
    this.registry.pushes.push(`${this.nodeName}:${ref}`);
    this.registry.images.set(ref, img);
    return Promise.resolve();
  }
  tag(source: string, target: string) {
    const img = this.images.get(source);
    if (!img) return Promise.reject(new Error(`no such image ${source}`));
    this.images.set(target, img);
    return Promise.resolve();
  }
}

describe('project images at run start (task VM-302)', () => {
  const base = 'vibemachine-run:prod-abc123';
  beforeEach(() => docker.images.set(base, { id: 'sha256:prod', labels: {} }));
  const start = () =>
    images.ensure({ projectId: '01PROJ', projectSlug: 'shop', workspaceDir: ws, baseImage: base, skipTemplate: true });

  it("the template's Dockerfile alone builds nothing: the run starts on its base image", async () => {
    await write('.vibemachine/Dockerfile', '# Project run image\nFROM vibemachine-run:latest\n');
    await write('.vibemachine/README.md', 'docs\n');
    expect(await start()).toEqual({ image: base, cacheKey: null, built: false });
    expect(docker.builds).toHaveLength(0);
  });

  it('a Dockerfile that adds something builds on the run image, not on vibemachine-run:latest', async () => {
    await write(
      '.vibemachine/Dockerfile',
      '# syntax=docker/dockerfile:1\nFROM vibemachine-run:latest\nRUN apt-get install -y sox\n',
    );
    const r = await start();
    expect(r.built).toBe(true);
    expect(r.image).toMatch(/^vibem-project-shop:[0-9a-f]{16}$/);
    expect(docker.dockerfiles[0]).toBe(`# syntax=docker/dockerfile:1\nFROM ${base}\nRUN apt-get install -y sox\n`);
    expect(docker.builds[0]!.labels[IMAGE_LABELS.baseId]).toBe('sha256:prod');
    // The rebased copy lives outside the context and is gone after the build.
    expect(docker.builds[0]!.dockerfile.startsWith(join(ws, '.vibemachine'))).toBe(false);
    await expect(exists(docker.builds[0]!.dockerfile)).rejects.toThrow();
  });

  it('only the template line is skipped: another context file or another base builds', () => {
    const f = (path: string, text: string) => ({ path, content: Buffer.from(text) });
    expect(templateOnly([f('Dockerfile', 'FROM vibemachine-run:latest\n')])).toBe(true);
    expect(templateOnly([f('Dockerfile', '# x\n\nfrom vibemachine-run\n')])).toBe(true);
    expect(templateOnly([f('Dockerfile', 'FROM vibemachine-run:latest\n'), f('apt.txt', 'sox\n')])).toBe(false);
    expect(templateOnly([f('Dockerfile', 'FROM debian:bookworm\n')])).toBe(false);
    expect(templateOnly([f('Dockerfile', 'FROM vibemachine-run:latest\nENV A=1\n')])).toBe(false);
    expect(rebaseDockerfile('FROM --platform=$BUILDPLATFORM vibemachine-run:0.4 AS b\nFROM debian\n', 'x:1')).toBe(
      'FROM --platform=$BUILDPLATFORM x:1 AS b\nFROM debian\n',
    );
    expect(rebaseDockerfile('FROM vibemachine-runner:1\n', 'x:1')).toBe('FROM vibemachine-runner:1\n');
  });
});

describe('ProjectImages through a registry (task VM-208)', () => {
  const access: RegistryAccess = {
    registry: 'registry.example.com',
    prefix: 'registry.example.com/team/sync-music-',
    base_image: 'registry.example.com/team/vibemachine-run:0.9.0',
    username: 'ci',
    password: 's3cret',
  };
  let registry: FakeRegistry;
  let nodeA: RegistryDocker;
  let nodeB: RegistryDocker;
  beforeEach(() => {
    registry = new FakeRegistry();
    nodeA = new RegistryDocker(registry, 'a');
    nodeB = new RegistryDocker(registry, 'b');
  });
  const ensureOn = (node: RegistryDocker, extra: { registry?: RegistryAccess; onLine?: (l: string) => void } = {}) =>
    new ProjectImages(node).ensure({
      projectId: '01PROJ',
      projectSlug: 'Sync-Music',
      workspaceDir: ws,
      registry: access,
      ...extra,
    });

  it('the first node builds and pushes; a second node pulls the image instead of rebuilding it', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN apt-get install -y ffmpeg\n');
    const linesA: string[] = [];
    const a = await ensureOn(nodeA, { onLine: (l) => linesA.push(l) });
    expect(a).toMatchObject({ built: true, pushed: true });
    const remote = `registry.example.com/team/sync-music-run:${a.cacheKey}`;
    expect(registry.pushes).toEqual([`a:${remote}`]);
    expect(linesA).toContain(`pushed ${remote} to the registry`);
    // The pushed image carries the vibem.* labels of the build.
    expect(registry.images.get(remote)?.labels).toMatchObject({
      [IMAGE_LABELS.project]: '01PROJ',
      [IMAGE_LABELS.cacheKey]: a.cacheKey,
      'vibem.managed': 'true',
    });

    const linesB: string[] = [];
    const b = await ensureOn(nodeB, { onLine: (l) => linesB.push(l) });
    expect(b).toEqual({ image: a.image, cacheKey: a.cacheKey, built: false, pulled: true });
    expect(nodeB.builds).toHaveLength(0);
    expect(registry.pulls).toEqual([`b:${remote}`]);
    expect(nodeB.images.get(a.image)?.id).toBe('sha256:a-build');
    expect(nodeB.images.get('vibem-project-sync-music:latest')?.id).toBe('sha256:a-build');
    expect(linesB).toEqual([`pulled ${remote} from the registry (no build)`]);

    // Cached locally on both nodes now: no registry traffic.
    expect(await ensureOn(nodeB)).toEqual({ image: a.image, cacheKey: a.cacheKey, built: false });
    expect(registry.pulls).toHaveLength(1);
  });

  it('a key not in the registry is built and pushed; a changed Dockerfile is a new tag', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\n');
    const a = await ensureOn(nodeA);
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\nRUN true\n');
    const lines: string[] = [];
    const b = await ensureOn(nodeB, { onLine: (l) => lines.push(l) });
    expect(b).toMatchObject({ built: true, pushed: true });
    expect(b.cacheKey).not.toBe(a.cacheKey);
    expect(lines[0]).toMatch(/^not in the registry \(manifest for .* not found\); building vibem-project-sync-music:/);
    expect([...registry.images.keys()].sort()).toEqual(
      [
        `registry.example.com/team/sync-music-run:${a.cacheKey}`,
        `registry.example.com/team/sync-music-run:${b.cacheKey}`,
      ].sort(),
    );
  });

  it('registry failures never fail the image: an unreachable registry builds, a refused push is reported', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\n');
    registry.down = true;
    const lines: string[] = [];
    const a = await ensureOn(nodeA, { onLine: (l) => lines.push(l) });
    expect(a).toMatchObject({ built: true, pushed: false });
    expect(lines.at(-1)).toMatch(/^pushing .* failed: dial tcp: connection refused$/);
    registry.down = false;
    const bad = { ...access, password: 'wrong' };
    const b = await ensureOn(nodeB, { registry: bad, onLine: (l) => lines.push(l) });
    expect(b).toMatchObject({ built: true, pushed: false });
    expect(lines.join('\n')).not.toContain('wrong');
  });

  it('an image in the registry without the matching cache-key label is not trusted', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\n');
    const a = await ensureOn(nodeA);
    const remote = `registry.example.com/team/sync-music-run:${a.cacheKey}`;
    registry.images.set(remote, { id: 'sha256:other', labels: {} });
    const b = await ensureOn(nodeB);
    expect(b).toMatchObject({ built: true, pushed: true });
    expect(nodeB.builds).toHaveLength(1);
  });

  it('a missing base image is pulled pinned to the master version; same base id → same key on every node', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\n');
    registry.images.set(access.base_image, { id: 'sha256:pinned-base', labels: {} });
    nodeA.images.delete('vibemachine-run:latest');
    nodeB.images.delete('vibemachine-run:latest');
    const lines: string[] = [];
    const a = await ensureOn(nodeA, { onLine: (l) => lines.push(l) });
    expect(lines[0]).toBe(`pulled the base image ${access.base_image} as vibemachine-run:latest`);
    expect(nodeA.images.get('vibemachine-run:latest')?.id).toBe('sha256:pinned-base');
    const b = await ensureOn(nodeB);
    expect(b).toMatchObject({ cacheKey: a.cacheKey, pulled: true, built: false });
    expect(nodeB.builds).toHaveLength(0);
  });

  it('a base image the registry lacks too is the old error (local build of vibemachine-run is the fallback)', async () => {
    nodeA.images.delete('vibemachine-run:latest');
    const lines: string[] = [];
    await expect(ensureOn(nodeA, { onLine: (l) => lines.push(l) })).rejects.toThrow(
      /base image vibemachine-run:latest is missing/,
    );
    expect(lines[0]).toMatch(/^base image .* is not in the registry: manifest for .* not found$/);
  });

  it('without registry access (kind none) nothing touches a registry', async () => {
    await write('.vibemachine/Dockerfile', 'FROM vibemachine-run:latest\n');
    const a = await new ProjectImages(nodeA).ensure({
      projectId: '01PROJ',
      projectSlug: 'Sync-Music',
      workspaceDir: ws,
    });
    expect(a).toEqual({ image: a.image, cacheKey: a.cacheKey, built: true });
    expect(registry.pushes).toEqual([]);
    expect(registry.pulls).toEqual([]);
  });
});

describe('DockerCli build flags (task VM-302)', () => {
  it('asks BuildKit for plain progress, the legacy builder (DOCKER_BUILDKIT=0) not', async () => {
    const bin = join(ws, 'docker');
    const out = join(ws, 'args');
    await writeFile(bin, `#!/bin/sh\necho "$@" > ${out}\n`);
    await chmod(bin, 0o755);
    const spec = {
      contextDir: ws,
      dockerfile: '/tmp/x/Dockerfile',
      tags: ['t:1'],
      labels: {},
      onLine: () => undefined,
    };
    await new DockerCli({ bin, env: {} }).build(spec);
    expect(await readFile(out, 'utf8')).toBe(`build --progress plain -f /tmp/x/Dockerfile -t t:1 ${ws}\n`);
    await new DockerCli({ bin, env: { DOCKER_BUILDKIT: '0' } }).build(spec);
    expect(await readFile(out, 'utf8')).toBe(`build -f /tmp/x/Dockerfile -t t:1 ${ws}\n`);
  });
});
