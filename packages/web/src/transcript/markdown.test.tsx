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

  it('a file of the API opens in a new tab, it is no page of the app (VM-3119)', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Markdown text="[diff](/api/v1/artifacts/1/content) [item](/inbox?item=1)" />
      </MemoryRouter>,
    );
    expect(html).toMatch(/<a href="\/api\/v1\/artifacts\/1\/content" target="_blank"/);
    expect(html).not.toMatch(/href="\/inbox\?item=1" target/);
  });

  it('***x*** is bold and italic, without stray asterisks', () => {
    expect(parseInline('***bold italic*** x')).toEqual([
      { t: 'em', children: [{ t: 'strong', children: [text('bold italic')] }] },
      text(' x'),
    ]);
  });
});

describe('markdown emphasis, images and entities (task VM-2718)', () => {
  const show = (nodes: ReturnType<typeof parseInline>): string =>
    nodes
      .map((n) => {
        if (n.t === 'text') return n.text;
        if (n.t === 'code') return `<code>${n.text}</code>`;
        if (n.t === 'link') return `<a ${n.href}>${show(n.children)}</a>`;
        return `<${n.t}>${show(n.children)}</${n.t}>`;
      })
      .join('');

  it.each([
    'Only src/** and docs/** may change, never test/**.',
    'src/**, docs/** (and test/**)',
    'src/**/*.ts and test/**/*.ts',
    '**/*.ts, src/**',
    '**/dist and src/**, **/node_modules/**',
    '*.ts, src/*.ts and docs/*',
    'packages/*/src and packages/*/test',
    '2*3*4 = 24, 2 * 3 * 4, 2**3**4',
    'snake_case_name, foo__bar__baz, слово_частина_x',
    '~/a and ~/b, a ~~ b',
    'an open **bold and *italic',
    'R&D &copy; &constructor;',
  ])('stays as written: %s', (src) => {
    expect(parseInline(src)).toEqual([{ t: 'text', text: src }]);
  });

  it.each([
    ['***Important:*** keep the *old* name.', '<em><strong>Important:</strong></em> keep the <em>old</em> name.'],
    ['First ***both*** words, then 2*3*4 = 24', 'First <em><strong>both</strong></em> words, then 2*3*4 = 24'],
    ['**a *b* c** and **a *b***', '<strong>a <em>b</em> c</strong> and <strong>a <em>b</em></strong>'],
    ['***a** b*', '<em><strong>a</strong> b</em>'],
    ['**Note:**text (**x**), "**y**".', '<strong>Note:</strong>text (<strong>x</strong>), "<strong>y</strong>".'],
    ['**src/** may change; **/inbox** too', '<strong>src/</strong> may change; <strong>/inbox</strong> too'],
    ['**Paths:** src/** and docs/**', '<strong>Paths:</strong> src/** and docs/**'],
    // An unclosed mark does not end at the one that opens the next bold text (VM-3008).
    ['a **unclosed then (**paren**) x', 'a **unclosed then (<strong>paren</strong>) x'],
    ['a **unclosed "**quoted**" x', 'a **unclosed "<strong>quoted</strong>" x'],
    ['an *open [*one*] and ~~open (~~two~~)', 'an *open [<em>one</em>] and ~~open (<del>two</del>)'],
    ['**"x"**text, **(a)**b, **a (b)** c', '<strong>"x"</strong>text, <strong>(a)</strong>b, <strong>a (b)</strong> c'],
    ['**run `a**b` now**', '<strong>run <code>a**b</code> now</strong>'],
    ['__a__ _b_ _snake_case_', '<strong>a</strong> <em>b</em> <em>snake_case</em>'],
    ['**https://e.dev/x**', '<strong><a https://e.dev/x>https://e.dev/x</a></strong>'],
    ['~~Old~~ a &lt;b&gt; &amp;lt; \\&lt;', '<del>Old</del> a <b> &lt; &lt;'],
    ['![Checkout page](https://e.dev/c.png).', '<a https://e.dev/c.png>Checkout page</a>.'],
    ['![](https://e.dev/c.png) ![shot](shots/a.png)', '<a https://e.dev/c.png>https://e.dev/c.png</a> shot'],
    ['[![CI](https://e.dev/ci.svg)](https://e.dev/ci)', '<a https://e.dev/ci>CI</a>'],
    ['Look![1]', 'Look![1]'],
  ])('%s', (src, want) => {
    expect(show(parseInline(src))).toBe(want);
  });

  it('many unclosed images do not hang the page', () => {
    const src = '![a'.repeat(2000); // hangs when the label pattern rescans the text at every image
    expect(parseInline(src)).toEqual([{ t: 'text', text: src }]);
  });

  it('escapes decoded entities and strikes text on the page', () => {
    expect(html('~~a~~ &lt;b&gt;')).toContain('<del>a</del> &lt;b&gt;');
  });
});
