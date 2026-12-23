// VM-2222 (core bug hunt 2026-12-22): a directory that takes `du` longer than its time limit counts as empty. The node
// then reports 0 MB for its caches or workspaces, so neither the disk budget and its cleanup nor a run's disk quota
// ever apply, on exactly the machines with the most files and the slowest disks. Expected: DiskFs.du answers "0 when it
// does not exist", and only then. An unknown size is no measurement: metrics.ts then keeps the last finished one.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { hostDiskFs, measureDisk } from '../../../../packages/node/src/disk.js';

let dir: string;
const PATH = process.env.PATH;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-nodb-'));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'cache'));
  mkdirSync(join(dir, 'workspaces'));
});
afterEach(() => {
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true, force: true });
});

/** Usage as the heartbeat reports it with a `du` that needs `seconds` for 50 GB. */
async function usage(seconds: string) {
  writeFileSync(join(dir, 'bin', 'du'), `#!/bin/sh\nsleep ${seconds}\nprintf '52428800\\t%s\\n' "$2"\n`);
  chmodSync(join(dir, 'bin', 'du'), 0o755);
  process.env.PATH = `${join(dir, 'bin')}:${PATH}`;
  const none = { images: () => Promise.resolve([]), containers: () => Promise.resolve([]) };
  return measureDisk(
    { cache: join(dir, 'cache'), workspaces: join(dir, 'workspaces') },
    hostDiskFs(1000),
    { ...none, removeImage: () => Promise.resolve() },
  ).then(
    (r) => (r.total_mb >= 100_000 ? 'measured' : `reports ${r.total_mb} MB in use`),
    () => 'no measurement',
  );
}

it('control: a du that finishes in time', async () => {
  expect(await usage('0')).toBe('measured');
});

it('a du that does not finish in time is not taken for 0 MB', async () => {
  expect(await usage('3')).toBe('no measurement');
});
