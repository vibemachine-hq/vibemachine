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
    expect(globsOverlap('*.md', 'src/**')).toBe(true);
    expect(globsOverlap('docs/API.md', 'docs/SPEC.md')).toBe(false);
    expect(globsOverlap('docs', 'docs/SPEC.md')).toBe(true);
    expect(globsOverlap('src/a/**', 'src/ab/**')).toBe(false);
    expect(overlappingGlobs(['a/**', 'b/**'], ['c/**', 'b/x/*'])).toEqual([['b/**', 'b/x/*']]);
  });
});
