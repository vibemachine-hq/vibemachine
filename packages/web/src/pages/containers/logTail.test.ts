// The followed container log (VM-2640): bounded, and every line keeps its number while old ones fall away.
import { describe, expect, it } from 'vitest';
import { appendTail, EMPTY_TAIL, TAIL_MAX_CHARS, TAIL_MAX_LINES, tailLines } from './logTail.js';

describe('logTail (task VM-2640)', () => {
  it('splits lines; the last newline starts none, empty lines stay', () => {
    expect(tailLines('')).toEqual([]);
    expect(tailLines('a\n\nb\n')).toEqual(['a', '', 'b']);
    expect(tailLines('a\nb')).toEqual(['a', 'b']);
  });

  it('joins a line that comes in two chunks', () => {
    expect(appendTail(appendTail(EMPTY_TAIL, 'one\ntw'), 'o\n')).toEqual({ text: 'one\ntwo\n', first: 0 });
  });

  it('drops the oldest lines over the line bound and counts them', () => {
    let t = EMPTY_TAIL;
    for (let i = 0; i < TAIL_MAX_LINES + 5; i++) t = appendTail(t, `line ${i}\n`);
    expect(t.first).toBe(5);
    expect(tailLines(t.text)).toHaveLength(TAIL_MAX_LINES);
    expect(tailLines(t.text)[0]).toBe('line 5');
  });

  it('drops whole lines over the size bound; a single longer line loses its start', () => {
    const long = 'x'.repeat(TAIL_MAX_CHARS - 10);
    expect(appendTail({ text: `old\n${long}\n`, first: 7 }, 'new line\n')).toEqual({
      text: `${long}\nnew line\n`,
      first: 8,
    });
    const t = appendTail(EMPTY_TAIL, `${'x'.repeat(TAIL_MAX_CHARS)}end`);
    expect(t.first).toBe(0);
    expect(t.text).toHaveLength(TAIL_MAX_CHARS);
    expect(t.text.endsWith('xend')).toBe(true);
  });
});
