import type { ArtifactStore } from '@vibem/shared';
import type { RandomRead } from '@vibem/shared/archive';

/** A stored file read at any position, without a copy of the whole. */
export interface FactSource extends RandomRead {
  readonly size: number;
  /** `length` bytes from `start`; fewer only at the end of the file. */
  bytes(start: number, length: number): Promise<Buffer>;
  stream(start: number, length: number): AsyncGenerator<Buffer>;
}

/** `signal` ends the reading of a slow store or an archive that takes too long. */
export function storedSource(store: ArtifactStore, ref: string, size: number, signal: AbortSignal): FactSource {
  async function* stream(start: number, length: number): AsyncGenerator<Buffer> {
    const end = Math.min(size, start + length);
    if (start >= end) return;
    // A store without ranges gives the file from its start.
    let at = store.capabilities.ranges ? start : 0;
    const data = await store.get(ref, store.capabilities.ranges ? { start, end: end - 1 } : undefined);
    if (!data) throw new Error('the content is missing from the store');
    for await (const chunk of data) {
      signal.throwIfAborted();
      const from = Math.max(0, start - at);
      const part = chunk.subarray(from, end - at);
      at += chunk.byteLength;
      if (part.byteLength > 0) yield Buffer.from(part.buffer, part.byteOffset, part.byteLength);
      if (at >= end) return;
    }
  }
  async function bytes(start: number, length: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of stream(start, length)) parts.push(part);
    return Buffer.concat(parts);
  }
  return {
    size,
    stream,
    bytes,
    async read(buffer, offset, length, position) {
      return { bytesRead: (await bytes(position, length)).copy(buffer, offset) };
    },
  };
}
