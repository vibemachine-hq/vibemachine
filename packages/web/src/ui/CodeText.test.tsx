import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CodeText, splitInlineCode } from './CodeText.js';

describe('inline code in hints (VM-369)', () => {
  it('splits backtick spans into code; unpaired backticks stay text', () => {
    expect(splitInlineCode('Repos page, or `vibem repo ls` / `vibem repo set <repo> --remote <url>`')).toEqual([
      'Repos page, or ',
      { code: 'vibem repo ls' },
      ' / ',
      { code: 'vibem repo set <repo> --remote <url>' },
    ]);
    expect(splitInlineCode('`sqlite3 vibemachine.db ".backup out.db"`')).toEqual([
      { code: 'sqlite3 vibemachine.db ".backup out.db"' },
    ]);
    expect(splitInlineCode('no code here')).toEqual(['no code here']);
    expect(splitInlineCode('a lone ` stays')).toEqual(['a lone ` stays']);
  });

  it('renders code as mono without backticks', () => {
    const html = renderToString(<CodeText text="run `vibem env show dev -p shop` first" />);
    expect(html).toContain('<code');
    expect(html).toContain('vibem env show dev -p shop</code>');
    expect(html).not.toContain('`');
  });
});
