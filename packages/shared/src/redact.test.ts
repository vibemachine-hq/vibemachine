import { describe, expect, it } from 'vitest';
import { REDACTED, Redactor, maskValues } from './redact.js';

describe('Redactor: registered values', () => {
  it('finds registered values as JSON text holds them, once or twice escaped (VM-2280)', () => {
    const r = new Redactor();
    const values = ['pa"ss\\word-4711', 'line one\nline two\n', 'ends-with\\']; // secret-scan: allow (fake)
    for (const v of values) r.addSecret(v);
    for (const v of values) {
      const once = JSON.stringify({ out: `<${v}>` });
      const twice = JSON.stringify({ out: once });
      for (const redact of [(t: string) => r.redactString(t), (t: string) => r.redactValues(t)]) {
        expect(redact(`<${v}>`)).toBe(`<${REDACTED}>`);
        expect(JSON.parse(redact(once))).toEqual({ out: `<${REDACTED}>` });
        expect(JSON.parse(redact(twice))).toEqual({ out: `{"out":"<${REDACTED}>"}` });
      }
    }
    r.removeSecret(values[0]!);
    expect(r.redactString(JSON.stringify(values[0]))).toBe(JSON.stringify(values[0]));
    // The length limit counts the value, not its escaped form.
    r.addSecret('a"b"c"d'); // secret-scan: allow (fake)
    expect(r.redactValues(JSON.stringify('a"b"c"d'))).toBe(JSON.stringify('a"b"c"d'));
  });

  it('replaces a value that contains another one whole, in any order of registration (VM-2280)', () => {
    const r = new Redactor();
    r.addSecret('hunter22'); // secret-scan: allow (fake)
    r.addSecret('prefix-hunter22-suffix'); // secret-scan: allow (fake)
    expect(r.redactString('x prefix-hunter22-suffix y hunter22')).toBe(`x ${REDACTED} y ${REDACTED}`);
  });
});

describe('overlapping values (VM-2452)', () => {
  const long = 'prefix-hunter22-suffix'; // secret-scan: allow (fake)
  const short = 'hunter22'; // secret-scan: allow (fake)

  it('maskValues replaces the longest value first and skips short and missing ones', () => {
    expect(maskValues(`x ${long} y ${short} abc`, [short, null, undefined, '', 'abc', long])).toBe(
      `x ${REDACTED} y ${REDACTED} abc`,
    );
    expect(maskValues(`${short} ${long}`, [short, long], { mask: '***', minLength: 9 })).toBe(`${short} ***`);
  });

  it("redactString takes the caller's values in one pass with the registered ones, whichever is longer", () => {
    const r = new Redactor();
    r.addSecret(long);
    expect(r.redactString(`${long} ${short}`, [short], '***')).toBe(`${REDACTED} ***`);
    expect(r.redactString(short)).toBe(short);
    const s = new Redactor();
    s.addSecret(short);
    expect(s.redactString(`${long} ${short}`, [long], '***')).toBe(`*** ${REDACTED}`);
    expect(s.redactString(short, [short], '***')).toBe('***');
  });
});

describe('passwords in URLs', () => {
  it.each(['https', 'postgres', 'git+ssh', 'a-long.scheme-of-more-than-thirty-characters'])('%s', (scheme) => {
    const r = new Redactor();
    // secret-scan: allow (fake)
    expect(r.redactString(`url=${scheme}://user:madeup@db.example.com:5432/x`)).toBe(
      `url=${scheme}://user:${REDACTED}@db.example.com:5432/x`,
    );
    const plain = `${scheme}://user@db.example.com:5432/x and ${scheme}://db.example.com:80/a@b`;
    expect(r.redactString(plain)).toBe(plain);
  });

  it('a long value of many short words takes no time (VM-3061)', () => {
    // Time growing with the square of the length would be 20 s and more, far over the limit also on an idle node.
    const r = new Redactor();
    const started = performance.now();
    for (const part of ['a-', '-a', 'a.', 'a://', 'a://a:']) r.redactString(part.repeat(200_000 / part.length));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
