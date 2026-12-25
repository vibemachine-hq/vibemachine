// Real Docker check of project images (task 34): VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/images.it.test.ts
// Builds tiny images FROM alpine:latest (must exist locally) as vibem-project-vibem-it-<random> and removes them.
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerCli, ProjectImages, projectImageName } from '../src/images.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const slug = `vibem-it-${Math.random().toString(36).slice(2, 8)}`;
let ws: string | undefined;

afterAll(async () => {
  if (!enabled) return;
  const refs = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}', projectImageName(slug)], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  if (refs.length) execFileSync('docker', ['rmi', '-f', ...refs]);
  if (ws) await rm(ws, { recursive: true, force: true });
});

describe.skipIf(!enabled)('project images with the docker CLI (task 34)', () => {
  it('builds, reuses the cached image and rebuilds on a Dockerfile change', async () => {
    ws = await mkdtemp(join(tmpdir(), 'vibem-images-it-'));
    await mkdir(join(ws, '.vibemachine'));
    await writeFile(join(ws, '.vibemachine', 'Dockerfile'), 'FROM alpine:latest\nRUN echo one > /one\n');
    const images = new ProjectImages(new DockerCli());
    const lines: string[] = [];
    const input = { projectId: '01IT', projectSlug: slug, workspaceDir: ws, baseImage: 'alpine:latest' };
    const first = await images.ensure({ ...input, onLine: (l) => lines.push(l) });
    expect(first.built).toBe(true);
    expect(lines.some((l) => l.includes('echo one'))).toBe(true);
    const labels = execFileSync('docker', ['image', 'inspect', '--format', '{{json .Config}}', first.image], {
      encoding: 'utf8',
    });
    expect((JSON.parse(labels) as { Labels: object }).Labels).toMatchObject({
      'vibem.project': '01IT',
      'vibem.cache-key': first.cacheKey,
    });

    const second = await images.ensure(input);
    expect(second).toEqual({ ...first, built: false });

    await writeFile(
      join(ws, '.vibemachine', 'Dockerfile'),
      'FROM alpine:latest\nCOPY bin /opt/\nRUN /opt/two > /two\n',
    );
    // The build works on a copy of the context (VM-2495): files keep their mode.
    await mkdir(join(ws, '.vibemachine', 'bin'));
    await writeFile(join(ws, '.vibemachine', 'bin', 'two'), '#!/bin/sh\necho two\n', { mode: 0o755 });
    const third = await images.ensure(input);
    expect(third.built).toBe(true);
    expect(third.image).not.toBe(first.image);
    const out = execFileSync(
      'docker',
      ['run', '--rm', '--memory', '64m', '--network', 'none', third.image, 'cat', '/two'],
      {
        encoding: 'utf8',
      },
    );
    expect(out.trim()).toBe('two');

    await writeFile(join(ws, '.vibemachine', 'Dockerfile'), 'FROM alpine:latest\nRUN exit 3\n');
    await expect(images.ensure(input)).rejects.toThrow(/failed/);
  }, 180_000);
});
