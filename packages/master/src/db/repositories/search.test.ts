// Search query splitting and substring snippets (VM-2061): CJK words and emoji match as substrings.
import { describe, expect, it } from 'vitest';
import { searchQuery } from './memory.js';
import { cutSnippet, markTerms } from './search.js';

describe('searchQuery', () => {
  it('keeps spaced words as FTS prefix terms and turns CJK runs and emoji into substrings', () => {
    expect(searchQuery('conflict policy')).toEqual({ match: '"conflict"* "policy"*', contains: [] });
    expect(searchQuery('лічильників الأسعار')).toEqual({ match: '"лічильників"* "الأسعار"*', contains: [] });
    expect(searchQuery('购物车')).toEqual({ match: null, contains: ['购物车'] });
    expect(searchQuery('fix 日期格式 カート 장바구니 ตะกร้า')).toEqual({
      match: '"fix"*',
      contains: ['日期格式', 'カート', '장바구니', 'ตะกร้า'],
    });
    // Emoji: one term per run, variation selectors dropped; joiner sequences stay whole.
    expect(searchQuery('🛒 ❤️ 👩‍💻')).toEqual({ match: null, contains: ['🛒', '❤', '👩‍💻'] });
    // A word mixing Latin and CJK is one substring (lower-cased); duplicates once.
    expect(searchQuery('API购物车 api购物车')).toEqual({ match: null, contains: ['api购物车'] });
    expect(searchQuery('*** -- ?')).toBeNull();
    expect(searchQuery('"* OR NEAR(')).toEqual({ match: '"OR"* "NEAR"*', contains: [] });
  });
});

describe('substring snippets', () => {
  it('marks every hit outside hits already marked', () => {
    expect(markTerms('修复购物车，购物车', ['购物车'])).toBe('修复购物车，购物车');
    expect(markTerms('Emoji 🛒🎁', ['🎁'])).toBe('Emoji 🛒🎁');
    expect(markTerms('x', [])).toBe('x');
  });

  it('cuts one line around the first hit and never splits an emoji', () => {
    const text = `${'前'.repeat(50)}购物车${'后'.repeat(100)}\nsecond line`;
    const s = cutSnippet(text, ['购物车']);
    expect(s).toBe(`…${'前'.repeat(32)}购物车${'后'.repeat(64)}…`);
    expect(cutSnippet('Title\nbody 🛒 here', ['🛒'])).toBe('Title body 🛒 here');
    const emoji = cutSnippet(`${'🔥'.repeat(20)}🛒`, ['🛒']);
    expect(emoji.startsWith('…🔥')).toBe(true);
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});
