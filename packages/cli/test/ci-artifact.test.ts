// Unpacking a CI artifact (VM-3094): only the wanted files, nothing outside the target, no links, bounded sizes.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { zip, type ArchiveEntry } from '../../master/test/folder-archives.js';
import { matcher, saveArtifact, unpackArtifact, type UnpackOptions } from '../src/ci-artifact.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-ci-artifact-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A folder of its own per case: the zip beside the target, so an escape would be seen. */
function setup(data: Buffer) {
  const base = join(tmp, String(++n));
  mkdirSync(base);
  writeFileSync(join(base, 'a.zip'), data);
  const dest = join(base, 'out');
  return {
    base,
    dest,
    unpack: (o: Partial<UnpackOptions> = {}) => unpackArtifact(join(base, 'a.zip'), dest, { maxBytes: 1 << 20, ...o }),
  };
}
const files = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();

const report: ArchiveEntry[] = [
  { path: 'test-results/' },
  { path: 'test-results/a/error-context.md', data: '# Error\n' },
  { path: 'test-results/a/shot.png', data: 'png', mode: 0o755 },
  { path: 'report/index.html', data: 'x'.repeat(5000) },
];

describe('unpackArtifact', () => {
  it('writes only the files a glob names, never executable; all without one', async () => {
    const one = setup(zip(report));
    const got = await one.unpack({ paths: ['*.md', 'test-results/**/*.png'] });
    expect(got).toMatchObject({ total: 3, skipped: [] });
    expect(files(one.dest)).toEqual(['test-results/a/error-context.md', 'test-results/a/shot.png']);
    expect(readFileSync(join(one.dest, 'test-results/a/error-context.md'), 'utf8')).toBe('# Error\n');
    expect(statSync(join(one.dest, 'test-results/a/shot.png')).mode & 0o111).toBe(0);

    const all = setup(zip(report));
    expect((await all.unpack()).files).toHaveLength(3);

    const none = setup(zip(report));
    expect(await none.unpack({ paths: ['*.log'] })).toMatchObject({ files: [], total: 3, sample: expect.any(Array) });
    expect(existsSync(none.dest)).toBe(false);
  });

  it.each(['../evil', 'a/../../evil', '/etc/evil', 'C:/evil', '..\\evil', 'a/\u001b[31mb'])(
    'refuses the whole artifact for the path %j',
    async (path) => {
      const s = setup(
        zip([
          { path: 'good.txt', data: 'x' },
          { path, data: 'x' },
        ]),
      );
      await expect(s.unpack()).rejects.toThrow('was not unpacked');
      expect(files(s.base)).toEqual(['a.zip']);
    },
  );

  it('leaves out links and what is inside a .git', async () => {
    const s = setup(
      zip([
        { path: 'link', link: '/etc/passwd' },
        { path: 'dir', link: '..' },
        { path: '.git/hooks/pre-commit', data: '#!/bin/sh\n' },
        { path: 'ok.txt', data: 'ok' },
      ]),
    );
    const got = await s.unpack();
    expect(got.skipped).toEqual([
      { path: 'link', reason: 'not a regular file' },
      { path: 'dir', reason: 'not a regular file' },
      { path: '.git/hooks/pre-commit', reason: 'inside a .git' },
    ]);
    expect(files(s.dest)).toEqual(['ok.txt']);
  });

  it('does not write through a link that is in the target already, nor over a file', async () => {
    const s = setup(
      zip([
        { path: 'first.txt', data: '1' },
        { path: 'sub/evil.txt', data: 'x' },
      ]),
    );
    mkdirSync(s.dest);
    mkdirSync(join(s.base, 'elsewhere'));
    symlinkSync(join(s.base, 'elsewhere'), join(s.dest, 'sub'));
    await expect(s.unpack()).rejects.toThrow('is not a folder');
    expect(files(join(s.base, 'elsewhere'))).toEqual([]);
    expect(existsSync(join(s.dest, 'first.txt'))).toBe(false);

    const o = setup(
      zip([
        { path: 'new.txt', data: '1' },
        { path: 'mine.txt', data: 'theirs' },
      ]),
    );
    mkdirSync(o.dest);
    writeFileSync(join(o.dest, 'mine.txt'), 'mine');
    await expect(o.unpack()).rejects.toThrow('exists');
    expect(files(o.dest)).toEqual(['mine.txt']);
    expect(readFileSync(join(o.dest, 'mine.txt'), 'utf8')).toBe('mine');
  });

  it('limits what the wanted files unpack to, also when the zip lies about it', async () => {
    const big = [
      { path: 'big.txt', data: Buffer.alloc(100_000) },
      { path: 'small.txt', data: 's' },
    ];
    const s = setup(zip(big));
    await expect(s.unpack({ maxBytes: 50_000 })).rejects.toThrow('raise --max-mb');
    expect(existsSync(s.dest)).toBe(false);
    // Only what is wanted counts.
    expect((await s.unpack({ maxBytes: 50_000, paths: ['small.txt'] })).files).toHaveLength(1);

    const liar = setup(
      zip([
        { path: 'ok.txt', data: 'ok' },
        { path: 'big.txt', data: Buffer.alloc(100_000), claims: 10 },
      ]),
    );
    await expect(liar.unpack({ maxBytes: 50_000 })).rejects.toThrow('does not match its size');
    expect(existsSync(liar.dest)).toBe(false);

    const many = setup(zip([1, 2, 3].map((i) => ({ path: `${i}.txt`, data: 'x' }))));
    await expect(many.unpack({ maxFiles: 2 })).rejects.toThrow('more than 2 files');
  });

  it('says when it is no zip or a damaged one', async () => {
    await expect(setup(Buffer.from('plain text')).unpack()).rejects.toThrow('no readable zip');
    await expect(setup(zip(report).subarray(0, 200)).unpack()).rejects.toThrow('no readable zip');
  });

  it('saveArtifact takes the zip from a stream', async () => {
    const dest = join(tmp, 'streamed');
    const got = await saveArtifact(new Response(new Uint8Array(zip(report))).body, dest, { maxBytes: 1 << 20 });
    expect(got.files).toHaveLength(3);
  });

  it('matcher: a pattern that is no pattern throws', () => {
    expect(matcher(['./a/*.md'])('a/x.md')).toBe(true);
    expect(matcher(['a/*.md'])('a/b/x.md')).toBe(false);
    expect(() => matcher(['[z-a]'])).toThrow();
  });
});
