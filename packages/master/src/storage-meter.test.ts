// Data dir size for Settings › About (task VM-26): walk, cache, caps, symlinks not followed, missing dir.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StorageMeter } from './storage-meter.js';

let dir: string;
let outside: string;
const statfs = () => ({ total_bytes: 1000, free_bytes: 400 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-storage-'));
  outside = mkdtempSync(join(tmpdir(), 'vibem-storage-out-'));
  mkdirSync(join(dir, 'artifacts', 'a'), { recursive: true });
  writeFileSync(join(dir, 'vibemachine.db'), Buffer.alloc(1000));
  writeFileSync(join(dir, 'artifacts', 'a', 'x.bin'), Buffer.alloc(250));
  writeFileSync(join(outside, 'big.bin'), Buffer.alloc(100_000));
  symlinkSync(outside, join(dir, 'link'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('StorageMeter (VM-26)', () => {
  it('sums the files under the data dir without following symlinks; reports the disk', async () => {
    const m = await new StorageMeter({ dataDir: dir, statfs }).read();
    expect(m).toMatchObject({ data_dir: dir, files: 3, truncated: false, error: null, disk: statfs() });
    // 1000 + 250 + the link itself (a few bytes), never the 100 kB behind it.
    expect(m.bytes).toBeGreaterThanOrEqual(1250);
    expect(m.bytes).toBeLessThan(2000);
    expect(m.measured_at).not.toBeNull();
  });

  it('reuses a fresh measurement, measures again after the ttl', async () => {
    let t = 0;
    const meter = new StorageMeter({ dataDir: dir, statfs, ttlMs: 1000, now: () => t });
    const first = await meter.read();
    writeFileSync(join(dir, 'more.bin'), Buffer.alloc(5000));
    t = 500;
    expect((await meter.read()).bytes).toBe(first.bytes);
    t = 2000;
    expect((await meter.read()).bytes).toBe(first.bytes! + 5000);
  });

  it('stops at the entry cap and says the size is a lower bound', async () => {
    const m = await new StorageMeter({ dataDir: dir, statfs, maxEntries: 2 }).read();
    expect(m.truncated).toBe(true);
    expect(m.files).toBeLessThanOrEqual(2);
  });

  it('a missing data dir is an error, not a size', async () => {
    const m = await new StorageMeter({
      dataDir: join(dir, 'nope'),
      statfs: () => {
        throw new Error('x');
      },
    }).read();
    expect(m).toMatchObject({ bytes: null, measured_at: null, disk: null, error: 'cannot read the data dir: ENOENT' });
  });
});
