// VM-2222 (core bug hunt, plcx): two lanes that own the same files count as disjoint when one of them names its
// directories in braces that span a `/`, such as `{packages/web,packages/cli}/**`. globsOverlap cuts the globs at every
// `/`, also inside the braces, and compares the pieces as literals. laneGlobRegExp does support such globs.
// Expected: "Whether two globs may own a common path — conservative" (lanes.ts, VM-300): a shared path means overlap.
import { expect, it } from 'vitest';
import { globsOverlap, pathInGlobs } from '../../../../packages/shared/src/lanes.js';

const FILE = 'packages/web/src/App.tsx';
const check = (a: string, b: string) => ({
  bothOwnIt: pathInGlobs(FILE, [a]) && pathInGlobs(FILE, [b]),
  overlap: globsOverlap(a, b),
});

it('control: braces inside one segment', () => {
  expect(check('packages/{web,cli}/**', 'packages/web/**')).toEqual({ bothOwnIt: true, overlap: true });
});

it('braces that span a slash', () => {
  expect(check('{packages/web,packages/cli}/**', 'packages/web/**')).toEqual({ bothOwnIt: true, overlap: true });
});
