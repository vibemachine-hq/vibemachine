/**
 * Unpacks an uploaded folder (`.zip` or `.tar.gz`, VM-2833, SPEC §17.34) into a new directory. The archive is
 * untrusted: nothing is written outside `dest`, the limits are checked against the bytes that really come out (never
 * only against the sizes the archive claims), and links are never created as links to their target. A path that leaves
 * the folder, a link to the outside, a damaged archive or one past the limits refuses the whole archive.
 *
 * Read here instead of with `unzip`/`tar`: the master image has no `unzip`, and both would write before the checks.
 */
import { createReadStream } from 'node:fs';
import { chmod, copyFile, mkdir, open, readdir, rm, stat, symlink, type FileHandle } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { Readable } from 'node:stream';
import { crc32, createGunzip, createInflateRaw } from 'node:zlib';
import { IMPORT_MAX_ENTRIES, IMPORT_UNPACKED_MAX_BYTES } from '@vibem/shared';
import type { SkippedFile } from '@vibem/shared/import-folder';
import { HttpError } from '../errors.js';

export interface UnpackLimits {
  /** Bytes the archive may unpack to. */
  maxBytes?: number;
  maxEntries?: number;
}

export interface UnpackedFolder {
  /** The folder's files. */
  dir: string;
  /** Name of the folder when the archive holds exactly one (its files are then the root), else null. */
  name: string | null;
  /** What was left out while unpacking (paths relative to `dir`). */
  skipped: SkippedFile[];
}

const invalid = (message: string, details?: Record<string, unknown>) =>
  new HttpError(400, 'validation_failed', message, details);
const damaged = (what: string) => invalid(`the archive is damaged: ${what}`, { reason: 'damaged' });
const shown = (path: string) => JSON.stringify(path.length > 200 ? `${path.slice(0, 200)}…` : path);

/** A `.git` entry in any spelling git itself refuses (case, trailing dots or spaces, NTFS short name and streams). */
const isDotGit = (segment: string) => /^(?:\.git|git~1)[ .]*(?::.*)?$/i.test(segment);

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;

/** Writes checked entries below `root`; links are only noted and placed last, so no write ever goes through one. */
class FolderWriter {
  private readonly kinds = new Map<string, 'file' | 'dir' | 'link'>();
  private readonly links = new Map<string, string>();
  /** Folders with a `.git` of their own: nested repositories, not imported (like git's own view of the folder). */
  private readonly nested = new Set<string>();
  private readonly special: string[] = [];
  private entries = 0;
  private bytes = 0;
  readonly maxBytes: number;
  private readonly maxEntries: number;

  constructor(
    private readonly root: string,
    limits: UnpackLimits,
  ) {
    this.maxBytes = limits.maxBytes ?? IMPORT_UNPACKED_MAX_BYTES;
    this.maxEntries = limits.maxEntries ?? IMPORT_MAX_ENTRIES;
  }

  tooLarge(): HttpError {
    return new HttpError(
      413,
      'bad_request',
      `the archive unpacks to more than ${Math.floor(this.maxBytes / 1048576)} MB: leave out build output and dependencies`,
      { reason: 'too_large' },
    );
  }

  /** Counts one archive entry (also the ones that are not imported). */
  count(): void {
    if (++this.entries > this.maxEntries) {
      throw new HttpError(
        413,
        'bad_request',
        `the archive has more than ${this.maxEntries} entries: leave out build output and dependencies`,
        { reason: 'too_many_entries' },
      );
    }
  }

  /** Refuses early when what is announced does not fit any more. */
  announce(size: number): void {
    if (this.bytes + size > this.maxBytes) throw this.tooLarge();
  }

  private add(n: number): void {
    this.bytes += n;
    if (this.bytes > this.maxBytes) throw this.tooLarge();
  }

