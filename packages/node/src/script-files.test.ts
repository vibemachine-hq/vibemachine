import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fetchScriptFiles } from './script-files.js';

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
