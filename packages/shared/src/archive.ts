/**
 * `@vibem/shared/archive`: reads zip files that come from outside (Node only, no zod). The master unpacks uploaded
 * folders with it (VM-2833), the CLI the artifacts of a CI run (VM-3094). It only reads: where an entry may be written,
 * how much and whether links count is the caller's to check.
 */
import { createReadStream } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { crc32, createInflateRaw, inflateRawSync } from 'node:zlib';

export { globToRegExp } from './glob.js';

/** A damaged zip file; the message says what is wrong with it. */
export class ZipError extends Error {
  override readonly name = 'ZipError';
}

/** A path of an archive as messages show it. */
export const shownPath = (path: string) => JSON.stringify(path.length > 200 ? `${path.slice(0, 200)}…` : path);

/** A `.git` entry in any spelling git itself refuses (case, trailing dots or spaces, NTFS short name and streams). */
export const isDotGit = (segment: string) => /^(?:\.git|git~1)[ .]*(?::.*)?$/i.test(segment);

export const S_IFMT = 0o170000;
export const S_IFLNK = 0o120000;
export const S_IFREG = 0o100000;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** Names are UTF-8 in every current packer; other bytes are kept readable instead of refused. */
export function archiveText(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    return Buffer.from(bytes).toString('latin1');
  }
}

/** The central directory is held in memory (100 000 entries are about 10 MB). */
const ZIP_DIRECTORY_MAX = 64 * 1024 * 1024;

/** Reads at a position, as a `FileHandle` does; also what is not a local file can be read this way. */
export interface RandomRead {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

async function readAt(fh: RandomRead, at: number, length: number): Promise<Buffer> {
  const out = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(out, got, length - got, at + got);
    if (bytesRead === 0) throw new ZipError('it is shorter than its directory says');
    got += bytesRead;
  }
  return out;
}

const u64 = (b: Buffer, at: number): number => {
  const n = Number(b.readBigUInt64LE(at));
  if (!Number.isSafeInteger(n)) throw new ZipError('a zip64 number is out of range');
  return n;
};

/** The central directory: its bytes, where it starts and how many entries it claims. */
export async function zipDirectory(
  fh: RandomRead,
  fileSize: number,
  maxBytes = ZIP_DIRECTORY_MAX,
): Promise<{ data: Buffer; at: number; entries: number }> {
  const tailAt = Math.max(0, fileSize - (22 + 0xffff));
  const tail = await readAt(fh, tailAt, fileSize - tailAt);
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end === -1 || end + 22 > tail.length) throw new ZipError('the zip directory is missing');
  let entries = tail.readUInt16LE(end + 10);
  let size = tail.readUInt32LE(end + 12);
  let at = tail.readUInt32LE(end + 16);
  if (entries === 0xffff || size === 0xffffffff || at === 0xffffffff) {
    const locator = end - 20;
    if (locator >= 0 && tail.readUInt32LE(locator) === 0x07064b50) {
      const z = await readAt(fh, u64(tail, locator + 8), 56);
      if (z.readUInt32LE(0) !== 0x06064b50) throw new ZipError('the zip64 directory is missing');
      entries = u64(z, 32);
      size = u64(z, 40);
      at = u64(z, 48);
    }
  }
  if (size > maxBytes || at + size > fileSize) throw new ZipError('the zip directory is out of range');
  return { data: await readAt(fh, at, size), at, entries };
}

export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  packed: number;
  size: number;
  header: number;
  /** Unix mode; 0 when the packer stored none. */
  mode: number;
}

export function* zipEntries(data: Buffer): Generator<ZipEntry> {
  for (let at = 0; at < data.length;) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) return;
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const next = at + 46 + nameLength + extraLength + data.readUInt16LE(at + 32);
    if (next > data.length) throw new ZipError('the zip directory is cut off');
    const madeBy = data[at + 5]!;
    const e: ZipEntry = {
      // Old Windows packers separate folders with a backslash.
      name: archiveText(data.subarray(at + 46, at + 46 + nameLength)).replaceAll('\\', '/'),
      flags: data.readUInt16LE(at + 8),
      method: data.readUInt16LE(at + 10),
      crc: data.readUInt32LE(at + 16),
      packed: data.readUInt32LE(at + 20),
      size: data.readUInt32LE(at + 24),
      header: data.readUInt32LE(at + 42),
      mode: madeBy === 3 || madeBy === 19 ? data.readUInt16LE(at + 40) : 0,
    };
    const extra = data.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);
    for (let x = 0; x + 4 <= extra.length;) {
      const length = extra.readUInt16LE(x + 2);
      if (extra.readUInt16LE(x) === 1) {
        const field = extra.subarray(x + 4, x + 4 + length);
        let f = 0;
        const take = () => {
          if (f + 8 > field.length) throw new ZipError('a zip64 field is cut off');
          f += 8;
          return u64(field, f - 8);
        };
        if (e.size === 0xffffffff) e.size = take();
        if (e.packed === 0xffffffff) e.packed = take();
        if (e.header === 0xffffffff) e.header = take();
      }
      x += 4 + length;
    }
    yield e;
    at = next;
  }
}

/** The content of a small entry in memory, checked like {@link zipContent}; more than `maxBytes` is refused unread. */
export async function zipSmallContent(fh: RandomRead, e: ZipEntry, maxBytes: number): Promise<Buffer> {
  if (e.flags & 1 || (e.method !== 0 && e.method !== 8)) throw new ZipError(`${shownPath(e.name)} cannot be unpacked`);
  if (e.size > maxBytes || e.packed > maxBytes) throw new ZipError(`${shownPath(e.name)} is too large`);
  const local = await readAt(fh, e.header, 30);
  if (local.readUInt32LE(0) !== 0x04034b50) throw new ZipError(`${shownPath(e.name)} has no header`);
  const raw = await readAt(fh, e.header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), e.packed);
  const out = e.method === 8 ? inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size) }) : raw;
  if (out.length !== e.size || crc32(out) !== e.crc) {
    throw new ZipError(`${shownPath(e.name)} does not match its size and checksum`);
  }
  return out;
}

/** The content of an entry, checked against its size and checksum. */
export async function* zipContent(file: string, fh: FileHandle, fileSize: number, e: ZipEntry): AsyncGenerator<Buffer> {
  const local = await readAt(fh, e.header, 30);
  if (local.readUInt32LE(0) !== 0x04034b50) throw new ZipError(`${shownPath(e.name)} has no header`);
  const start = e.header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  if (start + e.packed > fileSize) throw new ZipError(`${shownPath(e.name)} is cut off`);
  let size = 0;
  let crc = 0;
  if (e.packed > 0) {
    const raw = createReadStream(file, { start, end: start + e.packed - 1 });
    const inflate = e.method === 8 ? createInflateRaw() : null;
    raw.on('error', (err) => inflate?.destroy(err));
    try {
      for await (const chunk of (inflate ? raw.pipe(inflate) : raw) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > e.size) break;
        crc = crc32(chunk, crc);
        yield chunk;
      }
    } finally {
      raw.destroy();
      inflate?.destroy();
    }
  }
  if (size !== e.size || crc !== e.crc) throw new ZipError(`${shownPath(e.name)} does not match its size and checksum`);
}
