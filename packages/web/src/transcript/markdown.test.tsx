// Nested lists and soft line breaks in rendered markdown (task VM-370): nested items are lists of their own, wrapped
// lines of a paragraph or an item join with a space; chat messages (`breaks`) keep their line breaks.
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Markdown, paragraphText, parseInline, parseMarkdown } from './markdown.js';

const html = (text: string, breaks = false) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <Markdown text={text} breaks={breaks} />
    </MemoryRouter>,
  );

describe('markdown lists and line breaks (task VM-370)', () => {
  it('keeps nested items, indented and lazy continuation lines in their item', () => {
    const md = [
      'Triage:',
      '- Decide fast',
      '  - **Answerable from what exists** — answer it',
      '  - otherwise ask for options,',
      '    linked tasks and the thread.',
      '- Close it',
      'when done.',
      '1. first',
      '   1. inner',
      '2. second',
    ].join('\n');
    expect(parseMarkdown(md)).toEqual([
      { t: 'p', text: 'Triage:' },
      {
        t: 'list',
        ordered: false,
        start: 1,
        items: [
          'Decide fast\n- **Answerable from what exists** — answer it\n- otherwise ask for options,\n  linked tasks and the thread.',
          'Close it\nwhen done.',
        ],
      },
      { t: 'list', ordered: true, start: 1, items: ['first\n1. inner', 'second'] },
    ]);
  });

  it('a blank line followed by an indented block stays in the item; an unindented paragraph ends the list', () => {
    expect(parseMarkdown('- a\n\n  more of a\n- b\n\nafter')).toEqual([
      { t: 'list', ordered: false, start: 1, items: ['a\n\nmore of a', 'b'] },
      { t: 'p', text: 'after' },
    ]);
    expect(parseMarkdown('- a\n  ```sh\n  ls\n  ```')).toEqual([
      { t: 'list', ordered: false, start: 1, items: ['a\n```sh\nls\n```'] },
    ]);
  });

  it('renders nested lists as nested <ul>/<ol>, never as "- text"', () => {
    const out = html('- one\n  - **two**\n    wrapped\n- three\n\n1. x\n   - y');
    expect(out).toMatch(
      /<li[^>]*>one<div[^>]*><ul[^>]*><li[^>]*><strong[^>]*>two<\/strong> wrapped<\/li><\/ul><\/div><\/li>/,
    );
    expect(out).toMatch(/<ol[^>]*><li[^>]*>x<div[^>]*><ul[^>]*><li[^>]*>y<\/li><\/ul><\/div><\/li><\/ol>/);
    expect(out).not.toContain('- ');
  });

  it('soft breaks join with a space, hard breaks stay; chat messages keep every break', () => {
    expect(paragraphText('for options,\nlinked tasks')).toBe('for options, linked tasks');
    expect(paragraphText('line one  \nline two\\\nthree')).toBe('line one\nline two\nthree');
    expect(paragraphText('a\nb', true)).toBe('a\nb');
    expect(html('for options,\nlinked tasks and the thread.')).toContain(
      '<p class="whitespace-pre-line">for options, linked tasks and the thread.</p>',
    );
    expect(html('first\nsecond', true)).toContain('<p class="whitespace-pre-wrap">first\nsecond</p>');
    expect(html('- [x] done\n  later')).toContain('[x]</span>done later</li>');
  });
});

describe('markdown links (task VM-2680)', () => {
  const link = (href: string, text = href) => ({ t: 'link', href, children: [{ t: 'text', text }] });
  const text = (t: string) => ({ t: 'text', text: t });
  const wiki = 'https://en.wikipedia.org/wiki/Foo_(bar)';

  it.each([
    [`[wiki](${wiki}) end`, [link(wiki, 'wiki'), text(' end')]],
    [`[wiki](${wiki} "a title").`, [link(wiki, 'wiki'), text('.')]],
    ['[w](https://e.dev/a_\\(b\\))', [link('https://e.dev/a_(b)', 'w')]],
    ['[t](<https://e.dev/a b>) end', [link('https://e.dev/a%20b', 't'), text(' end')]],
    ['[https://e.dev/x](https://e.dev/x)', [link('https://e.dev/x')]],
    [`${wiki} end`, [link(wiki), text(' end')]],
    [`(see ${wiki}).`, [text('(see '), link(wiki), text(').')]],
    ['(https://e.dev/x), then', [text('('), link('https://e.dev/x'), text('), then')]],
    ['<https://e.dev/docs/one> end', [link('https://e.dev/docs/one'), text(' end')]],
    ['<mailto:x@example.com>', [link('mailto:x@example.com')]],
  ])('links the whole address: %s', (src, want) => {
    expect(parseInline(src)).toEqual(want);
  });

  it.each(['<javascript:alert(1)>', '<b>', '[t](</\t/evil.dev>)', 'https://', '\\<x>'])('no link: %j', (src) => {
    expect(JSON.stringify(parseInline(src))).not.toContain('"link"');
  });

  it('***x*** is bold and italic, without stray asterisks', () => {
    expect(parseInline('***bold italic*** x')).toEqual([
      { t: 'em', children: [{ t: 'strong', children: [text('bold italic')] }] },
      text(' x'),
    ]);
  });
});
