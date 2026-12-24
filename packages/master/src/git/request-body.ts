/**
 * Reads a git request's body into memory once (VM-2867): the bytes go straight into one buffer instead of a list of
 * chunks that is joined at the end, and a gzip body is inflated while it arrives, so neither a second copy nor the
 * compressed one is ever held whole. git sends a push over `http.postBuffer` (1 MiB) chunked, without its length, so
 * the buffer is made as large as the body may get: the system hands out its memory only as it is written, and a small
 * body takes no more than its size.
 */
import { pipeline, type Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

/** What a body without a known length gets first; most requests fit, and a large one copies no more than this. */
const FIRST_BYTES = 1 << 20;

export interface ReadBodyOptions {
  /** Its `content-length` header, when it has one. */
  length?: string | number | undefined;
  /** Inflate it (`content-encoding: gzip`); `max` and `keep` then count inflated bytes. */
  gzip?: boolean;
  /** Keep only the first `keep` bytes; the rest is read and dropped (default: everything). */
  keep?: number;
}

export interface ReadBody {
  /** At most `max` bytes, the first ones when `over`. */
  body: Buffer;
  /** Bytes read (inflated ones of a gzip body). */
  size: number;
  /** It is longer than `max`: the rest was not read. */
  over: boolean;
}

/** Reads `stream` up to `max` bytes; rejects when it is cut off or no valid gzip. No stream = an empty body. */
export async function readBody(stream: unknown, max: number, options: ReadBodyOptions = {}): Promise<ReadBody> {
  if (!stream || !(Symbol.asyncIterator in Object(stream))) return { body: Buffer.alloc(0), size: 0, over: false };
  let source = stream as Readable;
  if (options.gzip) {
    // The error of either side reaches the loop below through the inflater, which `pipeline` destroys with it.
    source = pipeline(source, createGunzip({ chunkSize: 64 << 10 }), () => undefined);
  }
  const most = Math.min(max, options.keep ?? max);
  const length = options.gzip ? NaN : Number(options.length ?? NaN);
  let buf: Buffer = Buffer.allocUnsafeSlow(
    Math.min(most, Number.isSafeInteger(length) && length >= 0 ? length : FIRST_BYTES),
  );
  let size = 0;
  for await (const chunk of source as AsyncIterable<Buffer>) {
    const kept = Math.min(size, most);
    const end = Math.min(kept + chunk.length, most);
    if (end > buf.length) buf = grown(buf, kept, end, most);
    chunk.copy(buf, kept, 0, end - kept);
    size += chunk.length;
    if (size > max) return { body: buf.subarray(0, end), size, over: true };
  }
  return { body: buf.subarray(0, Math.min(size, most)), size, over: false };
}

/** A buffer with the first `used` bytes of `buf` and room for `most`, or at least for `need` where that is refused. */
function grown(buf: Buffer, used: number, need: number, most: number): Buffer {
  let next: Buffer;
  try {
    next = Buffer.allocUnsafeSlow(most);
  } catch {
    // The system does not promise that much (a limit of many GiB on a small host): grow in steps.
    next = Buffer.allocUnsafeSlow(Math.min(most, Math.max(need, buf.length * 2)));
  }
  buf.copy(next, 0, 0, used);
  return next;
}
