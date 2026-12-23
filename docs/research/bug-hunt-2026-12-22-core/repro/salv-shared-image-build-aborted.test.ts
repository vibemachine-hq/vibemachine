// VM-2222: two runs of a project that start together share one build of the project's run image. The build belongs to
// the first run: when that run is stopped, the build is aborted for the other one too, which then works without the
// project's tools and tells its agent to fix a Dockerfile that has no fault. The other way round, a run that waits for
// the shared build ignores its own stop until the build is over (30 min at most).
// Expected: images.ts: "Two runs of a project starting together share one build"; stopping one run leaves others alone.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectImages, type DockerImages, type ImageBuildSpec } from '../../../../packages/node/src/images.js';

let tmp: string;
let builds: { spec: ImageBuildSpec; finish: () => void }[];
let local: Map<string, Record<string, string>>;
let images: ProjectImages;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-image-'));
  builds = [];
  local = new Map([['vibemachine-run:dev', {}]]);
  const docker: DockerImages = {
    inspect: async (ref) => (local.has(ref) ? { id: `sha256:${ref}`, labels: local.get(ref)! } : undefined),
    // Like DockerCli.build: ends when docker is done, or rejects as soon as the signal of the call fires.
    build: (spec) =>
      new Promise<void>((resolve, reject) => {
        const finish = () => {
          for (const t of spec.tags) local.set(t, { ...spec.labels });
          resolve();
        };
        builds.push({ spec, finish });
        spec.signal?.addEventListener('abort', () => reject(new Error('build aborted')));
      }),
  };
  images = new ProjectImages(docker);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A run of the project with its own checkout of the same commit. */
function run(name: string) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, '.vibemachine'), { recursive: true });
  writeFileSync(join(dir, '.vibemachine/Dockerfile'), 'FROM vibemachine-run\nRUN apt-get install -y ffmpeg\n');
  const stop = new AbortController();
  const image = images
    .ensure({
      projectId: '01M8A0000000000000000000P1',
      projectSlug: 'shop',
      workspaceDir: dir,
      baseImage: 'vibemachine-run:dev',
      skipTemplate: true,
      signal: stop.signal,
    })
    .then(
      (r) => r.image.replace(/:.*/, ''),
      (err: Error) => err.message.replace(/:[0-9a-f]{16}/, ''),
    );
  return { stop: () => stop.abort(), image };
}
const building = (n: number) => vi.waitFor(() => expect(builds.length).toBeGreaterThanOrEqual(n), 2000);
const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

it('control: two runs share one build and both get its image', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await settle();
  builds[0]!.finish();
  expect(await Promise.all([a.image, b.image])).toEqual(['vibem-project-shop', 'vibem-project-shop']);
  expect(builds).toHaveLength(1);
});

it('stopping the run that started the build does not take the image from the other run', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await settle();
  a.stop();
  await settle();
  for (const build of builds) build.finish(); // the build that goes on, or one of its own
  expect(await b.image).toBe('vibem-project-shop');
});

it('a run that waits for the shared build stops when it is told to', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await settle();
  b.stop();
  const state = await Promise.race([b.image.then(() => 'stopped'), settle().then(() => 'still waiting')]);
  builds[0]!.finish();
  await a.image;
  expect(state).toBe('stopped');
});
