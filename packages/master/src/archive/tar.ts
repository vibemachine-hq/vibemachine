/**
 * Reads a tar stream that comes from outside (moved here from the folder import, VM-2833, for the facts of builds,
 * VM-3141). It only reads: where an entry may be written, how much and whether links count is the caller's to check.
 */
import { archiveText } from '@vibem/shared/archive';

/** A damaged tar file; the message says what is wrong with it. */
export class TarError extends Error {
  override readonly name = 'TarError';
}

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

  /** 1 to `max` bytes; the stream may not end here. */
  async next(max: number): Promise<Buffer> {
    const chunk = await this.some(max);
    if (!chunk) throw new TarError('it ends in the middle of a file');
    return chunk;
  }

  async *take(n: number): AsyncGenerator<Buffer> {
    for (let left = n; left > 0;) {
      const chunk = await this.next(left);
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
  return archiveText(end === -1 ? b : b.subarray(0, end));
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
  if (!Number.isSafeInteger(n)) throw new TarError('a tar header has no valid size');
  return n;
}

function checkTarHeader(h: Buffer): void {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  if (tarNumber(h.subarray(148, 156)) !== sum) throw new TarError('it is not a tar archive, or a header is broken');
}

/** pax records: `<length> <key>=<value>\n`. */
function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at);
    const length = space === -1 ? NaN : Number(data.toString('latin1', at, space));
    const eq = data.indexOf(0x3d, space);
    if (!Number.isInteger(length) || length <= 0 || at + length > data.length || eq === -1 || eq >= at + length) {
      throw new TarError('a pax header is broken');
    }
    out.set(data.toString('latin1', space + 1, eq), archiveText(data.subarray(eq + 1, at + length - 1)));
    at += length;
  }
  return out;
}

export interface TarEntry {
  path: string;
  /** Of a link. */
  target: string;
  /** `0` and `7` file, `1` hard link, `2` symbolic link, `5` folder, others as the format has them. */
  type: string;
  mode: number;
  /** Bytes of content; 0 for links, folders and devices, whatever their size field says. */
  size: number;
  sparse: boolean;
  /** The content; what is not read when the next entry is asked for is skipped. */
  content: AsyncGenerator<Buffer>;
}

/** The entries in order. `onHeader` is called for every header, also those of long names, so a caller can count them. */
export async function* tarEntries(stream: AsyncIterable<Buffer>, onHeader = () => {}): AsyncGenerator<TarEntry> {
  const reader = new ByteReader(stream);
  const skip = async (n: number) => {
    for await (const _ of reader.take(n));
  };
  const padding = (size: number) => skip((BLOCK - (size % BLOCK)) % BLOCK);
  let pax = new Map<string, string>();
  let longName: string | undefined;
  let longLink: string | undefined;
  for (;;) {
    const h = await reader.read(BLOCK);
    // The end is two empty blocks; some packers write none.
    if (!h || h.every((b) => b === 0)) return;
    checkTarHeader(h);
    onHeader();
    const type = String.fromCharCode(h[156]! || 0x30);
    const declared = tarNumber(h.subarray(124, 136));
    if ('xgLK'.includes(type)) {
      if (declared > META_MAX) throw new TarError('a header is too long');
      const data = (declared ? await reader.read(declared) : null) ?? Buffer.alloc(0);
      if (data.length !== declared) throw new TarError('it ends in the middle of a header');
      await padding(declared);
      if (type === 'x') pax = paxRecords(data);
      else if (type === 'L') longName = cString(data);
      else if (type === 'K') longLink = cString(data);
      continue;
    }
    const sparse = type === 'S' || [...pax.keys()].some((k) => k.startsWith('GNU.sparse.'));
    const ustar = h.toString('latin1', 257, 263) === 'ustar\0';
    const prefix = ustar ? cString(h.subarray(345, 500)) : '';
    const short = cString(h.subarray(0, 100));
    const path = pax.get('path') ?? longName ?? (prefix ? `${prefix}/${short}` : short);
    const target = pax.get('linkpath') ?? longLink ?? cString(h.subarray(157, 257));
    const paxSize = pax.get('size');
    if (paxSize !== undefined && !/^\d{1,15}$/.test(paxSize)) throw new TarError('a pax header has no valid size');
    const size = '123456'.includes(type) ? 0 : paxSize !== undefined ? Number(paxSize) : declared;
    pax = new Map();
    longName = longLink = undefined;

    let left = size;
    const content = async function* () {
      while (left > 0) {
        const chunk = await reader.next(left);
        left -= chunk.length;
        yield chunk;
      }
    };
    yield { path, target, type, mode: tarNumber(h.subarray(100, 108)), size, sparse, content: content() };
    await skip(left);
    await padding(size);
  }
}
