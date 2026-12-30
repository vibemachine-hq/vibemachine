// `vibem files` (VM-3075) against a real master: a folder with links, executable bits and an empty folder goes up once,
// by project slug; a repeated add sends nothing; status, ls and rm.
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let dir: string;
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  m.db.repos.config.put({ project_files: { min_free_gb: 0 } } as never);
  dir = await mkdtemp(join(tmpdir(), 'vibem-files-'));
  await mkdir(join(dir, 'game/empty'), { recursive: true });
  await writeFile(join(dir, 'game/data.pak'), Buffer.alloc(300_000, 7));
  await writeFile(join(dir, 'game/same.pak'), Buffer.alloc(300_000, 7));
  await writeFile(join(dir, 'game/run'), '#!/bin/sh\n');
  await chmod(join(dir, 'game/run'), 0o755);
  await symlink('run', join(dir, 'game/start'));
});
afterAll(async () => {
  await m.close();
  await rm(dir, { recursive: true, force: true });
});

async function files(...argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'demo' } });
  const code = await main(['files', ...argv], io);
  return { code, out: io.stdout, err: io.stderr.join('\n') };
}

it('adds a folder once with its links and executable bits, lists and removes it', async () => {
  const add = await files('add', join(dir, 'game'), '--to', 'builds', '--json');
  expect(add.code, add.err).toBe(0);
  // The two equal files are sent once.
  expect(JSON.parse(add.out.join('\n'))).toMatchObject({ added: 5, files: 3, uploaded: 2, sent_bytes: 300_010 });
  expect((await files('add', join(dir, 'game'), '--to', 'builds')).out[0]).toMatch(
    /0 B sent; .*\/vibem\/files\/builds/,
  );

  const ls = (await files('ls', 'builds/game')).out.map((l) => l.split('  ').join(' '));
  expect(ls).toEqual([
    'empty/ 0 B 0 files',
    'data.pak 293 KB',
    'run 10 B executable',
    'same.pak 293 KB',
    'start → run',
  ]);
  expect((await files('status')).out.join('\n')).toMatch(/files: 3 \(586 KB\) at \/vibem\/files in runs/);

  expect((await files('rm', 'builds')).out[0]).toMatch(/^removed builds \(5 entries, 293 KB freed\)/);
  expect((await files('ls')).out).toEqual(['no files (vibem files add <path>…)']);
});

it('refuses links that lead out of the files, before anything is sent', async () => {
  await symlink('/etc/passwd', join(dir, 'bad'));
  const r = await files('add', join(dir, 'bad'));
  expect(r.code).toBe(2);
  expect(r.err).toMatch(/absolute path/);
});
