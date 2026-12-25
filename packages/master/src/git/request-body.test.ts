import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dropRest, readBody } from './request-body.js';

const MiB = 1 << 20;
const data = randomBytes(5 * MiB + 123);
const pieces = (b: Buffer, n = 64 << 10) =>
  Array.from({ length: Math.ceil(b.length / n) }, (_, i) => b.subarray(i * n, (i + 1) * n));
const stream = (b: Buffer, n?: number) => Readable.from(pieces(b, n));

afterEach(() => vi.restoreAllMocks());

describe('readBody (VM-2867)', () => {
  it('holds a large body once: no chunk is kept and the buffers together are hardly more than the limit', async () => {
    const alloc = vi.spyOn(Buffer, 'allocUnsafeSlow');
    // Every chunk arrives in the same memory: one kept for later would show the last chunk's bytes.
    async function* reused() {
      const chunk = Buffer.alloc(64 << 10);
      for (const p of pieces(data)) yield chunk.subarray(0, p.copy(chunk));
    }
    const read = await readBody(reused(), 8 * MiB);
    expect(read).toMatchObject({ size: data.length, over: false });
    expect(read.body.equals(data)).toBe(true);
    expect(alloc.mock.calls.reduce((n, [size]) => n + size, 0)).toBeLessThanOrEqual(9 * MiB);
  });

  it('takes a known length at once', async () => {
    const alloc = vi.spyOn(Buffer, 'allocUnsafeSlow');
    const read = await readBody(stream(data), 8 * MiB, { length: String(data.length) });
    expect(read.body.equals(data)).toBe(true);
    expect(alloc.mock.calls).toEqual([[data.length]]);
  });

  it('grows in steps where the system refuses a buffer of the whole limit', async () => {
    const real = Buffer.allocUnsafeSlow;
    vi.spyOn(Buffer, 'allocUnsafeSlow').mockImplementation((size) => {
      if (size > 16 * MiB) throw new RangeError('Array buffer allocation failed');
      return real(size);
    });
    const read = await readBody(stream(data), 1024 * MiB);
    expect(read.body.equals(data)).toBe(true);
  });

  it('stops over the limit with the first bytes, and takes a body of exactly the limit', async () => {
    const over = await readBody(stream(data), 2 * MiB + 5);
    expect(over.over).toBe(true);
    expect(over.body.equals(data.subarray(0, MiB))).toBe(true);
    expect(over.body.buffer.byteLength).toBeLessThanOrEqual(MiB); // the large buffer is let go
    expect(over.size).toBeLessThan(3 * MiB);
    expect(await readBody(stream(data), data.length)).toMatchObject({ over: false, size: data.length });
  });

  it('inflates a gzip body as it arrives; the limit counts inflated bytes', async () => {
    const read = await readBody(stream(gzipSync(data)), 8 * MiB, { gzip: true, length: '10' });
    expect(read.body.equals(data)).toBe(true);
    const bomb = await readBody(stream(gzipSync(Buffer.alloc(32 * MiB))), MiB, { gzip: true });
    expect(bomb.over).toBe(true);
    expect(bomb.body.length).toBe(MiB);
    expect(bomb.size).toBeLessThan(2 * MiB);
  });

  it('rejects a cut or invalid gzip body and a stream that fails', async () => {
    const zipped = gzipSync(data);
    await expect(readBody(stream(zipped.subarray(0, 100_000)), 8 * MiB, { gzip: true })).rejects.toThrow();
    await expect(readBody(stream(data), 8 * MiB, { gzip: true })).rejects.toThrow();
    for (const gzip of [false, true]) {
      const cut = Readable.from(
        (async function* () {
          yield zipped.subarray(0, 1000);
          throw new Error('aborted');
        })(),
      );
      await expect(readBody(cut, 8 * MiB, { gzip })).rejects.toThrow('aborted');
    }
  });

  it('keeps only the first bytes when asked, and reads the rest', async () => {
    const read = await readBody(stream(data), 8 * MiB, { keep: 1000 });
    expect(read).toMatchObject({ size: data.length, over: false });
    expect(read.body.equals(data.subarray(0, 1000))).toBe(true);
  });

  it('leaves the rest of a body over the limit in the stream, to be dropped up to a bound (VM-2958)', async () => {
    for (const gzip of [false, true]) {
      const body = gzip ? gzipSync(data) : data;
      const all = stream(body);
      expect((await readBody(all, MiB, { gzip })).over).toBe(true);
      expect(all.destroyed).toBe(false);
      expect(await dropRest(all, 8 * MiB)).toBe(true);
      expect(all.readableEnded).toBe(true);
      const more = stream(body);
      await readBody(more, MiB, { gzip });
      expect(await dropRest(more, MiB)).toBe(false);
    }
  });

  it('no stream is an empty body', async () => {
    expect(await readBody(undefined, 10)).toEqual({ body: Buffer.alloc(0), size: 0, over: false });
  });
});
