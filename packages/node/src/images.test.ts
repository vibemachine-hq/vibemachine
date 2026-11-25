import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IMAGE_LABELS,
  ImageBuildError,
  ProjectImages,
  type DockerImages,
  type ImageBuildSpec,
  type ImageInfo,
} from './images.js';

/** In-memory images; `build` records the spec and tags the result. */
class FakeDocker implements DockerImages {
  images = new Map<string, ImageInfo>([['vibemachine-run:latest', { id: 'sha256:base1', labels: {} }]]);
  builds: ImageBuildSpec[] = [];
  fail = false;
  gate: Promise<void> | undefined;
  inspect(ref: string) {
    return Promise.resolve(this.images.get(ref));
  }
  async build(spec: ImageBuildSpec) {
    this.builds.push(spec);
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
    expect(spec.contextDir).toBe(join(ws, '.vibemachine'));
    expect(spec.dockerfile).toBe(join(ws, '.vibemachine', 'Dockerfile'));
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
