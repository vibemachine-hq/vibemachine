// Bug 201: `vibem … | head` must not die with an unhandled EPIPE stack trace.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { processIO, quietOnEpipe } from './io.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

describe('quietOnEpipe (task 201)', () => {
  it('exits 0 on EPIPE and rethrows other stream errors', () => {
    const stream = new EventEmitter();
    const codes: number[] = [];
    quietOnEpipe(stream as never, (c) => codes.push(c));
    stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(codes).toEqual([0]);
    expect(() => stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' }))).toThrow('boom');
  });

  // The built bin (skipped before the first build): its help is longer than one line, the reader closes after one.
  it.skipIf(!existsSync(bin))('the built bin stops quietly when the reader closes the pipe', async () => {
    const child = spawn(process.execPath, [bin, 'help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.stdout.once('data', () => child.stdout.destroy());
    const code = await new Promise<number | null>((resolve) => child.on('close', (c) => resolve(c)));
    expect(stderr).not.toMatch(/EPIPE|Unhandled/);
    expect([0, 141]).toContain(code);
  });
});

/** Runs `fn` while one `write()` of a file takes only half of its bytes, as on a disk that runs full. */
async function withShortWrites(dir: string, fn: () => Promise<void>): Promise<void> {
  const fh = await open(join(dir, 'probe'), 'w');
  const proto = Object.getPrototypeOf(fh) as { write: (data: Uint8Array) => Promise<unknown> };
  await fh.close();
  const write = proto.write;
  proto.write = function (data) {
    return write.call(this, data.subarray(0, data.byteLength >> 1));
  };
  try {
    await fn();
  } finally {
    proto.write = write;
  }
}

describe('writeStream', () => {
  it('a write that takes only a part of a chunk does not cut the download short (VM-2442)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-io-'));
    try {
      const data = Buffer.alloc(300_000, 'x');
      const io = await processIO();
      const body = (async function* () {
        yield await Promise.resolve(data);
      })();
      await withShortWrites(dir, async () => {
        expect(await io.writeStream!(join(dir, 'out'), body)).toBe(data.length);
      });
      expect((await readFile(join(dir, 'out'))).length).toBe(data.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
