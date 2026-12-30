// The node's copies of project files (VM-3075) without a master: what the end-to-end test does not reach.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectFilesCanonical } from '@vibem/shared/node';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkManifest, ProjectFilesCache, type MasterGet } from './project-files.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vibem-node-files-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const entry = (path: string, content: string, executable = false) => ({
  path,
  type: 'file' as const,
  size: content.length,
  sha256: sha(content),
  executable,
  target: null,
});
const manifestOf = (entries: ReturnType<typeof entry>[]) => ({ rev: sha(projectFilesCanonical(entries)), entries });

it('one content with and without the executable bit is fetched once and keeps both modes', async () => {
  const text = '#!/bin/sh\n';
  const manifest = manifestOf([entry('run', text, true), entry('run.txt', text)]);
  let sent = 0;
  const get: MasterGet = (path) => {
    const body = path.endsWith('/manifest') ? JSON.stringify(manifest) : (sent++, text);
    return Promise.resolve({
      status: 200,
      body: (async function* () {
        yield await Promise.resolve(Buffer.from(body));
      })(),
    });
  };
  const cache = new ProjectFilesCache({ root, get });
  const spec = { rev: manifest.rev, files: 2, bytes: 2 * text.length, min_free_bytes: 0 };
  const ready = (await cache.ensure('P1', spec, 'R1'))!;
  expect(sent).toBe(1);
  const mode = async (name: string) => (await stat(join(ready.dir, name))).mode & 0o777;
  expect([await mode('run'), await mode('run.txt')]).toEqual([0o555, 0o444]);
  expect(await readFile(join(ready.dir, 'run.txt'), 'utf8')).toBe(text);
});

it('refuses a manifest that leads out of its folder or was changed on the way', () => {
  const bad = (path: string) => () => checkManifest(manifestOf([entry(path, 'x')]));
  expect(bad('../x')).toThrow(/invalid project file/);
  expect(bad('/etc/x')).toThrow(/invalid project file/);
  const m = manifestOf([entry('a', 'x')]);
  expect(() => checkManifest({ ...m, entries: [entry('a', 'y')] })).toThrow(/damaged/);
});
