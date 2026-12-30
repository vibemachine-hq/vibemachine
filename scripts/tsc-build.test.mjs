// scripts/tsc-build.mjs gives tsc enough heap on machines where Node's default is too small (VM-3131).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), 'tsc-build.mjs');

describe('tsc-build heap (VM-3131)', () => {
  let dir;
  let preload;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-tsc-build-'));
    preload = join(dir, 'heap.cjs');
    // Loaded into the script and its tsc child: only the child reports its heap limit.
    writeFileSync(
      preload,
      `if (/bin.tsc$/.test(process.argv[1])) {
        console.log('heap=' + Math.round(require('v8').getHeapStatistics().heap_size_limit / 1048576));
      }`,
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const heapOf = (options = '') => {
    const out = execFileSync(process.execPath, [SCRIPT, '--version'], {
      env: { ...process.env, VIBEM_BUILD_NOCHECK: '', NODE_OPTIONS: `--require ${preload} ${options}` },
      encoding: 'utf8',
    });
    return Number(/heap=(\d+)/.exec(out)?.[1]);
  };

  it('raises a small default limit', () => {
    expect(heapOf()).toBeGreaterThanOrEqual(3584);
  });

  it.each(['--max-old-space-size=512', '--max_old_space_size=512'])(
    'keeps the limit of NODE_OPTIONS (%s)',
    (option) => {
      expect(heapOf(option)).toBeLessThan(1024);
    },
  );
});