  /** The path below the root; null for the root itself and for what is inside a `.git`. */
  private place(raw: string): string | null {
    const outside = () => invalid(`${shown(raw)} is outside the folder`, { reason: 'path_outside', path: raw });
    if (raw.startsWith('/') || /^[A-Za-z]:(?:\/|$)/.test(raw)) throw outside();
    const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
    if (parts.includes('..')) throw outside();
    if (parts.length === 0) return null;
    // Control characters break listings; the length limits are the file system's.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(raw) || parts.length > 100 || parts.some((p) => Buffer.byteLength(p) > 255)) {
      throw invalid(`${shown(raw)} is not a usable file name`, { reason: 'bad_path', path: raw });
    }
    const git = parts.findIndex(isDotGit);
    if (git !== -1) {
      this.nested.add(parts.slice(0, git).join('/'));
      return null;
    }
    return parts.join('/');
  }

  private conflict(path: string): HttpError {
    return invalid(`${shown(path)} is in the archive as different kinds of file`, { reason: 'bad_path', path });
  }

  private async parents(path: string): Promise<void> {
    const missing: string[] = [];
    for (let p = posix.dirname(path); p !== '.'; p = posix.dirname(p)) {
      const kind = this.kinds.get(p);
      if (kind === 'dir') break;
      if (kind) throw this.conflict(p);
      missing.push(p);
    }
    for (const p of missing.reverse()) {
      await mkdir(join(this.root, p));
      this.kinds.set(p, 'dir');
    }
  }

  async dir(raw: string): Promise<void> {
    const path = this.place(raw);
    if (path !== null) await this.parents(`${path}/x`);
  }

  /** Writes a file; `data` is always read to its end (a tar stream continues after it). */
  async file(raw: string, executable: boolean, data: AsyncIterable<Buffer>): Promise<void> {
    const path = this.place(raw);
    if (path === null) {
      for await (const chunk of data) this.add(chunk.length);
      return;
    }
    await this.claim(path);
    const out = await open(join(this.root, path), 'w', 0o600);
    try {
      for await (const chunk of data) {
        this.add(chunk.length);
        await out.writeFile(chunk);
      }
    } finally {
      await out.close();
    }
    if (executable) await chmod(join(this.root, path), 0o700);
  }

  private async claim(path: string): Promise<void> {
    await this.parents(path);
    const before = this.kinds.get(path);
    if (before && before !== 'file') throw this.conflict(path);
    this.kinds.set(path, 'file');
  }

  /** A second name of a file already unpacked (tar): its content again. */
  async hardLink(raw: string, target: string): Promise<void> {
    const from = this.place(target);
    const path = this.place(raw);
    if (path === null || from === path) return;
    if (from === null || this.kinds.get(from) !== 'file') {
      throw invalid(`${shown(raw)} links to ${shown(target)}, which is not a file of the archive`, {
        reason: 'link_outside',
        path: raw,
      });
    }
    await this.claim(path);
    this.add((await stat(join(this.root, from))).size);
    await copyFile(join(this.root, from), join(this.root, path));
  }

  async link(raw: string, target: string): Promise<void> {
    const path = this.place(raw);
    if (path === null) return;
    await this.parents(path);
    if (this.kinds.has(path)) throw this.conflict(path);
    this.kinds.set(path, 'link');
    this.links.set(path, target);
  }

  other(raw: string): void {
    const path = this.place(raw);
    if (path !== null) this.special.push(path);
  }

  async finish(): Promise<UnpackedFolder> {
    const skipped: SkippedFile[] = [];
    const macos = '__MACOSX';
    if (this.kinds.get(macos) === 'dir') {
      await rm(join(this.root, macos), { recursive: true, force: true });
      for (const path of [...this.links.keys()]) if (path.startsWith(`${macos}/`)) this.links.delete(path);
    }
    // One folder and nothing beside it: that folder is the import, as if its files were packed directly.
    const top = new Set([...this.kinds.keys(), ...this.special].map((p) => p.split('/')[0]!));
    top.delete(macos);
    const only = top.size === 1 ? [...top][0]! : null;
    const name = only !== null && this.kinds.get(only) === 'dir' && !this.nested.has('') ? only : null;
    const inside = (path: string) => (name === null ? path : path.slice(name.length + 1));

    for (const [path, target] of this.links) {
      const to = posix.normalize(posix.join(posix.dirname(inside(path)), target));
      if (target === '' || /^(?:[/\\]|[A-Za-z]:)/.test(target) || to === '..' || to.startsWith('../')) {
        throw invalid(`${shown(path)} links to ${shown(target)}, outside the folder`, {
          reason: 'link_outside',
          path,
        });
      }
      // Never the real target: the import only has to see that this is a link (it is left out like any link).
      await symlink('link-of-the-archive', join(this.root, path));
    }
    for (const repo of this.nested) {
      // The folder's own `.git` is dropped without a word, like in an import of a folder on disk.
      const parents = repo.split('/').map((_, i, all) => all.slice(0, i).join('/'));
      if (parents.some((p) => p !== '' && p !== name && this.nested.has(p))) continue; // gone with the repository around it
      if (repo === '' || repo === name || repo === macos || repo.startsWith(`${macos}/`)) continue;
      await rm(join(this.root, repo), { recursive: true, force: true });
      skipped.push({ path: `${inside(repo)}/`, reason: 'nested git repository' });
    }
    for (const path of this.special) skipped.push({ path: inside(path), reason: 'not a regular file' });
    return { dir: name === null ? this.root : join(this.root, name), name, skipped };
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** Names are UTF-8 in every current packer; other bytes are kept readable instead of refused. */
function text(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    return Buffer.from(bytes).toString('latin1');
  }
}

