import { describe, expect, it } from 'vitest';
import { plainText } from './plain-text.js';

describe('plainText (VM-2838)', () => {
  it('drops colours, links, titles, cursor moves, other control characters and bidi overrides', () => {
    expect(plainText('\u001b[1;31mFAIL\u001b[0m a\tb\nc')).toBe('FAIL a\tb\nc');
    expect(plainText('\u001b]8;;https://evil.example\u0007click\u001b]8;;\u001b\\ me')).toBe('click me');
    expect(plainText('\u001b[2K\u001b[1Aup\u001b(B\u009b31mred')).toBe('upred');
    expect(plainText('a\bb\r\u0000c\u202egnp')).toBe('abcgnp');
  });
  it('an unfinished sequence takes no other line with it; HTML stays as text', () => {
    expect(plainText('\u001b]0;title\nnext')).toBe('\nnext');
    expect(plainText('<b>x</b>')).toBe('<b>x</b>');
  });
});
