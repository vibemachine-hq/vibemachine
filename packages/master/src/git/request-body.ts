/**
 * Reads a git request's body into memory once (VM-2867): the bytes go straight into one buffer instead of a list of
 * chunks that is joined at the end, and a gzip body is inflated while it arrives, so neither a second copy nor the
 * compressed one is ever held whole. git sends a push over `http.postBuffer` (1 MiB) chunked, without its length, so
 * the buffer is made as large as the body may get: the system hands out its memory only as it is written, and a small
 * body takes no more than its size.
 */
import { finished, Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

/** What a body without a known length gets first; most requests fit, and a large one copies no more than this. */
const FIRST_BYTES = 1 << 20;

/** What is kept of a body over its limit: enough for a push's ref commands, which its refusal names. */
const OVER_KEEP_BYTES = 1 << 20;

export interface ReadBodyOptions {
  /** Its `content-length` header, when it has one. */
  length?: string | number | undefined;
  /** Inflate it (`content-encoding: gzip`); `max` and `keep` then count inflated bytes. */
  gzip?: boolean;
  /** Keep only the first `keep` bytes; the rest is read and dropped (default: everything). */
  keep?: number;
}

export interface ReadBody {
  /** At most `max` bytes; only the first {@link OVER_KEEP_BYTES} when `over`. */
  body: Buffer;
  /** Bytes read (inflated ones of a gzip body). */
  size: number;
  /** It is longer than `max`: the rest is still in the stream ({@link dropRest}). */
  over: boolean;
}

/** Reads `stream` up to `max` bytes; rejects when it is cut off or no valid gzip. No stream = an empty body. */
export async function readBody(stream: unknown, max: number, options: ReadBodyOptions = {}): Promise<ReadBody> {
  if (!stream || !(Symbol.asyncIterator in Object(stream))) return { body: Buffer.alloc(0), size: 0, over: false };
  // Leaving the loop early must not destroy the request: its client would never get the answer (VM-2958).
  let source = stream instanceof Readable ? stream.iterator({ destroyOnReturn: false }) : stream;
  if (options.gzip) {
    const from = stream as Readable;
    const inflate = createGunzip({ chunkSize: 64 << 10 });
    finished(from, { writable: false }, (err) => err && inflate.destroy(err)); // `pipe` passes no errors on
    source = from.pipe(inflate); // destroyed with the loop, which leaves the request paused and unpiped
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
    if (size > max) return { body: Buffer.from(buf.subarray(0, Math.min(end, OVER_KEEP_BYTES))), size, over: true };
  }
  return { body: buf.subarray(0, Math.min(size, most)), size, over: false };
}

/**
 * Reads what {@link readBody} left of a body over its limit and drops it, at most `max` bytes (VM-2958): git reads the
 * answer only once it sent its whole request, so an unread rest leaves both sides waiting. False = there is more.
 */
export async function dropRest(stream: Readable, max: number): Promise<boolean> {
  let dropped = 0;
  try {
    for await (const chunk of stream.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      dropped += chunk.length;
      if (dropped > max) return false;
    }
  } catch {
    // The client went away: nothing is left to read.
  }
  return true;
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
