// One-byte module sources (task VM-1212): the rewrite keeps what the code means and moves the sourcemap columns.
import { describe, expect, it } from 'vitest';
import { escapeWide, shiftMappings } from './latin1-dist.mjs';

const run = (src) => new Function(src)();

describe('latin1-dist (VM-1212)', () => {
  it('escapes comments, strings, templates, regexes and BMP identifiers; values stay the same', () => {
    const src = [
      '// a comment — with an em dash → and an arrow',
      '/* block … ellipsis */',
      "const s = 'x — y', d = \"«ok» ü\", t = `${s} … ${d}`, e = 'emoji 😀';",
      "const id = '\\—';",
      'const re = /[–—]+/g, ru = /😀|[𝒜]/u, rn = /😀/;',
      'const café = 1, ñandú = 2, δ = 3;',
      "return [s, d, t, e, id, 'a–b—c'.replace(re, '-'), ru.test('𝒜'), rn.test('x😀'), café + ñandú + δ, `l\\u00e9`];",
    ].join('\n');
    const out = escapeWide(src);
    expect(out).not.toBeNull();
    expect(out.text).not.toMatch(/[\u0100-\u{10FFFF}]/u);
    expect(out.text).toContain('// a comment \\u2014 with');
    expect(out.text).toContain("const id = '\\u2014';"); // the identity escape's backslash went
    expect(run(out.text)).toEqual(run(src));
  });

  it('leaves tagged templates and astral identifiers alone; plain text gives null', () => {
    const src = 'const r = String.raw`a — b`; const u = `c — d`;\nreturn [r, u];';
    const out = escapeWide(src);
    expect(out.text).toContain('String.raw`a — b`');
    expect(out.text).toContain('`c \\u2014 d`');
    expect(run(out.text)).toEqual(run(src));
    expect(escapeWide('const a = 1; // plain\n')).toBeNull();
    expect(escapeWide('const ü = "Latin-1 only";')).toBeNull();
    expect(escapeWide('const a = ;\n// — broken')).toBeNull(); // does not parse: untouched
  });

  it('records per-line edits and shifts the generated columns after them', () => {
    const out = escapeWide("const a = '—'; const b = 1;\nconst c = 2;");
    // Line 0: the dash at column 11 grew by 5 characters.
    expect([...out.edits]).toEqual([[0, [[11, 5]]]]);
    // Segments at columns 0, 6 and 15 (b) on line 0, column 0 on line 1; columns are relative (VLQ A=0, M=+6, S=+9).
    // After the edit b is at 20: +14 from 6 (c). Line 1 is untouched.
    expect(shiftMappings('AAAA,MAAM,SAAS;AACA', out.edits)).toBe('AAAA,MAAM,cAAS;AACA');
  });
});
