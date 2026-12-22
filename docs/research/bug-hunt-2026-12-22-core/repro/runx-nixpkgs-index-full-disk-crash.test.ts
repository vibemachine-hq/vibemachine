/**
 * VM-2222: indexing nixpkgs on a full disk ends the whole master. writeIndex (packages/nixpkgs.ts) writes the index
 * through a createWriteStream without an 'error' listener, so ENOSPC is an uncaught exception and not a failed job.
 * Expected: the nixpkgs_index job fails with the error (the function's own catch block removes the partial file; SPEC
 * §17.32: search and preview are jobs). /dev/full stands in for the full disk: every write to it answers ENOSPC.
 * The same gap: the redacted copy of an uploaded text file (redactFile, runs/attachments.ts). It is opened exclusively,
 * so /dev/full cannot stand in; a directory that is missing gives an error on the same stream.
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../../packages/shared/src/index.js';
import { writeIndex } from '../../../../packages/master/src/packages/nixpkgs.js';
import { validateAttachments } from '../../../../packages/master/src/runs/attachments.js';

let dir: string;
let before: NodeJS.UncaughtExceptionListener[];
let uncaught: Error[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runx-nix-'));
  uncaught = [];
  before = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', (err) => uncaught.push(err));
});
afterEach(() => {
  process.removeAllListeners('uncaughtException');
  for (const l of before) process.on('uncaughtException', l);
  rmSync(dir, { recursive: true, force: true });
});

async function* packages(): AsyncIterable<Uint8Array> {
  yield Buffer.from('{"version":2,"packages":{"hello":{"version":"2.12","meta":{"description":"A program"}}}}');
}

it('control: the index is written on a disk with room', async () => {
  await expect(writeIndex(packages(), join(dir, 'index-a.tsv'))).resolves.toBe(1);
  expect(uncaught).toEqual([]);
});

it('a full disk fails the index job and does not end the master', async () => {
  const file = join(dir, 'index-b.tsv');
  symlinkSync('/dev/full', `${file}.tmp-${process.pid}`);
  await expect(writeIndex(packages(), file)).rejects.toThrow(/ENOSPC/);
  await new Promise((r) => setImmediate(r));
  expect(uncaught.map((e) => e.message)).toEqual([]);
});

/** A message with an uploaded log whose redacted copy goes to `copy`. */
const attach = (copy: string) => {
  const file = join(dir, 'upload');
  writeFileSync(file, 'a log line\n'.repeat(100));
  return validateAttachments(
    [{ name: 'build.log', mime: 'text/plain', upload_id: 'u' } as never],
    DEFAULT_CONFIG.attachments,
    (text) => text.replace('a log', '[REDACTED]'),
    new Date(),
    { upload: () => ({ file, size: 1100 }), tempPath: () => Promise.resolve(copy) },
  );
};

it('control: an uploaded log is attached on a disk with room', async () => {
  await expect(attach(join(dir, 'copy'))).resolves.toMatchObject([{ redacted: true }]);
  expect(uncaught).toEqual([]);
});

it('a redacted copy that cannot be written fails the message and does not end the master', async () => {
  await expect(attach(join(dir, 'missing', 'copy'))).rejects.toThrow();
  await new Promise((r) => setImmediate(r));
  expect(uncaught.map((e) => e.message)).toEqual([]);
});
