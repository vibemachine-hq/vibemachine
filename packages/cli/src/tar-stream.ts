/** Minimal streaming USTAR support for one regular file (test-machine cp, VM-1535). */
const BLOCK = 512;

function octal(value: number, width: number): Buffer {
  return Buffer.from(`${value.toString(8).padStart(width - 1, '0')}\0`, 'ascii');
}

export function fileHeader(name: string, size: number): Buffer {
  const encoded = Buffer.from(name);
  if (encoded.length === 0 || encoded.length > 100) throw new Error('file name must be between 1 and 100 UTF-8 bytes');
  const header = Buffer.alloc(BLOCK);
  encoded.copy(header, 0);
  octal(0o644, 8).copy(header, 100);
  octal(0, 8).copy(header, 108);
  octal(0, 8).copy(header, 116);
  octal(size, 12).copy(header, 124);
  octal(Math.floor(Date.now() / 1000), 12).copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  Buffer.from(`${checksum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
  return header;
}

export async function* packFile(
  name: string,
  size: number,
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield fileHeader(name, size);
  let copied = 0;
  for await (const chunk of source) {
    copied += chunk.byteLength;
    if (copied > size) throw new Error('local file grew while it was being copied');
    yield chunk;
  }
  if (copied !== size) throw new Error('local file changed while it was being copied');
  const pad = (BLOCK - (size % BLOCK)) % BLOCK;
  if (pad) yield Buffer.alloc(pad);
  yield Buffer.alloc(BLOCK * 2);
}

/** Extracts the first regular-file payload from a streamed Docker archive without buffering the archive. */
export async function* unpackFile(source: AsyncIterable<Uint8Array>, expectedName: string): AsyncGenerator<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let done = false;
  const exact = async (count: number): Promise<Buffer> => {
    while (pending.length < count && !done) {
      const next = await iterator.next();
      done = next.done === true;
      if (!done && next.value)
        pending = pending.length ? Buffer.concat([pending, Buffer.from(next.value)]) : Buffer.from(next.value);
    }
    if (pending.length < count) throw new Error('incomplete tar archive');
    const out = pending.subarray(0, count);
    pending = pending.subarray(count);
    return out;
  };
  try {
    const header = await exact(BLOCK);
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const type = header[156];
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeText || '0', 8);
    if (name !== expectedName)
      throw new Error(`archive contains ${name || 'an unnamed entry'}, expected ${expectedName}`);
    if (type !== 0 && type !== 0x30) throw new Error('archive entry is not a regular file');
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('archive has an invalid file size');
    let remaining = size;
    while (remaining > 0) {
      const chunk = await exact(Math.min(remaining, 64 * 1024));
      remaining -= chunk.length;
      yield chunk;
    }
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;
    if (pad) await exact(pad);
  } finally {
    await iterator.return?.();
  }
}
