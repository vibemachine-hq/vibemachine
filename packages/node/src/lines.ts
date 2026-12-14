/**
 * Lines of a run's output stream, pulled one chunk at a time (task VM-1917). `readline`'s async iterator queues up to
 * 1024 lines whatever their size before it pauses its input: provider output lines are often hundreds of KB (tool
 * results), so a consumer that stalls for a moment (spool writes, a busy event loop with five runs) let each run queue
 * hundreds of MB of strings — the steamdeck node died of a heap OOM with 604 MB in old space and 129 MB of large
 * strings. Here the stream is read only when the consumer asks for the next line: what waits is one chunk of the
 * stream (its high-water mark) plus the line in progress, and the stream's own backpressure holds the producer.
 *
 * Line breaks as `readline` with `crlfDelay: Infinity`: `\n`, `\r\n` (one break, also across chunks) and a lone `\r`;
 * a last line without a break is yielded at the end. UTF-8 sequences split across chunks are decoded whole.
 */
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

/**
 * Longest line passed on, in characters; the rest of a longer line is dropped (its start still arrives). The transcript
 * keeps 256 KB of a line anyway (`TRANSCRIPT_LINE_MAX`); this only keeps one runaway line from taking the heap.
 */
export const LINE_MAX_CHARS = 16 * 1024 * 1024;

export async function* streamLines(
  input: Readable | AsyncIterable<Buffer | string>,
  maxChars: number = LINE_MAX_CHARS,
): AsyncGenerator<string> {
  // A consumer that stops early leaves a stream as readline did: not destroyed (its writer may still write to it).
  const source: AsyncIterable<Buffer | string> =
    'iterator' in input && typeof input.iterator === 'function'
      ? (input.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer | string>)
      : input;
  const decoder = new StringDecoder('utf8');
  let rest = '';
  // A `\r` ended the last chunk: a `\n` at the start of the next one belongs to it.
  let afterCr = false;
  for await (const chunk of source) {
    let text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (afterCr && text.startsWith('\n')) text = text.slice(1);
    afterCr = false;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      const line =
        rest.length < maxChars ? rest + text.slice(start, start + Math.min(i - start, maxChars - rest.length)) : rest;
      rest = '';
      if (c === 13) {
        if (i + 1 < text.length) {
          if (text.charCodeAt(i + 1) === 10) i++;
        } else afterCr = true;
      }
      start = i + 1;
      yield line;
    }
    if (rest.length < maxChars) rest += text.slice(start, start + (maxChars - rest.length));
  }
  if (rest.length < maxChars) rest += decoder.end().slice(0, maxChars - rest.length);
  if (rest) yield rest;
}