// ── tar.gz ────────────────────────────────────────────────────────────────

const BLOCK = 512;
/** Long names and pax headers are held in memory. */
const META_MAX = 1024 * 1024;

/** Exact reads from a stream. */
class ByteReader {
  private readonly it: AsyncIterator<Buffer>;
  private rest: Buffer = Buffer.alloc(0);

  constructor(stream: AsyncIterable<Buffer>) {
    this.it = stream[Symbol.asyncIterator]();
  }

  /** Up to `max` bytes; null at the end of the stream. */
  private async some(max: number): Promise<Buffer | null> {
    while (this.rest.length === 0) {
      const next = await this.it.next();
      if (next.done) return null;
      this.rest = next.value;
    }
    const out = this.rest.subarray(0, max);
    this.rest = this.rest.subarray(out.length);
    return out;
  }

  async *take(n: number): AsyncGenerator<Buffer> {
    for (let left = n; left > 0;) {
      const chunk = await this.some(left);
      if (!chunk) throw damaged('it ends in the middle of a file');
      left -= chunk.length;
      yield chunk;
    }
  }

  /** `n` bytes, or null when the stream has ended before the first one. */
  async read(n: number): Promise<Buffer | null> {
    const first = await this.some(n);
    if (!first) return null;
    if (first.length === n) return first;
    const parts = [first];
    for await (const chunk of this.take(n - first.length)) parts.push(chunk);
    return Buffer.concat(parts);
  }
}

function cString(b: Buffer): string {
  const end = b.indexOf(0);
  return text(end === -1 ? b : b.subarray(0, end));
}

function tarNumber(b: Buffer): number {
  let n: number;
  if (b[0]! & 0x80) {
    n = b[0]! & 0x7f;
    for (const byte of b.subarray(1)) n = n * 256 + byte;
  } else {
    const digits = b.toString('latin1').replace(/\0.*$/s, '').trim();
    n = digits === '' ? 0 : /^[0-7]+$/.test(digits) ? parseInt(digits, 8) : NaN;
  }
  if (!Number.isSafeInteger(n)) throw damaged('a tar header has no valid size');
  return n;
}

function checkTarHeader(h: Buffer): void {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  if (tarNumber(h.subarray(148, 156)) !== sum) throw damaged('it is not a tar archive, or a header is broken');
}

/** pax records: `<length> <key>=<value>\n`. */
function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at);
    const length = space === -1 ? NaN : Number(data.toString('latin1', at, space));
    const eq = data.indexOf(0x3d, space);
    if (!Number.isInteger(length) || length <= 0 || at + length > data.length || eq === -1 || eq >= at + length) {
      throw damaged('a pax header is broken');
    }
    out.set(data.toString('latin1', space + 1, eq), text(data.subarray(eq + 1, at + length - 1)));
    at += length;
  }
  return out;
}

