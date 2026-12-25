import { describe, expect, it } from 'vitest';
import { globBase, globsOverlap, overlappingGlobs, pathInGlobs } from './lanes.js';

describe('lane globs (SPEC §17.35)', () => {
  it('matches paths', () => {
    expect(pathInGlobs('packages/web/src/App.tsx', ['packages/web/**'])).toBe(true);
    expect(pathInGlobs('packages/web', ['packages/web/**'])).toBe(true);
    expect(pathInGlobs('packages/webx/a.ts', ['packages/web/**'])).toBe(false);
    expect(pathInGlobs('docs/API.md', ['docs/*.md'])).toBe(true);
    expect(pathInGlobs('docs/design/x.md', ['docs/*.md'])).toBe(false);
    expect(pathInGlobs('docs/design/x.md', ['docs/**/*.md'])).toBe(true);
    expect(pathInGlobs('docs/x.md', ['docs/**/*.md'])).toBe(true);
    expect(pathInGlobs('src/a.ts', ['src/{a,b}.ts'])).toBe(true);
    expect(pathInGlobs('src/c.ts', ['src/{a,b}.ts'])).toBe(false);
    expect(pathInGlobs('README.md', ['README.md'])).toBe(true);
    expect(pathInGlobs('scripts/gate.sh', ['scripts'])).toBe(true);
    expect(pathInGlobs('./scripts/gate.sh', ['scripts/'])).toBe(true);
    expect(pathInGlobs('a+b/c.ts', ['a+b/*.ts'])).toBe(true);
  });

  it('overlap is conservative on the fixed directory part', () => {
    expect(globBase('packages/web/**')).toBe('packages/web');
    expect(globBase('*.md')).toBe('');
    expect(globsOverlap('packages/web/**', 'packages/master/**')).toBe(false);
    expect(globsOverlap('packages/**', 'packages/web/src/*.ts')).toBe(true);
    // Same directory (the root): `*.md` names root files only, so it no longer overlaps `src/**` (VM-300).
    expect(globsOverlap('*.md', 'src/**')).toBe(false);
    expect(globsOverlap('*.md', 'README.md')).toBe(true);
    expect(globsOverlap('docs/API.md', 'docs/SPEC.md')).toBe(false);
    expect(globsOverlap('docs', 'docs/SPEC.md')).toBe(true);
    expect(globsOverlap('src/a/**', 'src/ab/**')).toBe(false);
    expect(overlappingGlobs(['a/**', 'b/**'], ['c/**', 'b/x/*'])).toEqual([['b/**', 'b/x/*']]);
  });

  it('braces that span a slash are compared by their alternatives (VM-2478)', () => {
    const both = '{packages/web,packages/cli}/**';
    expect(pathInGlobs('packages/web/src/App.tsx', [both])).toBe(true);
    expect(globsOverlap(both, 'packages/web/**')).toBe(true);
    expect(globsOverlap('packages/cli/src/*.ts', both)).toBe(true);
    expect(globsOverlap(both, 'packages/master/**')).toBe(false);
    expect(globsOverlap(both, '{docs,packages/{node,cli/src}}/**')).toBe(true);
    expect(globsOverlap(both, '{docs,packages/{node,shared/src}}/**')).toBe(false);
    // What cannot be told counts as overlapping: a brace not closed, too many alternatives.
    expect(globsOverlap('{packages/web,docs', 'scripts/**')).toBe(true);
    expect(globsOverlap('{a/b,c}'.repeat(8), 'scripts/**')).toBe(true);
  });

  it('files in one directory are compared by their segment (VM-300)', () => {
    const pages = 'packages/web/src/pages';
    expect(globsOverlap(`${pages}/SearchPage.tsx`, `${pages}/NodesPage*`)).toBe(false);
    expect(globsOverlap(`${pages}/Usage*`, `${pages}/NodesPage*`)).toBe(false);
    expect(globsOverlap(`${pages}/NodesPage.tsx`, `${pages}/NodesPage*`)).toBe(true);
    expect(globsOverlap(`${pages}/N*`, `${pages}/NodesPage*`)).toBe(true);
    expect(globsOverlap('src/**', 'src/a/*.ts')).toBe(true);
    expect(globsOverlap('packages/**/*.ts', 'packages/web/x.md')).toBe(true); // `**` stays conservative
    expect(globsOverlap('src/*/x.ts', 'src/a/y.ts')).toBe(false);
    expect(globsOverlap('src/*/x.ts', 'src/a/x.ts')).toBe(true);
    expect(globsOverlap('src/{a,b}.ts', 'src/c.ts')).toBe(true); // braces: conservative
    expect(globsOverlap('src/a.ts', 'src/a.tsx')).toBe(false);
    expect(globsOverlap('src/*', 'src/a/b.ts')).toBe(true); // one glob ends first: conservative
    // Lane C's web paths against lane B's (the case that refused lane C).
    expect(
      overlappingGlobs(
        [`${pages}/SearchPage.tsx`, `${pages}/UsagePage*`],
        [`${pages}/NodesPage*`, 'packages/master/src/nodes/**'],
      ),
    ).toEqual([]);
  });
});
