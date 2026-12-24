// The git read proxy's pack spool (VM-1917): a few MiB in memory, the rest in a private temp file that goes afterwards.
import { existsSync, mkdtempSync, readdirSync, statSync, truncateSync, writeFileSync, WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PackSpool, pipeWindowed, TRANSFER_WINDOW_BYTES } from './pack-spool.js';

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

/** The next `times` writes of a spool file fail like a full disk (VM-1971). */
function diskFull(times = 1) {
  const spy = vi.spyOn(WriteStream.prototype, '_write');
  for (let i = 0; i < times; i++) {
    spy.mockImplementationOnce((_chunk, _encoding, cb: (err?: Error | null) => void) => {
      cb(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
    });
  }
  return spy;
}

afterEach(() => {
  vi.restoreAllMocks();
});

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

  it('a failed file write is reported, never drained as a complete pack, and the file goes (VM-1971)', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vibem-spool-')), 'spool');
    const write = diskFull();
    const spool = new PackSpool(dir, 1);
    const errors: string[] = [];
    spool.onError((err) => errors.push(err.message));
    spool.write(Buffer.from('a'));
    spool.write(Buffer.from('bc'));
    expect(spool.size).toBe(3);
    expect(await spool.finish()).toBeInstanceOf(Error);
    expect(write).toHaveBeenCalledOnce();
    expect(errors).toEqual([expect.stringContaining('ENOSPC')]);
    expect(spool.error?.message).toContain('ENOSPC');
    // Nothing at all is sent: not even the memory part of a pack that is short.
    expect(await collect(spool)).toEqual({ ok: false, body: Buffer.alloc(0), sent: 0 });
    // A late listener hears it too; later writes are taken without waiting.
    const late = await new Promise<Error>((resolve) => spool.onError(resolve));
    expect(late.message).toContain('ENOSPC');
    expect(spool.write(Buffer.from('d'))).toBe(true);
    spool.discard();
    await gone(dir);
  });

  it('a directory that cannot be created fails the spool like a failed write (VM-2281)', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'vibem-spool-')), 'file');
    writeFileSync(file, '');
    const spool = new PackSpool(join(file, 'spool'), 4);
    const errors: string[] = [];
    spool.onError((err) => errors.push(err.message));
    expect(spool.write(Buffer.from('0123'))).toBe(true);
    expect(spool.write(Buffer.from('45'))).toBe(true);
    expect(errors).toEqual([expect.stringContaining('ENOTDIR')]);
    await new Promise<void>((resolve) => spool.onDrain(resolve));
    expect((await spool.finish())?.message).toContain('ENOTDIR');
    // Not even the memory part: the pack is short.
    expect(await collect(spool)).toEqual({ ok: false, body: Buffer.alloc(0), sent: 0 });
    spool.discard();
  });

  it('a writer paused for backpressure is woken when the file fails, never left waiting (VM-1971)', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vibem-spool-')), 'spool');
    diskFull();
    const spool = new PackSpool(dir, 0);
    // Over the file stream's high-water mark: the writer has to wait.
    expect(spool.write(patterned(TRANSFER_WINDOW_BYTES))).toBe(false);
    await new Promise<void>((resolve) => spool.onDrain(resolve));
    expect(spool.error?.message).toContain('ENOSPC');
    // Already failed: at once.
    await new Promise<void>((resolve) => spool.onDrain(resolve));
    spool.discard();
    await gone(dir);
  });

  it('a spool file that gives back fewer bytes than went in is not a complete drain (VM-1971)', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vibem-spool-')), 'spool');
    const spool = new PackSpool(dir, 4);
    spool.write(Buffer.from('0123'));
    spool.write(patterned(10_000));
    expect(await spool.finish()).toBeUndefined();
    truncateSync(spool.path!, 100);
    const got = await collect(spool);
    expect(got.ok).toBe(false);
    expect(spool.error?.message).toBe('the pack spool file gave back 100 of 10000 bytes');
    spool.discard();
    await gone(dir);
  });
});

describe('transfer window (VM-2234)', () => {
  it('a slow event loop moves up to 2 MiB per turn: the source is paused only while that much waits', async () => {
    const chunk = patterned(64 << 10);
    let pauses = 0;
    const from = new Readable({ read: () => undefined });
    from.pause(); // the spooled part goes first
    const pause = from.pause.bind(from);
    from.pause = () => (pauses++, pause());
    const got: Buffer[] = [];
    let release: (() => void) | undefined;
    // A client that takes nothing until it is released.
    const to = new Writable({
      write: (c: Buffer, _enc, cb) => {
        got.push(c);
        if (release) return void cb();
        release = cb;
      },
    });
    pipeWindowed(from, to);
    const sent = 48; // 3 MiB
    for (let i = 0; i < sent; i++) from.push(chunk);
    from.push(null);
    await vi.waitFor(() => expect(pauses).toBe(1));
    expect(to.writableLength).toBe(TRANSFER_WINDOW_BYTES);
    release!();
    await new Promise<void>((resolve) => to.once('finish', resolve));
    expect(Buffer.concat(got).equals(Buffer.concat(Array.from({ length: sent }, () => chunk)))).toBe(true);
  });
});
