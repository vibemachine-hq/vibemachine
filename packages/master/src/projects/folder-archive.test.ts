// Unpacking an uploaded folder (VM-2833): both formats give the same files; what leaves the folder, damaged archives
// and ones past the limits are refused before anything is written outside.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { tarGz, zip, type ArchiveEntry } from '../../test/folder-archives.js';
import { unpackFolder, type UnpackLimits } from './folder-archive.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-unpack-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function unpack(archive: Buffer, limits?: UnpackLimits) {
  const base = join(tmp, String(++n));
  mkdirSync(join(base, 'files'), { recursive: true });
  writeFileSync(join(base, 'archive'), archive);
  return unpackFolder(join(base, 'archive'), join(base, 'files'), limits);
}
const list = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
const refused = (reason: string, status = 400) => ({
  statusCode: status,
  details: expect.objectContaining({ reason }),
});

const long = `TV/${'deep/'.repeat(30)}file.txt`;
const folder: ArchiveEntry[] = [
  { path: 'TV/' },
  { path: 'TV/README.md', data: '# TV\n' },
  { path: 'TV/run.sh', data: '#!/bin/sh\n', mode: 0o755 },
  { path: 'TV/empty' },
  { path: long, data: 'long' },
  { path: 'TV/Grüße [id].txt', data: 'x'.repeat(5000) },
  { path: 'TV/latest', link: 'deep/../README.md' },
];

describe.each([
  ['tar.gz', tarGz],
  ['zip', zip],
])('unpackFolder: %s', (_name, pack) => {
  it('unpacks the one folder of the archive, its links as links that lead nowhere', async () => {
    const out = await unpack(pack(folder));
    expect(out).toMatchObject({ name: 'TV', skipped: [] });
    expect(list(out.dir)).toEqual(['Grüße [id].txt', 'README.md', long.slice(3), 'empty', 'latest', 'run.sh'].sort());
    expect(readFileSync(join(out.dir, 'README.md'), 'utf8')).toBe('# TV\n');
    expect(readFileSync(join(out.dir, 'Grüße [id].txt')).length).toBe(5000);
    expect(lstatSync(join(out.dir, 'run.sh')).mode & 0o100).toBe(0o100);
    expect(lstatSync(join(out.dir, 'README.md')).mode & 0o100).toBe(0);
    expect(lstatSync(join(out.dir, 'latest')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(out.dir, 'latest'))).toBe(false);
  });

  it('names no folder when files lie beside it; macOS metadata does not count', async () => {
    expect((await unpack(pack([{ path: 'a/x' }, { path: 'b.txt' }]))).name).toBeNull();
    const mac = await unpack(pack([{ path: 'a/x' }, { path: '__MACOSX/a/._x' }]));
    expect(mac.name).toBe('a');
    expect(list(mac.dir)).toEqual(['x']);
  });

  it('never unpacks a .git, and leaves out nested repositories whole', async () => {
    const out = await unpack(
      pack([
        { path: 'p/lib/code.c' },
        { path: 'p/.git/config', data: '[core]' },
        { path: 'p/lib/.GIT/HEAD' },
        { path: 'p/a.txt' },
      ]),
    );
    expect(list(out.dir)).toEqual(['a.txt']);
    expect(out.skipped).toEqual([{ path: 'lib/', reason: 'nested git repository' }]);
  });

  it.each(['../evil.txt', 'a/../../evil.txt', '/etc/evil.txt', 'C:/evil.txt'])('refuses the path %s', async (path) => {
    await expect(unpack(pack([{ path: 'a/ok' }, { path, data: 'evil' }]))).rejects.toMatchObject(
      refused('path_outside'),
    );
    expect(existsSync(join(tmp, 'evil.txt'))).toBe(false);
    expect(existsSync(join(tmp, String(n), 'evil.txt'))).toBe(false);
  });

  it.each(['/etc/passwd', '../other', 'sub/../../other'])('refuses a link to %s', async (link) => {
    await expect(unpack(pack([{ path: 'a/x' }, { path: 'a/link', link }]))).rejects.toMatchObject(
      refused('link_outside'),
    );
  });

  it('refuses a file below a link instead of writing through it', async () => {
    await expect(
      unpack(
        pack([
          { path: 'a/d', link: 'e' },
          { path: 'a/d/x', data: 'x' },
        ]),
      ),
    ).rejects.toMatchObject(refused('bad_path'));
  });

  it('refuses more bytes or entries than the limits, however well they are packed', async () => {
    const big = pack([{ path: 'zeros', data: Buffer.alloc(3 * 1024 * 1024) }]);
    expect(big.length).toBeLessThan(20_000);
    await expect(unpack(big, { maxBytes: 1024 * 1024 })).rejects.toMatchObject(refused('too_large', 413));
    const halves = pack([1, 2, 3].map((i) => ({ path: `f${i}`, data: Buffer.alloc(400 * 1024) })));
    await expect(unpack(halves, { maxBytes: 1024 * 1024 })).rejects.toMatchObject(refused('too_large', 413));
    await expect(unpack(halves, { maxEntries: 2 })).rejects.toMatchObject(refused('too_many_entries', 413));
  });

  it('refuses a cut-off archive', async () => {
    const whole = pack([{ path: 'a', data: Buffer.from(Array.from({ length: 9000 }, (_, i) => (i * i * 31) % 251)) }]);
    await expect(unpack(whole.subarray(0, whole.length >> 1))).rejects.toMatchObject(refused('damaged'));
  });
});

describe('unpackFolder', () => {
  it('a zip entry that is larger than it claims is refused', async () => {
    const bomb = zip([{ path: 'a', data: Buffer.alloc(1024 * 1024), claims: 10 }]);
    await expect(unpack(bomb)).rejects.toMatchObject(refused('damaged'));
  });

  it('a tar hard link is the file again; one to the outside is refused', async () => {
    const out = await unpack(
      tarGz([
        { path: 'a', data: 'same' },
        { path: 'b', hard: 'a' },
      ]),
    );
    expect(readFileSync(join(out.dir, 'b'), 'utf8')).toBe('same');
    await expect(unpack(tarGz([{ path: 'b', hard: '../../etc/passwd' }]))).rejects.toMatchObject(
      refused('path_outside'),
    );
    await expect(unpack(tarGz([{ path: 'b', hard: 'nope' }]))).rejects.toMatchObject(refused('link_outside'));
  });

  it('refuses other formats and a broken tar header', async () => {
    await expect(unpack(Buffer.from('hello world'))).rejects.toMatchObject(refused('unsupported_type', 415));
    const tar = gunzipSync(tarGz([{ path: 'a', data: 'x' }]));
    tar[0] = 0x62;
    await expect(unpack(gzipSync(tar))).rejects.toMatchObject(refused('damaged'));
  });
});
