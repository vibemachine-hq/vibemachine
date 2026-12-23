import { describe, expect, it } from 'vitest';
import { REDACTED, Redactor } from './redact.js';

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
