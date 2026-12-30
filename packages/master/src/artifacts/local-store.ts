/**
 * `ArtifactStore` on the master's file system (SPEC §17.5, task 155): `<root>/<yyyy-mm>/<uuid>` (0600, dirs 0700).
 * Content is streamed to a temporary file while its sha256 and size are computed; more than `maxBytes` or a failed
 * write (a full disk) aborts it and removes the partial file. The directory is created on the first write.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ArtifactPut, ArtifactStore, ByteRange, StoredArtifact } from '@vibem/shared';

/** Thrown when the content exceeds the store's (or the caller's) byte limit. */
export class ArtifactTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`artifact exceeds ${limit} bytes`);
    this.name = 'ArtifactTooLargeError';
  }
}

export class LocalArtifactStore implements ArtifactStore {
  readonly name = 'local';
  readonly capabilities: { maxBytes: number; signedUrls: boolean; ranges: boolean };
  private readonly root: string;

  constructor(root: string, opts: { maxBytes: number; now?: () => Date }) {
    this.root = resolve(root);
    this.capabilities = { maxBytes: opts.maxBytes, signedUrls: false, ranges: true };
    this.now = opts.now ?? (() => new Date());
  }

  private readonly now: () => Date;

  async put(input: ArtifactPut): Promise<StoredArtifact> {
    const limit = Math.min(input.maxBytes ?? Infinity, this.capabilities.maxBytes);
    const ref = `${this.now().toISOString().slice(0, 7)}/${randomUUID()}`;
    const path = this.path(ref);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.part`;
    const hash = createHash('sha256');
    let size = 0;
    const fh = await open(tmp, 'wx', 0o600);
    try {
      const chunks = input.data instanceof Uint8Array ? [input.data] : input.data;
      for await (const chunk of chunks) {
        size += chunk.byteLength;
        if (size > limit) throw new ArtifactTooLargeError(limit);
        hash.update(chunk);
        // Not write(): on a disk running full it may take only a part of the chunk and report no error (VM-2442).
        await fh.appendFile(chunk);
      }
      await fh.close();
      await rename(tmp, path);
    } catch (err) {
      await fh.close().catch(() => undefined);
      await rm(tmp, { force: true });
      throw err;
    }
    return { storeRef: ref, size, sha256: hash.digest('hex') };
  }

  async get(storeRef: string, range?: ByteRange): Promise<AsyncIterable<Uint8Array> | null> {
    const path = this.path(storeRef);
    const st = await stat(path).catch(() => null);
    return st?.isFile() ? createReadStream(path, range) : null;
  }

  async delete(storeRef: string): Promise<boolean> {
    const path = this.path(storeRef);
    const existed = (await stat(path).catch(() => null)) !== null;
    await rm(path, { force: true });
    return existed;
  }

  /** Absolute path of a reference; refuses anything that would leave the root. */
  private path(ref: string): string {
    const p = resolve(this.root, ref);
    const rel = relative(this.root, p);
    if (!/^\d{4}-\d{2}[/\\][0-9a-f-]{36}$/.test(rel) || rel.startsWith(`..${sep}`)) {
      throw new Error(`invalid artifact reference ${ref}`);
    }
    return join(this.root, rel);
  }
}
