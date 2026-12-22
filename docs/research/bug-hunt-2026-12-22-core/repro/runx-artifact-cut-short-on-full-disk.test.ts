/**
 * VM-2222: an artifact uploaded while the disk runs full is stored cut short, and the upload answers success with the
 * full size and checksum. LocalArtifactStore.put (artifacts/local-store.ts) ignores how many bytes `fh.write` took: the
 * kernel writes what still fits and reports that count, and only the next write fails with ENOSPC.
 * Expected: put() fails and removes the partial file, as its catch block does for every other error (header comment:
 * "aborts the write and removes the partial file"). RLIMIT_FSIZE (`ulimit -f`) stands in for the full disk: the kernel
 * shortens the write that crosses it in the same way.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const STORE = resolve(import.meta.dirname, '../../../../packages/master/src/artifacts/local-store.ts');
const SIZE = 300 * 1024;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runx-art-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Stores one 300 KiB artifact in a process whose files may grow to `kib` KiB. */
function put(kib: number | 'unlimited'): { stored?: { size: number }; on_disk?: number; error?: string } {
  const script = join(dir, 'put.mjs');
  writeFileSync(
    script,
    `import { statSync } from 'node:fs';
     const { LocalArtifactStore } = await import(${JSON.stringify(STORE)});
     const store = new LocalArtifactStore(process.argv[2], { maxBytes: 10_000_000 });
     try {
       const stored = await store.put({ data: Buffer.alloc(${SIZE}, 'x') });
       console.log(JSON.stringify({ stored, on_disk: statSync(process.argv[2] + '/' + stored.storeRef).size }));
     } catch (err) {
       console.log(JSON.stringify({ error: String(err.message) }));
     }`,
  );
  const cmd = `ulimit -f ${kib}; exec "$0" --no-warnings --experimental-transform-types "$1" "$2"`;
  const out = execFileSync('bash', ['-c', cmd, process.execPath, script, join(dir, 'store')], { encoding: 'utf8' });
  return JSON.parse(out) as ReturnType<typeof put>;
}

it('control: with room the whole artifact is on disk', () => {
  expect(put('unlimited')).toMatchObject({ stored: { size: SIZE }, on_disk: SIZE });
});

it('an artifact that does not fit fails instead of being stored cut short', () => {
  const r = put(100);
  expect(r).toEqual({ error: expect.any(String) as string });
});
