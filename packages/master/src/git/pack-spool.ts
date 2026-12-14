/**
 * Where the git read proxy holds a fetch's pack while it reads it from the upstream (VM-1716, VM-1917): the first
 * {@link PACK_SPOOL_MEMORY_BYTES} in memory, the rest in a private temp file, so concurrent clones of a big repo (three
 * runs cloning a 58 MiB pack at once on the steamdeck incident) cost the master a few MiB each instead of the whole pack
 * each. The file goes once the pack was sent, retried or given up.
 * A failed file write (a full disk, VM-1971) is never a short pack: the spool records the first error, tells its
 * `onError` listeners, wakes a paused writer (`onDrain`), and `finish`/`drainTo` report it, so the proxy retries the
 * fetch while nothing went to the client and cuts the answer otherwise.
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
  private failed: Error | undefined;
  private readonly errorListeners: ((err: Error) => void)[] = [];
  private finishing: Promise<Error | undefined> | undefined;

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

  /** The first error of the spool file (VM-1971); what it held is incomplete then. */
  get error(): Error | undefined {
    return this.failed;
  }

  /** Calls `cb` once the spool file fails (at once, asynchronously, when it failed already). */
  onError(cb: (err: Error) => void): void {
    const failed = this.failed;
    if (failed) queueMicrotask(() => cb(failed));
    else this.errorListeners.push(cb);
  }

  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = err;
    for (const cb of this.errorListeners.splice(0)) cb(err);
  }

  /** Adds a chunk; false = the file is behind, wait for `drain` before the next one (backpressure). */
  write(chunk: Buffer): boolean {
    // A failed spool takes nothing more (its error was reported): no backpressure to wait for.
    if (this.gone || this.failed) return true;
    if (!this.file && this.memBytes + chunk.length <= this.memoryBytes) {
      this.mem.push(chunk);
      this.memBytes += chunk.length;
      return true;
    }
    if (!this.file) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const path = join(this.dir, `pack-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
      const out = createWriteStream(path, { mode: 0o600 });
      out.on('error', (err) => this.fail(err));
      this.file = { path, out };
    }
    this.fileBytes += chunk.length;
    return this.file.out.write(chunk);
  }

  /** Called once the file took what it was behind on, or failed (then {@link error} is set): never left waiting. */
  onDrain(cb: () => void): void {
    const out = this.file?.out;
    if (!out || this.failed || out.destroyed) return cb();
    const done = () => {
      out.off('drain', done);
      out.off('close', done);
      cb();
    };
    out.once('drain', done);
    // An error destroys the stream: 'close' follows it, 'drain' never comes.
    out.once('close', done);
  }

  /**
   * Flushes and closes the spool file: resolves the spool's error (VM-1971), undefined when everything held is on disk.
   * Safe to call more than once.
   */
  finish(): Promise<Error | undefined> {
    const out = this.file?.out;
    if (!out) return Promise.resolve(this.failed);
    this.finishing ??= new Promise<Error | undefined>((resolve) => {
      if (this.failed || out.destroyed) return resolve(this.failed ?? new Error('the pack spool file was closed'));
      if (out.writableFinished) return resolve(undefined);
      const done = () => {
        out.off('finish', done);
        out.off('close', done);
        resolve(this.failed ?? (out.writableFinished ? undefined : new Error('the pack spool file was closed')));
      };
      out.once('finish', done);
      out.once('close', done);
      out.end();
    });
    return this.finishing;
  }

  /**
   * Writes everything held to `to` (never ends it), in order: the memory part, then the file. `sent` counts the bytes;
   * resolves false when `to` went away, the file could not be written or read, or it gave back fewer bytes than went in
   * (VM-1971: a short pack is never a complete one). Nothing of the file is sent when its write failed.
   */
  async drainTo(to: Writable, sent: (n: number) => void = () => undefined): Promise<boolean> {
    if (this.file && (await this.finish())) return false;
    for (const c of this.mem.splice(0)) {
      if (to.destroyed) return false;
      sent(c.length);
      if (!to.write(c)) await waitDrain(to);
    }
    this.memBytes = 0;
    const file = this.file;
    if (!file) return !to.destroyed;
    const expected = this.fileBytes;
    let read = 0;
    const input = createReadStream(file.path);
    try {
      for await (const c of input as AsyncIterable<Buffer>) {
        if (to.destroyed) return false;
        read += c.length;
        sent(c.length);
        if (!to.write(c)) await waitDrain(to);
      }
    } catch (err) {
      this.fail(err as Error);
      return false;
    } finally {
      input.destroy();
    }
    if (read !== expected) {
      this.fail(new Error(`the pack spool file gave back ${read} of ${expected} bytes`));
      return false;
    }
    return !to.destroyed;
  }

  /** Drops what is held and removes the file. Safe to call more than once. */
  discard(): void {
    this.gone = true;
    this.errorListeners.length = 0;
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
