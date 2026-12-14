/**
 * Where the git read proxy holds a fetch's pack while it reads it from the upstream (VM-1716, VM-1917): the first
 * {@link PACK_SPOOL_MEMORY_BYTES} in memory, the rest in a private temp file, so concurrent clones of a big repo (three
 * runs cloning a 58 MiB pack at once on the steamdeck incident) cost the master a few MiB each instead of the whole pack
 * each. The file goes once the pack was sent, retried or given up.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, rmSync, type WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';

/** Bytes of a pack the proxy keeps in memory; the rest goes to the spool file. */
export const PACK_SPOOL_MEMORY_BYTES = 4 << 20;

export class PackSpool {
  private readonly mem: Buffer[] = [];
  private memBytes = 0;
  private file: { path: string; out: WriteStream } | undefined;
  private fileBytes = 0;
  private gone = false;

  constructor(
    private readonly dir: string = join(tmpdir(), 'vibem-git-proxy'),
    private readonly memoryBytes: number = PACK_SPOOL_MEMORY_BYTES,
  ) {}

  /** Bytes held (memory and file). */
  get size(): number {
    return this.memBytes + this.fileBytes;
  }

  /** Bytes held in memory (tests: bounded by the memory budget). */
  get inMemory(): number {
    return this.memBytes;
  }

  /** The spool file, while there is one. */
  get path(): string | undefined {
    return this.file?.path;
  }

  /** Adds a chunk; false = the file is behind, wait for `drain` before the next one (backpressure). */
  write(chunk: Buffer): boolean {
    if (this.gone) return true;
    if (!this.file && this.memBytes + chunk.length <= this.memoryBytes) {
      this.mem.push(chunk);
      this.memBytes += chunk.length;
      return true;
    }
    if (!this.file) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const path = join(this.dir, `pack-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
      const out = createWriteStream(path, { mode: 0o600 });
      // A failed write surfaces when the spool is sent (the read fails); nothing else to do here.
      out.on('error', () => undefined);
      this.file = { path, out };
    }
    this.fileBytes += chunk.length;
    return this.file.out.write(chunk);
  }

  /** Called once the file took what it was behind on. */
  onDrain(cb: () => void): void {
    if (this.file) this.file.out.once('drain', cb);
    else cb();
  }

  /**
   * Writes everything held to `to` (never ends it), in order: the memory part, then the file. `sent` counts the bytes;
   * resolves false when `to` went away or the file could not be read.
   */
  async drainTo(to: Writable, sent: (n: number) => void = () => undefined): Promise<boolean> {
    for (const c of this.mem.splice(0)) {
      if (to.destroyed) return false;
      sent(c.length);
      if (!to.write(c)) await waitDrain(to);
    }
    this.memBytes = 0;
    const file = this.file;
    if (!file) return !to.destroyed;
    await new Promise<void>((resolve, reject) => {
      if (file.out.writableFinished) return resolve();
      file.out.end(() => resolve());
      file.out.once('error', reject);
    }).catch(() => undefined);
    const input = createReadStream(file.path);
    try {
      for await (const c of input as AsyncIterable<Buffer>) {
        if (to.destroyed) return false;
        sent(c.length);
        if (!to.write(c)) await waitDrain(to);
      }
    } catch {
      return false;
    } finally {
      input.destroy();
    }
    return !to.destroyed;
  }

  /** Drops what is held and removes the file. Safe to call more than once. */
  discard(): void {
    this.gone = true;
    this.mem.length = 0;
    this.memBytes = 0;
    const file = this.file;
    this.file = undefined;
    this.fileBytes = 0;
    if (!file) return;
    // The file is opened asynchronously: removed now and again once the stream closed (it may create it later).
    const remove = () => rmSync(file.path, { force: true });
    if (!file.out.closed) file.out.once('close', remove);
    file.out.destroy();
    remove();
  }
}

function waitDrain(to: Writable): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      to.off('drain', done);
      to.off('close', done);
      resolve();
    };
    to.once('drain', done);
    to.once('close', done);
  });
}
