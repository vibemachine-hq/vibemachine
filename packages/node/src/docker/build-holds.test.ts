// Unlabelled images of builds in runs (VM-3077): read from the classic builder's output, freed with the last run.
import { describe, expect, it } from 'vitest';
import { BuildHolds, BuildOutputReader } from './build-holds.js';

/** Docker 20.10's answer to a two-stage build whose first stage came from the cache. */
const OUTPUT = [
  'Step 1/5 : FROM busybox:1.36 AS deps\n',
  '\n',
  ' ---> b116e1550744\n',
  'Step 2/5 : RUN make\n',
  ' ---> Using cache\n',
  ' ---> c5d1dd1fb57f\n',
  'Step 3/5 : FROM busybox:1.36\n',
  ' ---> b116e1550744\n',
  'Step 4/5 : COPY --from=deps /a /b\n',
  ' ---> e15957e93587\n',
  'Step 5/5 : RUN echo final\n',
  ' ---> Running in 77f13c4d04be\n',
  'final\n',
  'Removing intermediate container 77f13c4d04be\n',
  ' ---> 81d3deffbd75\n',
]
  .map((stream) => `${JSON.stringify({ stream })}\r\n`)
  .join('');

describe('BuildOutputReader', () => {
  it('tells base images, cache hits and new images apart, however the answer is cut', () => {
    for (const size of [OUTPUT.length, 7]) {
      const seen: [string, boolean][] = [];
      const reader = new BuildOutputReader((id, built) => seen.push([id, built]));
      for (let i = 0; i < OUTPUT.length; i += size) reader.push(OUTPUT.slice(i, i + size));
      reader.push(JSON.stringify({ aux: { ID: 'sha256:81d3' } }));
      reader.end();
      expect(seen).toEqual([
        ['b116e1550744', false],
        ['c5d1dd1fb57f', false],
        ['b116e1550744', false],
        ['e15957e93587', true],
        ['81d3deffbd75', true],
      ]);
      expect(reader).toMatchObject({ imageId: 'sha256:81d3', failed: false });
    }
  });
});

describe('BuildHolds', () => {
  it('frees an image with the last run that used it, children first, and never one no run built', () => {
    const h = new BuildHolds();
    h.hold('A', 'base00000000', false);
    h.hold('A', 'parent000000', true);
    h.hold('A', 'child0000000', true);
    h.hold('B', 'parent000000', false);
    expect(h.held('sha256:parent000000ffff')).toBe(true);
    expect(h.release('A')).toEqual(['child0000000']);
    expect(h.release('B')).toEqual(['parent000000']);
    expect(h.held('parent000000')).toBe(false);
  });
});
