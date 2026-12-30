import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ARTIFACT_MAX_BYTES } from '@vibem/shared';
import { collectScriptFile, fetchScriptFiles, type MasterPost } from './script-files.js';

const DATA = Buffer.from('the build');
const file = {
  env: 'VIBEM_BUILD_APP_FILE',
  name: 'my app.apk',
  artifact_id: '01MB2J8Q13XYY2R5WF8PT0ECMZ',
  size: DATA.length,
  sha256: createHash('sha256').update(DATA).digest('hex'),
};
let dir: string;
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), 'vibem-script-files-'))));
afterEach(() => rm(dir, { recursive: true, force: true }));

const serving = (...chunks: Buffer[]) => {
  const asked: string[] = [];
  const fetch = async function* (id: string) {
    asked.push(id);
    for (const c of chunks) yield await Promise.resolve(c);
  };
  return { asked, fetch };
};

it('fetches a file once, mounts it read-only and names its path (VM-3142)', async () => {
  const s = serving(DATA.subarray(0, 4), DATA.subarray(4));
  const first = await fetchScriptFiles(dir, [file], s.fetch);
  expect(first.mounts).toEqual([{ source: dir, target: dir, readonly: true }]);
  expect(await readFile(first.env.VIBEM_BUILD_APP_FILE!)).toEqual(DATA);
  expect(await fetchScriptFiles(dir, [file], s.fetch)).toEqual(first);
  expect(s.asked).toHaveLength(1);
});

it('refuses content that is not the recorded file and leaves nothing behind', async () => {
  for (const bad of [Buffer.from('THE BUILD'), Buffer.from('short'), Buffer.from('much too long')]) {
    await expect(fetchScriptFiles(dir, [file], serving(bad).fetch)).rejects.toThrow(/not the recorded file/);
  }
  expect(await readdir(join(dir, file.sha256))).toEqual([]);
});

describe('the file a script built (VM-3148)', () => {
  const ID = '01MB2J8Q13XYY2R5WF8PT0ECMZ';
  const signal = new AbortController().signal;
  const master = (status = 201, body = '{}') => {
    const got: { path: string; data: string; size: number }[] = [];
    const post: MasterPost = async (path, content, { size }) => {
      const chunks: Uint8Array[] = [];
      for await (const c of content) chunks.push(c);
      got.push({ path, data: Buffer.concat(chunks).toString(), size });
      return { status, body };
    };
    return { got, post };
  };
  const collect = (pattern: string, post: MasterPost = master().post) =>
    collectScriptFile(join(dir, 'ws'), pattern, ID, post, signal);
  beforeEach(async () => {
    await mkdir(join(dir, 'ws', 'dist'), { recursive: true });
    await writeFile(join(dir, 'ws', 'dist', 'app-1.4.2.zip'), 'the app');
    await writeFile(join(dir, 'ws', 'dist', 'notes.txt'), '');
    await writeFile(join(dir, 'secret.zip'), 'not of the checkout');
  });

  it('sends the one file that matches under its own name', async () => {
    const m = master();
    await collect('dist/app-*.zip', m.post);
    await collect('dist/notes.txt', m.post);
    expect(m.got).toEqual([
      { path: `/runs/${ID}/artifacts?name=app-1.4.2.zip&kind=build`, data: 'the app', size: 7 },
      { path: `/runs/${ID}/artifacts?name=notes.txt&kind=build`, data: '', size: 0 },
    ]);
  });

  it('refuses none, several, and a file too large', async () => {
    await expect(collect('dist/*.apk')).rejects.toThrow('no file matches dist/*.apk');
    await expect(collect('out/app.zip')).rejects.toThrow('no file matches out/app.zip');
    await expect(collect('dist')).rejects.toThrow('no file matches dist');
    await writeFile(join(dir, 'ws', 'dist', 'app-1.4.3.zip'), 'x');
    await expect(collect('dist/app-*.zip')).rejects.toThrow('2 files match');
    await writeFile(join(dir, 'ws', 'big.bin'), '');
    await truncate(join(dir, 'ws', 'big.bin'), ARTIFACT_MAX_BYTES + 1);
    await expect(collect('big.bin')).rejects.toThrow('an artifact at most');
  });

  it('follows no link out of the checkout', async () => {
    await symlink(join(dir, 'secret.zip'), join(dir, 'ws', 'link.zip'));
    await symlink(dir, join(dir, 'ws', 'up'));
    await expect(collect('link.zip')).rejects.toThrow('no file matches');
    await expect(collect('up/secret.zip')).rejects.toThrow('outside the checkout');
  });

  it("gives the master's reason", async () => {
    const body = JSON.stringify({ error: { code: 'bad_request', message: 'too much' } });
    await expect(collect('dist/notes.txt', master(413, body).post)).rejects.toThrow('too much');
    await expect(collect('dist/notes.txt', master(502, '<html>').post)).rejects.toThrow('HTTP 502');
  });
});
