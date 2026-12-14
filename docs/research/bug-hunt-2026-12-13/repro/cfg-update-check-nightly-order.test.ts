// VM-1721 lead (controller note 13:54Z): which nightlies the prerelease update check offers. Characterisation test:
// it documents the comparison (passes on this tree) so the lead can see the answers to both questions.
import { describe, expect, it } from 'vitest';
import { isNewer, newestPrerelease } from '../../../../packages/master/src/updates/release-check.js';
import type { MasterRelease } from '../../../../packages/shared/src/index.js';

const rel = (version: string): MasterRelease =>
  ({ version, tag: version, channel: 'prerelease', kind: 'nightly', nightly: null }) as unknown as MasterRelease;

describe('prerelease channel ordering', () => {
  it('offers a newer nightly of the same base to a master on an older nightly', () => {
    expect(isNewer(rel('0.5.2-nightly.20261213'), null, { version: '0.5.2-nightly.20261212+1a2b3c4d', commit: null })).toBe(true);
    expect(isNewer(rel('0.5.2-nightly.20261213'), null, { version: '0.5.2-nightly.20261213+1a2b3c4d', commit: null })).toBe(false);
  });
  it('picks the newest nightly among tags', () => {
    expect(newestPrerelease(['v0.5.1', '0.5.2-nightly.20261212', '0.5.2-nightly.20261213', 'main'])?.tag).toBe('0.5.2-nightly.20261213');
  });
  it('never offers a nightly of the same base to a plain dev build X.Y.Z+sha (semver ranks X.Y.Z above X.Y.Z-*)', () => {
    // A dev build from develop is stamped `0.5.2+<sha>` (build-info.mjs: package version + sha), ranked as release 0.5.2.
    expect(isNewer(rel('0.5.2-nightly.20261213'), null, { version: '0.5.2+1a2b3c4d', commit: 'x' })).toBe(false);
    // ...only the next patch's nightly or a release above it is offered.
    expect(isNewer(rel('0.5.3-nightly.20261214'), null, { version: '0.5.2+1a2b3c4d', commit: 'x' })).toBe(true);
  });
});
