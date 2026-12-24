// VM-2495 (found by bug hunt VM-2222): two runs of a project that start together share one build of its run image. The
// build belonged to the first run: stopping it aborted the build for the other one too, which then worked without the
// project's tools; and a run that waited for the shared build ignored its own stop until the build was over.
// Expected (SPEC §6.1): one build for both, and stopping one run leaves the other alone.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectImages, type DockerImages, type ImageBuildSpec } from './images.js';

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
  const lines: string[] = [];
  const image = images
    .ensure({
      projectId: '01M8A0000000000000000000P1',
      projectSlug: 'shop',
      workspaceDir: dir,
      baseImage: 'vibemachine-run:dev',
      skipTemplate: true,
      signal: stop.signal,
      onLine: (l) => lines.push(l),
    })
    .then(
      (r) => r.image.replace(/:.*/, ''),
      (err: Error) => err.message.replace(/:[0-9a-f]{16}/, ''),
    );
  return { stop: () => stop.abort(), image, lines, dir };
}
const building = (n: number) => vi.waitFor(() => expect(builds.length).toBeGreaterThanOrEqual(n), 2000);
/** Until the run has joined the build of another one (its log says so). */
const waiting = (r: { lines: string[] }) =>
  vi.waitFor(() => expect(r.lines).toEqual([expect.stringMatching(/^waiting for vibem-project-shop:/)]), 2000);

it('control: two runs share one build and both get its image', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await waiting(b);
  builds[0]!.finish();
  expect(await Promise.all([a.image, b.image])).toEqual(['vibem-project-shop', 'vibem-project-shop']);
  expect(builds).toHaveLength(1);
});

it('stopping the run that started the build does not take the image from the other run', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await waiting(b);
  a.stop();
  await a.image;
  for (const build of builds) build.finish(); // the build that goes on, or one of its own
  expect(await b.image).toBe('vibem-project-shop');
});

it('a run that waits for the shared build stops when it is told to', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await waiting(b);
  b.stop();
  expect(await b.image).toMatch(/the run was stopped while it waited/); // the build is still going on
  expect(builds[0]!.spec.signal?.aborted).toBe(false);
  builds[0]!.finish();
  expect(await a.image).toBe('vibem-project-shop');
});

it('the build goes on from its own copy when the checkout it began with is removed; the waiting run sees its lines', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await waiting(b);
  a.stop();
  expect(await a.image).toMatch(/the run was stopped while it waited/);
  rmSync(a.dir, { recursive: true });
  const { spec, finish } = builds[0]!;
  expect(spec.signal?.aborted).toBe(false);
  expect(readFileSync(join(spec.contextDir, 'Dockerfile'), 'utf8')).toContain('ffmpeg');
  spec.onLine('#2 RUN apt-get install');
  finish();
  expect(await b.image).toBe('vibem-project-shop');
  expect(b.lines.at(-1)).toBe('#2 RUN apt-get install');
  expect(a.lines).toEqual([]);
  expect(builds).toHaveLength(1);
});

it('the build ends when every run that waited was stopped, and a run that starts then builds anew', async () => {
  const a = run('a');
  await building(1);
  const b = run('b');
  await waiting(b);
  a.stop();
  expect(builds[0]!.spec.signal?.aborted).toBe(false);
  b.stop();
  expect(builds[0]!.spec.signal?.aborted).toBe(true);
  const c = run('c');
  await building(2);
  builds[1]!.finish();
  expect(await c.image).toBe('vibem-project-shop');
  await Promise.all([a.image, b.image]);
});
