// scripts/nightly.mjs (VM-1360): the nightly of develop is published once a day, only when develop changed since the
// last nightly and CI passed on it; its version sorts between the release before and the next one.
import { describe, expect, it } from 'vitest';
import { ciState, decideNightly, nightlyVersion } from './nightly.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const date = new Date('2026-12-09T02:00:07Z');
const base = { head: B, last: A, ci: 'success', version: '0.5.0', date };

describe('nightly version', () => {
  it('the next patch between releases, the rc core during an rc phase, the UTC date', () => {
    expect(nightlyVersion('0.5.0', date)).toBe('0.5.1-nightly.20261209');
    expect(nightlyVersion('0.9.9', date)).toBe('0.9.10-nightly.20261209');
    expect(nightlyVersion('0.6.0-rc.1', date)).toBe('0.6.0-nightly.20261209');
    expect(nightlyVersion('1.0.0', new Date('2026-12-31T23:59:59Z'))).toBe('1.0.1-nightly.20261231');
    expect(() => nightlyVersion('next', date)).toThrow(/not X.Y.Z/);
  });
});

describe('changed since the last nightly and green', () => {
  it('publishes a changed, green develop with the nightly, version and sha tags', () => {
    expect(decideNightly(base)).toEqual({
      publish: true,
      reason: 'develop bbbbbbbb (last nightly aaaaaaaa) passed CI',
      sha: B,
      short: 'bbbbbbbb',
      version: '0.5.1-nightly.20261209',
      tags: ['nightly', '0.5.1-nightly.20261209', 'sha-bbbbbbbb'],
    });
    expect(decideNightly({ ...base, last: null }).reason).toContain('first nightly');
  });

  it('nothing on a day without changes (unless forced), with red, running or missing CI', () => {
    const unchanged = decideNightly({ ...base, last: B });
    expect(unchanged).toMatchObject({ publish: false, version: null, tags: [] });
    expect(unchanged.reason).toBe('develop (bbbbbbbb) is unchanged since the last nightly');
    expect(decideNightly({ ...base, last: B, force: true }).publish).toBe(true);
    expect(decideNightly({ ...base, ci: 'failure' }).reason).toBe('CI (ci.yml) on develop bbbbbbbb ended failure');
    expect(decideNightly({ ...base, ci: 'failure', force: true }).publish).toBe(false);
    expect(decideNightly({ ...base, ci: 'pending' }).reason).toContain('has not finished');
    expect(decideNightly({ ...base, ci: null }).reason).toContain('no CI run');
    expect(() => decideNightly({ ...base, head: 'develop' })).toThrow(/full commit sha/);
  });

  it("CI's state is its newest run on the commit", () => {
    expect(ciState([])).toBeNull();
    expect(ciState(undefined)).toBeNull();
    expect(
      ciState([
        { status: 'completed', conclusion: 'failure', created_at: '2026-12-08T10:00:00Z' },
        { status: 'completed', conclusion: 'success', created_at: '2026-12-08T11:00:00Z' },
      ]),
    ).toBe('success');
    expect(ciState([{ status: 'in_progress', conclusion: null, created_at: '2026-12-08T11:00:00Z' }])).toBe('pending');
  });
});
