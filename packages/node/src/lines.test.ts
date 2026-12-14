import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { streamLines } from './lines.js';

async function all(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const l of it) out.push(l);
  return out;
}

const chunks = (...parts: (string | Buffer)[]) =>
  Readable.from(parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : p)));

describe('streamLines (VM-1917)', () => {
  it('splits like readline with crlfDelay Infinity', async () => {
    const cases: (string | Buffer)[][] = [
      ['a\nb\n'],
      ['a\nb'],
      ['\n\nx\n'],
      ['a\r\nb\rc\n'],
      ['a\r', '\nb\n'], // CRLF across chunks is one break
      ['a\r', 'b\r', '\r\n'],
      ['par', 'tial', ' line\nnext'],
      [''],
    ];
    for (const c of cases) {
      const ours = await all(streamLines(chunks(...c)));
      const theirs = await all(createInterface({ input: chunks(...c), crlfDelay: Infinity }));
      expect(ours, JSON.stringify(c.map(String))).toEqual(theirs);
    }
  });

  it('a consumer that stops early leaves the stream open for its writer', async () => {
    const input = new PassThrough();
    input.write('one\ntwo\n');
    for await (const l of streamLines(input)) if (l === 'one') break;
    expect(input.destroyed).toBe(false);
    expect(input.write('three\n')).toBe(true);
  });

  it('cuts a line over the limit and goes on with the next one', async () => {
    expect(await all(streamLines(chunks('abcdef', 'ghij\nkl\nmnopqrstu'), 5))).toEqual(['abcde', 'kl', 'mnopq']);
    expect(await all(streamLines(chunks('abc\r\nabcdefgh\r\n'), 5))).toEqual(['abc', 'abcde']);
  });

  it('decodes a UTF-8 character split across chunks', async () => {
    const text = Buffer.from('héllo ✓ wörld\n');
    const at = text.indexOf(Buffer.from('✓')) + 1; // inside the 3-byte sequence
    expect(await all(streamLines(chunks(text.subarray(0, at), text.subarray(at))))).toEqual(['héllo ✓ wörld']);
  });

  it('holds about one chunk while the consumer stalls, where readline queues up to 1024 lines', async () => {
    const LINE = Buffer.from(`{"x":"${'a'.repeat(200 * 1024)}"}\n`);
    const run = async (read: (input: PassThrough) => AsyncIterable<string>) => {
      const input = new PassThrough({ highWaterMark: 1 << 20 });
      let produced = 0;
      const produce = () => {
        while (produced < 600) {
          produced++;
          if (!input.write(LINE)) return void input.once('drain', produce);
        }
        input.end();
      };
      setImmediate(produce);
      let n = 0;
      let producedAtStall = 0;
      for await (const _ of read(input)) {
        if (++n === 5) {
          // The consumer stalls (a slow spool write, a busy loop): how far does the producer get meanwhile?
          await new Promise((r) => setTimeout(r, 200));
          producedAtStall = produced;
        }
      }
      expect(n).toBe(600);
      return producedAtStall;
    };
    const ours = await run((input) => streamLines(input));
    const theirs = await run((input) => createInterface({ input, crlfDelay: Infinity }));
    // 1 MiB of high-water mark ≈ 5 lines of 200 KiB, plus what was in flight.
    expect(ours).toBeLessThan(20);
    expect(theirs).toBeGreaterThan(300);
  });
});
