import { describe, expect, it } from 'vitest';
import { chunkFiles, KNOWN_SLOW, shuffled, shuffleSeed, slowFirst, slowRank, testChunks } from './vitest-sequencer.mjs';

describe('slow-first sequencer (VM-1490)', () => {
  it('ranks known-slow files in list order, then e2e files, then the rest', () => {
    expect(slowRank(KNOWN_SLOW[0])).toBe(0);
    expect(slowRank(KNOWN_SLOW[1])).toBe(1);
    expect(slowRank('packages/cli/test/admin.e2e.test.ts')).toBe(KNOWN_SLOW.length);
    expect(slowRank('packages/master/src/app.test.ts')).toBe(KNOWN_SLOW.length + 1);
  });
  it('reorders stably within a project and never across projects', () => {
    const files = [
      ['isolated', 'packages/master/src/server.test.ts'],
      ['shared', 'packages/master/src/big.test.ts'],
      ['shared', 'packages/cli/test/admin.e2e.test.ts'],
      ['shared', 'packages/master/src/small.test.ts'],
      ['shared', KNOWN_SLOW[1]],
      ['shared', KNOWN_SLOW[0]],
    ];
    const out = slowFirst(
      files,
      (f) => f[1],
      (f) => f[0],
    ).map((f) => f[1]);
    expect(out).toEqual([
      'packages/master/src/server.test.ts',
      KNOWN_SLOW[0],
      KNOWN_SLOW[1],
      'packages/cli/test/admin.e2e.test.ts',
      'packages/master/src/big.test.ts',
      'packages/master/src/small.test.ts',
    ]);
  });
  it('every known-slow file exists', async () => {
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    for (const f of KNOWN_SLOW) expect(existsSync(resolve(import.meta.dirname, '..', f)), f).toBe(true);
  });
});

describe('test chunks (VM-1490)', () => {
  const files = ['b.test.ts', 'a.test.ts', 'x.e2e.test.ts', KNOWN_SLOW[0], 'c.test.ts'];
  it('slow-first chunks of at most `size` files, else by name', () => {
    expect(testChunks(files, 2, undefined)).toEqual([
      [KNOWN_SLOW[0], 'x.e2e.test.ts'],
      ['a.test.ts', 'b.test.ts'],
      ['c.test.ts'],
    ]);
  });
  it('a shuffle seed gives the same random chunks every time, independent of the input order', () => {
    const one = testChunks(files, 2, 7);
    expect(testChunks([...files].reverse(), 2, 7)).toEqual(one);
    expect(one.flat().sort()).toEqual([...files].sort());
    expect(shuffled(files, 1)).not.toEqual(shuffled(files, 2));
  });
  it('reads the chunk size and seed from the env', () => {
    expect(chunkFiles({})).toBe(40);
    expect(chunkFiles({ VIBEM_TEST_CHUNK_FILES: '25' })).toBe(25);
    expect(() => chunkFiles({ VIBEM_TEST_CHUNK_FILES: '0' })).toThrow(/positive integer/);
    expect(shuffleSeed({})).toBeUndefined();
    expect(shuffleSeed({ VIBEM_TEST_SHUFFLE: '42' })).toBe(42);
    expect(() => shuffleSeed({ VIBEM_TEST_SHUFFLE: 'x' })).toThrow(/integer seed/);
  });
});