async function unpackTar(stream: AsyncIterable<Buffer>, writer: FolderWriter): Promise<void> {
  const reader = new ByteReader(stream);
  const padding = async (size: number) => {
    for await (const _ of reader.take((BLOCK - (size % BLOCK)) % BLOCK));
  };
  let pax = new Map<string, string>();
  let longName: string | undefined;
  let longLink: string | undefined;
  for (;;) {
    const h = await reader.read(BLOCK);
    // The end is two empty blocks; some packers write none.
    if (!h || h.every((b) => b === 0)) return;
    checkTarHeader(h);
    // Every header counts, so headers alone cannot go on for ever.
    writer.count();
    const type = String.fromCharCode(h[156]! || 0x30);
    const declared = tarNumber(h.subarray(124, 136));
    if ('xgLK'.includes(type)) {
      if (declared > META_MAX) throw damaged('a header is too long');
      const data = (declared ? await reader.read(declared) : null) ?? Buffer.alloc(0);
      if (data.length !== declared) throw damaged('it ends in the middle of a header');
      await padding(declared);
      if (type === 'x') pax = paxRecords(data);
      else if (type === 'L') longName = cString(data);
      else if (type === 'K') longLink = cString(data);
      continue;
    }
    if (type === 'S' || [...pax.keys()].some((k) => k.startsWith('GNU.sparse.'))) {
      throw invalid('the archive has sparse files; pack it without --sparse', { reason: 'unsupported' });
    }
    const ustar = h.toString('latin1', 257, 263) === 'ustar\0';
    const prefix = ustar ? cString(h.subarray(345, 500)) : '';
    const short = cString(h.subarray(0, 100));
    const path = pax.get('path') ?? longName ?? (prefix ? `${prefix}/${short}` : short);
    const target = pax.get('linkpath') ?? longLink ?? cString(h.subarray(157, 257));
    const paxSize = pax.get('size');
    if (paxSize !== undefined && !/^\d{1,15}$/.test(paxSize)) throw damaged('a pax header has no valid size');
    const size = paxSize !== undefined ? Number(paxSize) : declared;
    pax = new Map();
    longName = longLink = undefined;

    const isFile = type === '0' || type === '7';
    if (type === '1') await writer.hardLink(path, target);
    else if (type === '2') await writer.link(path, target);
    else if (type === '5' || (isFile && path.endsWith('/'))) await writer.dir(path);
    else if (!isFile) writer.other(path);
    // Links, folders and devices have no content, whatever their size field says.
    if ('123456'.includes(type)) continue;
    writer.announce(size);
    if (isFile && !path.endsWith('/')) {
      await writer.file(path, (tarNumber(h.subarray(100, 108)) & 0o100) !== 0, reader.take(size));
    } else {
      for await (const _ of reader.take(size));
    }
    await padding(size);
  }
}

// ── zip ───────────────────────────────────────────────────────────────────

/** The central directory is held in memory (100 000 entries are about 10 MB). */
const ZIP_DIRECTORY_MAX = 64 * 1024 * 1024;

async function readAt(fh: FileHandle, at: number, length: number): Promise<Buffer> {
  const out = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(out, got, length - got, at + got);
    if (bytesRead === 0) throw damaged('it is shorter than its directory says');
    got += bytesRead;
  }
  return out;
}

const u64 = (b: Buffer, at: number): number => {
  const n = Number(b.readBigUInt64LE(at));
  if (!Number.isSafeInteger(n)) throw damaged('a zip64 number is out of range');
  return n;
};

async function zipDirectory(fh: FileHandle, fileSize: number): Promise<{ data: Buffer; entries: number }> {
  const tailAt = Math.max(0, fileSize - (22 + 0xffff));
  const tail = await readAt(fh, tailAt, fileSize - tailAt);
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end === -1 || end + 22 > tail.length) throw damaged('the zip directory is missing');
  let entries = tail.readUInt16LE(end + 10);
  let size = tail.readUInt32LE(end + 12);
  let at = tail.readUInt32LE(end + 16);
  if (entries === 0xffff || size === 0xffffffff || at === 0xffffffff) {
    const locator = end - 20;
    if (locator >= 0 && tail.readUInt32LE(locator) === 0x07064b50) {
      const z = await readAt(fh, u64(tail, locator + 8), 56);
      if (z.readUInt32LE(0) !== 0x06064b50) throw damaged('the zip64 directory is missing');
      entries = u64(z, 32);
      size = u64(z, 40);
      at = u64(z, 48);
    }
  }
  if (size > ZIP_DIRECTORY_MAX || at + size > fileSize) throw damaged('the zip directory is out of range');
  return { data: await readAt(fh, at, size), entries };
}

