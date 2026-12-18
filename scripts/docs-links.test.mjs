// Docs link check (task VM-2119): broken files and anchors are found with their line; code and URLs are left alone.
import { describe, expect, it } from 'vitest';
import { anchors, check, links, slug } from './docs-links.mjs';

const tree = {
  'README.md': [
    '[ok](docs/A.md#real-heading) [bad anchor](docs/A.md#nope) [web](https://example.com/x.md)',
    '<img src="docs/images/shot.png"> <source srcset="docs/images/gone.png">',
    '`[in code](gone.md)`',
    '```',
    '[in a fence](gone.md)',
    '```',
    '[here](#usage) [missing](missing.md)',
    '## Usage',
  ].join('\n'),
  'docs/A.md': '# Real heading!\n\n## Real heading!\n\n<a name="custom"></a>\n[up](../README.md#usage) [own](#custom)',
  'docs/images/shot.png': '',
};
const read = (p) => tree[p];
const exists = (p) => p in tree;

describe('docs-links', () => {
  it('slugs headings like GitHub', () => {
    expect(slug('Upgrading from the bundled Gitea')).toBe('upgrading-from-the-bundled-gitea');
    expect(slug('`vibem` CLI: tasks & runs')).toBe('vibem-cli-tasks--runs');
    expect(slug('Released images (v0.5.2)')).toBe('released-images-v052');
  });

  it('numbers repeated headings and keeps explicit anchors', () => {
    expect([...anchors(tree['docs/A.md'])]).toEqual(['real-heading', 'real-heading-1', 'custom']);
  });

  it('finds links outside code only', () => {
    expect(links(tree['README.md']).map((l) => l.target)).toEqual([
      'docs/A.md#real-heading',
      'docs/A.md#nope',
      'https://example.com/x.md',
      'docs/images/shot.png',
      'docs/images/gone.png',
      '#usage',
      'missing.md',
    ]);
  });

  it('reports missing files and anchors with their line', () => {
    expect(check('README.md', read, exists)).toEqual([
      'README.md:1: docs/A.md#nope: no heading #nope in docs/A.md',
      'README.md:2: docs/images/gone.png: no such file',
      'README.md:7: missing.md: no such file',
    ]);
    expect(check('docs/A.md', read, exists)).toEqual([]);
  });
});
