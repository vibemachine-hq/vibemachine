// The git read proxy's pack spool (VM-1917): a few MiB in memory, the rest in a private temp file that goes afterwards.
import { existsSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PackSpool } from './pack-spool.js';

const patterned = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + (i >> 11)) & 255));

async function collect(spool: PackSpool): Promise<{ ok: boolean; body: Buffer; sent: number }> {
  const out = new PassThrough();
  const parts: Buffer[] = [];
  out.on('data', (c: Buffer) => parts.push(c));
  let sent = 0;
  const ok = await spool.drainTo(out, (n) => (sent += n));
  return { ok, body: Buffer.concat(parts), sent };
}

/** Waits (up to 2 s) until `dir` is empty: the file goes once its stream closed. */
async function gone(dir: string): Promise<void> {
  const end = Date.now() + 2000;
  while (readdirSync(dir).length > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  expect(readdirSync(dir)).toEqual([]);
}

describe('PackSpool (VM-1917)', () => {
  it('keeps at most its memory budget in memory and the rest in a 0600 file; sends both in order', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vibem-spool-')), 'spool');
    const spool = new PackSpool(dir, 1 << 20);
    const pack = patterned(9 << 20);
    for (let at = 0; at < pack.length; at += 64 << 10) {
      spool.write(pack.subarray(at, at + (64 << 10)));
      expect(spool.inMemory).toBeLessThanOrEqual(1 << 20);
    }
    expect(spool.size).toBe(pack.length);
    const file = spool.path!;
    const got = await collect(spool);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(got.ok).toBe(true);
    expect(got.sent).toBe(pack.length);
    expect(got.body.equals(pack)).toBe(true);
    spool.discard();
    await gone(dir);
  });

  it('a small pack never touches the disk', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vibem-spool-')), 'spool');
    const spool = new PackSpool(dir, 1 << 20);
    spool.write(Buffer.from('0008NAK\n'));
    expect(spool.path).toBeUndefined();
    expect((await collect(spool)).body.toString()).toBe('0008NAK\n');
    expect(existsSync(dir)).toBe(false);
  });

  it('discard drops a half-written spool and its file; later writes are ignored', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vibem-spool-')), 'spool');
    const spool = new PackSpool(dir, 1024);
    spool.write(patterned(4096));
    const file = spool.path!;
    spool.discard();
    spool.discard();
    spool.write(patterned(4096));
    expect(spool.size).toBe(0);
    await gone(dir);
    expect(existsSync(file)).toBe(false);
  });
});