interface ZipEntry {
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

function* zipEntries(data: Buffer): Generator<ZipEntry> {
  for (let at = 0; at < data.length;) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) return;
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const next = at + 46 + nameLength + extraLength + data.readUInt16LE(at + 32);
    if (next > data.length) throw damaged('the zip directory is cut off');
    const madeBy = data[at + 5]!;
    const e: ZipEntry = {
      // Old Windows packers separate folders with a backslash.
      name: text(data.subarray(at + 46, at + 46 + nameLength)).replaceAll('\\', '/'),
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
          if (f + 8 > field.length) throw damaged('a zip64 field is cut off');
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

/** The content of an entry, checked against its size and checksum. */
async function* zipContent(file: string, fh: FileHandle, fileSize: number, e: ZipEntry): AsyncGenerator<Buffer> {
  const local = await readAt(fh, e.header, 30);
  if (local.readUInt32LE(0) !== 0x04034b50) throw damaged(`${shown(e.name)} has no header`);
  const start = e.header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  if (start + e.packed > fileSize) throw damaged(`${shown(e.name)} is cut off`);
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
  if (size !== e.size || crc !== e.crc) throw damaged(`${shown(e.name)} does not match its size and checksum`);
}

async function unpackZip(file: string, writer: FolderWriter): Promise<void> {
  const fh = await open(file, 'r');
  try {
    const fileSize = (await fh.stat()).size;
    const directory = await zipDirectory(fh, fileSize);
    let seen = 0;
    for (const e of zipEntries(directory.data)) {
      seen++;
      writer.count();
      if (e.flags & 1) {
        throw invalid('the archive is encrypted; pack it without a password', { reason: 'unsupported' });
      }
      const type = e.mode & S_IFMT;
      if (e.name.endsWith('/')) {
        await writer.dir(e.name);
        continue;
      }
      if (type !== 0 && type !== S_IFREG && type !== S_IFLNK) {
        writer.other(e.name);
        continue;
      }
      if (e.method !== 0 && e.method !== 8) {
        throw invalid(`${shown(e.name)} uses a compression this import cannot read; pack a plain .zip or .tar.gz`, {
          reason: 'unsupported',
        });
      }
      writer.announce(e.size);
      const content = zipContent(file, fh, fileSize, e);
      if (type === S_IFLNK) {
        if (e.size > 4096) throw damaged(`${shown(e.name)} has a link target that is too long`);
        const parts: Buffer[] = [];
        for await (const chunk of content) parts.push(chunk);
        await writer.link(e.name, text(Buffer.concat(parts)));
      } else {
        await writer.file(e.name, (e.mode & 0o100) !== 0, content);
      }
    }
    if (seen !== directory.entries) throw damaged('the zip directory is incomplete');
  } finally {
    await fh.close();
  }
}

/** Unpacks `file` into the empty directory `dest`; the format is told by its content, not by its name. */
export async function unpackFolder(file: string, dest: string, limits: UnpackLimits = {}): Promise<UnpackedFolder> {
  const fh = await open(file, 'r');
  const magic = Buffer.alloc(4);
  await fh.read(magic, 0, 4, 0).finally(() => fh.close());
  const zip = magic.toString('latin1', 0, 2) === 'PK';
  if (!zip && !(magic[0] === 0x1f && magic[1] === 0x8b)) {
    throw new HttpError(415, 'bad_request', 'the folder must be a .zip or .tar.gz archive', {
      reason: 'unsupported_type',
    });
  }
  const writer = new FolderWriter(dest, limits);
  if ((await readdir(dest)).length > 0) throw new Error(`${dirname(dest)} is not empty`);
  if (zip) {
    await unpackZip(file, writer).catch(zlibError);
  } else {
    const raw = createReadStream(file);
    const gunzip = createGunzip();
    raw.on('error', (err) => gunzip.destroy(err));
    try {
      await unpackTar(raw.pipe(gunzip) as Readable as AsyncIterable<Buffer>, writer).catch(zlibError);
    } finally {
      raw.destroy();
      gunzip.destroy();
    }
  }
  return writer.finish();
}

function zlibError(err: unknown): never {
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && /^(?:Z_|ERR_.*ZLIB|ERR_BUFFER_OUT_OF_BOUNDS|ERR_OUT_OF_RANGE)/.test(code)) {
    throw damaged('its compressed data cannot be read');
  }
  if (code === 'ENAMETOOLONG') throw invalid('a path in the archive is too long', { reason: 'bad_path' });
  throw err;
}
