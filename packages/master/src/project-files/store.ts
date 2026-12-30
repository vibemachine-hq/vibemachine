/**
 * The files of project files on the master's disk (SPEC §17.46): `<root>/<project>/blobs/<aa>/<sha256>` (complete,
 * checked content) and `<root>/<project>/uploads/<id>` (pieces that arrived so far).
 */
import { createHash, type Hash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  type ReadStream,
} from 'node:fs';
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Raised when a piece carries more than the announced size. */
export class PieceTooLong extends Error {}

/** `#!`, ELF or Mach-O (a universal binary's magic is also Java's: its next word counts architectures, below 40). */
export function looksExecutable(head: Buffer): boolean {
  if (head.length >= 2 && head[0] === 0x23 && head[1] === 0x21) return true;
  if (head.length < 8) return false;
  const magic = head.readUInt32BE(0);
  if (
    magic === 0x7f454c46 ||
    magic === 0xcefaedfe ||
    magic === 0xcffaedfe ||
    magic === 0xfeedface ||
    magic === 0xfeedfacf
  )
    return true;
  return (magic === 0xcafebabe || magic === 0xcafebabf) && head.readUInt32BE(4) < 40;
}

export class ProjectFileStore {
  /** Running hash of uploads that went on without a break, so a finished file is not read again. */
  private readonly hashes = new Map<string, { hash: Hash; at: number }>();

  constructor(
    readonly root: string,
    private readonly free: (path: string) => number = (path) => {
      const s = statfsSync(path);
      return s.bavail * s.bsize;
    },
  ) {}

  /** Free bytes on the disk; null = the file system does not tell. */
  freeBytes(): number | null {
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      return this.free(this.root);
    } catch {
      return null;
    }
  }

  blob(projectId: string, sha256: string): string {
    return join(this.root, projectId, 'blobs', sha256.slice(0, 2), sha256);
  }

  private part(projectId: string, id: string): string {
    return join(this.root, projectId, 'uploads', id);
  }

  has(projectId: string, sha256: string): boolean {
    return existsSync(this.blob(projectId, sha256));
  }

  read(projectId: string, sha256: string, range: { start: number; end: number }): ReadStream {
    return createReadStream(this.blob(projectId, sha256), range);
  }

  /** Bytes of the upload that are on the disk. */
  received(projectId: string, id: string): number {
    try {
      return statSync(this.part(projectId, id)).size;
    } catch {
      return 0;
    }
  }

  /**
   * Appends `data` at `offset`, up to `size` in total. What arrived before the stream broke stays. Returns the new
   * length.
   */
  async append(
    projectId: string,
    id: string,
    input: { offset: number; size: number; data: AsyncIterable<Uint8Array>; signal: AbortSignal },
  ): Promise<number> {
    const file = this.part(projectId, id);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const known = this.hashes.get(id);
    this.hashes.delete(id);
    const hash = input.offset === 0 ? createHash('sha256') : known?.at === input.offset ? known.hash : null;
    let at = input.offset;
    const fh = await open(file, 'a', 0o600);
    try {
      for await (const chunk of input.data) {
        if (input.signal.aborted) break;
        if (at + chunk.length > input.size) throw new PieceTooLong();
        for (let done = 0; done < chunk.length;) {
          done += (await fh.write(chunk, done, chunk.length - done)).bytesWritten;
        }
        hash?.update(chunk);
        at += chunk.length;
      }
      if (at === input.size) await fh.sync();
    } finally {
      await fh.close();
      if (hash) this.hashes.set(id, { hash, at });
    }
    return at;
  }

  /** The sha256 of a complete upload, and whether its first bytes are a program's. */
  async inspect(projectId: string, id: string, size: number): Promise<{ sha256: string; executable: boolean }> {
    const file = this.part(projectId, id);
    const known = this.hashes.get(id);
    this.hashes.delete(id);
    let hash = known?.at === size ? known.hash : null;
    if (!hash) {
      hash = createHash('sha256');
      for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
    }
    const fh = await open(file, 'r');
    try {
      const head = Buffer.alloc(8);
      const { bytesRead } = await fh.read(head, 0, 8, 0);
      return { sha256: hash.digest('hex'), executable: looksExecutable(head.subarray(0, bytesRead)) };
    } finally {
      await fh.close();
    }
  }

  /** Makes a complete upload the content `sha256` (at once: a rename). */
  commit(projectId: string, id: string, sha256: string): void {
    const to = this.blob(projectId, sha256);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    renameSync(this.part(projectId, id), to);
  }

  drop(projectId: string, id: string): void {
    this.hashes.delete(id);
    rmSync(this.part(projectId, id), { force: true });
  }

  /** Deletes content; the name goes at once, the space with it. */
  async remove(projectId: string, sha256: string): Promise<void> {
    await rm(this.blob(projectId, sha256), { force: true });
  }

  removeProject(projectId: string): Promise<void> {
    return rm(join(this.root, projectId), { recursive: true, force: true });
  }

  /** Files on the disk the database does not know (a crash between the two), older than `before`. */
  async *strays(
    before: number,
    known: { upload(projectId: string, id: string): boolean; content(projectId: string, sha256: string): boolean },
  ): AsyncIterable<string> {
    const names = (dir: string) => readdir(dir).catch(() => [] as string[]);
    const old = async (file: string) => ((await stat(file).catch(() => null))?.mtimeMs ?? Infinity) < before;
    for (const project of await names(this.root)) {
      const uploads = join(this.root, project, 'uploads');
      for (const id of await names(uploads))
        if (!known.upload(project, id) && (await old(join(uploads, id)))) yield join(uploads, id);
      const blobs = join(this.root, project, 'blobs');
      for (const aa of await names(blobs))
        for (const sha of await names(join(blobs, aa)))
          if (!known.content(project, sha) && (await old(join(blobs, aa, sha))) && !known.content(project, sha))
            yield join(blobs, aa, sha);
    }
  }
}
